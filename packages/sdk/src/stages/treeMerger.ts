import type { LlmTransport } from './llmTransport';
import { charCount, codePoints, levenshteinCp } from './levenshtein';
import { ensureDir, writeText } from '../storage/opfs';
import { loadPeelCache, peelCacheKey, savePeelCache } from './peelCache';
import { formatYamlScalar } from './yamlScalar';

export class ChunkNode {
  children: ChunkNode[] = [];

  constructor(
    public id: string,
    public title: string,
    public parentPath: string[],
    public content: string = '',
    public startLine: number = 0,
    public endLine: number = 0,
    public iteration: number = 0,
    public isAtomic: boolean = false,
  ) {}

  toDict(): Record<string, unknown> {
    return {
      id: this.id,
      title: this.title,
      parent_path: this.parentPath,
      children: this.children.map((c) => c.toDict()),
      content: this.content,
      line_range: [this.startLine, this.endLine],
      iteration: this.iteration,
      is_atomic: this.isAtomic,
    };
  }

  static fromDict(data: Record<string, unknown>): ChunkNode {
    const lineRange = (data.line_range as number[]) ?? [0, 0];
    const node = new ChunkNode(
      data.id as string,
      data.title as string,
      (data.parent_path as string[]) ?? [],
      (data.content as string) ?? '',
      lineRange[0] ?? 0,
      lineRange[1] ?? 0,
      (data.iteration as number) ?? 0,
      (data.is_atomic as boolean) ?? false,
    );
    node.children = ((data.children as Record<string, unknown>[]) ?? []).map((c) =>
      ChunkNode.fromDict(c),
    );
    return node;
  }
}

export interface TreeMergerConfig {
  chunkMaxTokens: number;
  chunkMaxIterations: number;
  chunkAnchorLength: number;
  chunkMinThreshold: number;
}

export interface TreeMergerOptions {
  config?: Partial<TreeMergerConfig>;
  /** Progress callback: base-chunk index (1-based) / total. */
  onProgress?: (idx: number, total: number, chunkId: string, cached?: boolean) => void;
  /** Log sink for warnings/info (defaults to console). */
  log?: (msg: string, level?: 'info' | 'warn') => void;
  /** Optional directory for per-subtree peel results (jobRoot/peeling_cache). */
  cacheDir?: FileSystemDirectoryHandle;
}

export const DEFAULT_TREE_MERGER_CONFIG: TreeMergerConfig = {
  chunkMaxTokens: 10000,
  chunkMaxIterations: 5,
  chunkAnchorLength: 30,
  chunkMinThreshold: 1000,
};

export interface BaseChunkInput {
  content: string;
  start_line?: number;
  end_line?: number;
  is_atomic?: boolean;
}

const fmt = (n: number): string => n.toLocaleString('en-US');

// Numbered list items / exercise prompts MinerU renders as headers but which
// are sub-items, not sections ("1. 间接引用坏指针", "1.原码表示法", "(1) …",
// "2）…", "①…"). Parity: core/tree_merger.py.
const SUBITEM_HEADER_RE = /^(?:\p{Nd}+[\.、．](?!\p{Nd})|[\(（]\p{Nd}+[\)）]|\p{Nd}+[）)]|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮])/u;
const SECTION_NUM_RE = /^\*?(\p{Nd}+(?:\.\p{Nd}+)+)/u;
const CHAPTER_RE = /^(?:第\s*[\p{Nd}一二三四五六七八九十百零〇两]+\s*章|chapter\s+\p{Nd}+)/iu;
const BARE_CHAPTER_RE = /^(?:第\s*[\p{Nd}一二三四五六七八九十百零〇两]+\s*章|chapter\s+\p{Nd}+)\s*$/iu;
const NOISE_HEADER_RE = /^(?:(?:exercise|theorem|principle|lemma|corollary|definition|example|problem|proposition|figure|fig\.?|table|algorithm|listing)\s+(?:[a-z]\.?)?\p{Nd}|例(?:题)?\s*\p{Nd}|习题\s*\p{Nd}|(?:证明|解答|答案)\s*[:：.．]?$|[-–—•·●▪]\s|[0-9a-f]{6,}:\s|\p{Nd}+\s*$)/iu;
// Sidebar callouts rendered as headers; matched exactly or with a trailing colon
// so real named sections (习题 / 本章小结 / 参考文献) are never dropped.
const CALLOUT_LABELS = ['小贴士', '注意', '提示'];
const TITLE_MAX_SECTIONS = 4;
const TITLE_MAX_CHARS = 120;

function isNoiseHeader(text: string): boolean {
  return NOISE_HEADER_RE.test(text) || text.includes(' = ') || text.includes('＝');
}

function capTitle(sections: string[]): string {
  const kept: string[] = [];
  for (const section of sections) {
    const candidate = [...kept, section].join(' & ');
    if (kept.length && (kept.length >= TITLE_MAX_SECTIONS || charCount(candidate) > TITLE_MAX_CHARS)) {
      return `${kept.join(' & ')} …`;
    }
    kept.push(section);
  }
  return kept.join(' & ');
}

/**
 * Stage 3: TOC drilling & merging. Port of core/tree_merger.py::TreeMerger.
 * Recursively "peels" large chunks into smaller logical sub-chunks by
 * identifying sub-headers using an LLM, until all chunks are within the
 * token limit.
 */
export class TreeMerger {
  readonly config: TreeMergerConfig;
  peelErrors = 0;
  /** Number of LLM-triggering nodes restored from the cache. */
  cacheHits = 0;
  /** Number of subtrees persisted to the cache. */
  cacheWrites = 0;
  private chunkCounter = 0;
  private readonly llm: LlmTransport;
  private readonly onProgress?: (
    idx: number,
    total: number,
    chunkId: string,
    cached?: boolean,
  ) => void;
  private readonly logFn: (msg: string, level?: 'info' | 'warn') => void;
  private readonly cacheDir?: FileSystemDirectoryHandle;

  constructor(llm: LlmTransport, opts: TreeMergerOptions | Partial<TreeMergerConfig> = {}) {
    // Accept either a plain config patch (back-compat) or full options.
    if ('config' in opts || 'onProgress' in opts || 'log' in opts || 'cacheDir' in opts) {
      const o = opts as TreeMergerOptions;
      this.config = { ...DEFAULT_TREE_MERGER_CONFIG, ...o.config };
      this.onProgress = o.onProgress;
      this.logFn = o.log ?? ((msg, level) => (level === 'warn' ? console.warn(msg) : console.log(msg)));
      this.cacheDir = o.cacheDir;
    } else {
      this.config = { ...DEFAULT_TREE_MERGER_CONFIG, ...(opts as Partial<TreeMergerConfig>) };
      this.logFn = (msg, level) => (level === 'warn' ? console.warn(msg) : console.log(msg));
    }
    this.llm = llm;
  }

  private generateChunkId(): string {
    this.chunkCounter += 1;
    return `chunk_${String(this.chunkCounter).padStart(4, '0')}`;
  }

  /** Keep generated ids above an existing node id (manual/test-supplied trees). */
  private ensureCounterAbove(id: string): void {
    const match = /^chunk_(\d+)$/.exec(id);
    if (match) this.chunkCounter = Math.max(this.chunkCounter, Number(match[1]));
  }

  private async persistPeelCache(
    cacheKey: string | null,
    chunk: ChunkNode,
    errorsBefore: number,
  ): Promise<void> {
    if (!this.cacheDir || !cacheKey || this.peelErrors !== errorsBefore) return;
    try {
      await savePeelCache(this.cacheDir, cacheKey, chunk.toDict());
      this.cacheWrites += 1;
    } catch (e) {
      this.logFn(`    Cache write failed for ${chunk.id}: ${e}`, 'warn');
    }
  }

  /** Copy a cached subtree onto the current node, assigning fresh ids. */
  private adoptCachedSubtree(target: ChunkNode, source: ChunkNode): void {
    target.isAtomic = source.isAtomic;
    target.children = source.children.map((child) =>
      this.cloneCachedNode(child, [...target.parentPath, target.title]),
    );
  }

  private cloneCachedNode(source: ChunkNode, parentPath: string[]): ChunkNode {
    const copy = new ChunkNode(
      this.generateChunkId(),
      source.title,
      parentPath,
      source.content,
      source.startLine,
      source.endLine,
      source.iteration,
      source.isAtomic,
    );
    copy.children = source.children.map((child) =>
      this.cloneCachedNode(child, [...parentPath, copy.title]),
    );
    return copy;
  }

  /**
   * Rough token estimate weighted by character composition: CJK chars
   * encode ≈1 token each in modern tokenizers, Latin text ≈4 chars/token.
   * The previous flat chars/2 divisor underestimated Chinese text by 2-4x.
   * (Parity: core/tree_merger.py::estimate_tokens)
   */
  estimateTokens(text: string): number {
    let cjk = 0;
    for (const ch of text) {
      const c = ch.codePointAt(0) ?? 0;
      if (
        (c >= 0x4e00 && c <= 0x9fff) ||  // CJK Unified Ideographs
        (c >= 0x3400 && c <= 0x4dbf) ||  // CJK Extension A
        (c >= 0x3040 && c <= 0x30ff) ||  // Hiragana / Katakana
        (c >= 0xac00 && c <= 0xd7af) ||  // Hangul syllables
        (c >= 0xff00 && c <= 0xffef)     // Fullwidth forms
      ) {
        cjk++;
      }
    }
    const other = charCount(text) - cjk;
    return cjk + Math.ceil(other / 4);
  }

  /**
   * Locate a sub-header anchor in the text using exact then fuzzy matching
   * (Levenshtein). Skips fuzzy matching for content over 50k chars and limits
   * the fuzzy search window to the first/last 20% for content over 20k chars.
   * All positions are code-point offsets (matching Python string semantics).
   *
   * Returns the position plus a short reason string for logs: a match at 0 is
   * valid text but not a split point, and must not look like a miss.
   */
  findAnchorMatch(content: string, anchor: string): { pos: number; detail: string } {
    anchor = anchor.trim();
    if (!anchor) return { pos: -1, detail: 'empty anchor' };

    const cps = codePoints(content);
    const anchorCps = codePoints(anchor);

    // Exact search (code-point indexed)
    const exact = indexOfCp(cps, anchorCps);
    if (exact !== -1) {
      return {
        pos: exact,
        detail: exact === 0 ? 'exact match at chunk start' : 'exact match',
      };
    }

    const contentLen = cps.length;
    const anchorLen = anchorCps.length;
    if (contentLen > 50000) {
      return {
        pos: -1,
        detail: `exact miss; fuzzy skipped (content ${contentLen} > 50000, anchor ${anchorLen})`,
      };
    }
    if (anchorLen > contentLen) {
      return {
        pos: -1,
        detail: `exact miss; anchor longer than content (content ${contentLen}, anchor ${anchorLen})`,
      };
    }

    let bestPos = -1;
    let bestDistance = Infinity;
    let nearestPos = -1;
    let nearestDistance = Infinity;
    const threshold = Math.max(2, Math.trunc(anchorLen / 5));

    let searchRanges: Array<[number, number]>;
    const narrowed = contentLen > 20000;
    if (narrowed) {
      searchRanges = [
        [0, Math.trunc(contentLen * 0.2)],
        [Math.trunc(contentLen * 0.8), contentLen],
      ];
    } else {
      searchRanges = [[0, contentLen]];
    }

    for (const [rngStart, rngEnd] of searchRanges) {
      const limit = Math.min(rngEnd, contentLen - anchorLen + 1);
      for (let i = rngStart; i < limit; i++) {
        const window = cps.slice(i, i + anchorLen);
        const dist = levenshteinCp(anchorCps, window);
        if (dist < nearestDistance) {
          nearestDistance = dist;
          nearestPos = i;
        }
        if (dist < bestDistance && dist <= threshold) {
          bestDistance = dist;
          bestPos = i;
        }
      }
    }

    if (bestPos !== -1) {
      const where = bestPos === 0 ? 'fuzzy match at chunk start' : 'fuzzy match';
      return {
        pos: bestPos,
        detail: `${where} (distance ${bestDistance}, threshold ${threshold})`,
      };
    }

    const rangeNote = narrowed ? 'first/last 20%' : 'full content';
    const nearest =
      nearestPos >= 0
        ? `, nearest distance ${nearestDistance} at ${nearestPos}`
        : '';
    return {
      pos: -1,
      detail: `exact miss; fuzzy miss in ${rangeNote} (content ${contentLen}, anchor ${anchorLen}, threshold ${threshold}${nearest})`,
    };
  }

  findAnchorPosition(content: string, anchor: string): number {
    return this.findAnchorMatch(content, anchor).pos;
  }

  private normalizeHeader(text: string): string {
    return text.replace(/\\\*/g, '*').trim();
  }

  /**
   * ATX headers outside fenced code blocks. Hash-prefixed lines inside
   * ``` / ~~~ fences are code comments, not section headings.
   * Parity: core/tree_merger.py::_extract_headers.
   */
  private extractHeaders(subContent: string): string[] {
    const headers: string[] = [];
    let fenceChar = '';
    let fenceLen = 0;
    for (const rawLine of subContent.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (fenceChar) {
        const stripped = line.replace(/^ +/, '');
        if (line.length - stripped.length <= 3) {
          let n = 0;
          while (n < stripped.length && stripped[n] === fenceChar) n++;
          if (n >= fenceLen && /^[ \t]*$/.test(stripped.slice(n))) {
            fenceChar = '';
            fenceLen = 0;
          }
        }
        continue;
      }
      const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) {
        fenceChar = fence[1][0];
        fenceLen = fence[1].length;
        continue;
      }
      const match = /^#+[ \t]+(.+)$/.exec(line);
      if (match) headers.push(match[1]);
    }
    return headers;
  }

  /** Append incoming title sections not already named in existing. */
  private mergeTitles(existing: string, incoming: string): string {
    const parts = existing.split(' & ');
    for (const part of incoming.split(' & ')) {
      if (part && !parts.includes(part)) parts.push(part);
    }
    return parts.join(' & ');
  }

  private sectionDepth(text: string): number {
    if (CHAPTER_RE.test(text)) return 1;
    const m = SECTION_NUM_RE.exec(text);
    if (m) return (m[1].match(/\./g) ?? []).length + 1;
    return 2;
  }

  private isCalloutHeader(text: string): boolean {
    return CALLOUT_LABELS.some(
      (label) => text === label || text.startsWith(label + '：') || text.startsWith(label + ':'),
    );
  }

  /**
   * Title naming the top-level sections this segment actually covers; null
   * when it has no section headers (caller falls back to LLM / "(Part N)").
   * Numbered sub-items are filtered out and a leading header duplicating the
   * parent title is skipped. Parity: core/tree_merger.py::_derive_title.
   */
  deriveTitle(subContent: string, parentTitle: string): string | null {
    const headers = this.extractHeaders(subContent);
    const sections = [
      ...new Set(
        headers
          .map((h) => this.normalizeHeader(h))
          .filter(
            (h) =>
              h &&
              !SUBITEM_HEADER_RE.test(h) &&
              !this.isCalloutHeader(h) &&
              !isNoiseHeader(h),
          ),
      ),
    ];

    // Promote a bare chapter marker + following unnumbered header
    // ("# 第1章" / "# 二进制编码") into one chapter label.
    const entries: Array<{ label: string; src: string }> = [];
    let idx = 0;
    while (idx < sections.length) {
      const header = sections[idx];
      const next = sections[idx + 1];
      if (
        BARE_CHAPTER_RE.test(header) &&
        next !== undefined &&
        this.sectionDepth(next) === 2 &&
        !SECTION_NUM_RE.test(next)
      ) {
        entries.push({ label: `${header} ${next}`, src: header });
        idx += 2;
        continue;
      }
      entries.push({ label: header, src: header });
      idx += 1;
    }

    const seen = new Set<string>();
    const unique = entries.filter((e) => {
      if (seen.has(e.label)) return false;
      seen.add(e.label);
      return true;
    });
    const parent = this.normalizeHeader(parentTitle);
    while (unique.length && unique[0].label === parent) unique.shift();
    if (!unique.length) return null;
    const depths = unique.map((e) => this.sectionDepth(e.src));
    const shallowest = Math.min(...depths);
    const keep = new Set<number>([0]);
    depths.forEach((depth, i) => {
      if (depth === shallowest || (shallowest === 1 && depth === 2)) keep.add(i);
    });
    return capTitle(
      [...keep].sort((a, b) => a - b).map((i) => unique[i].label),
    );
  }

  /** Map a [startPos, endPos) code-point span back to source line numbers. */
  private childLineRange(
    parent: ChunkNode,
    cps: string[],
    startPos: number,
    endPos: number,
  ): [number, number] {
    const prefixNl = (k: number) => cps.slice(0, k).filter((c) => c === '\n').length;
    const startLine = parent.startLine + prefixNl(startPos);
    const rawEndLine =
      endPos >= cps.length
        ? parent.endLine
        : parent.startLine + prefixNl(Math.max(endPos - 1, startPos));
    return [startLine, Math.max(rawEndLine, startLine)];
  }

  /** Recursively split a ChunkNode if it exceeds token limits. */
  async recursivePeel(chunk: ChunkNode, currentIteration = 2): Promise<ChunkNode[]> {
    this.ensureCounterAbove(chunk.id);
    if (chunk.isAtomic) {
      this.logFn(`  [Atomic] ${chunk.title}`);
      return [chunk];
    }

    if (currentIteration > this.config.chunkMaxIterations) {
      this.logFn(
        `  Max iterations (${this.config.chunkMaxIterations}) reached for ${chunk.id}. Stopping split.`,
      );
      return [chunk];
    }

    const estimatedTokens = this.estimateTokens(chunk.content);
    if (estimatedTokens <= this.config.chunkMaxTokens) {
      return [chunk];
    }

    const errorsBefore = this.peelErrors;
    let cacheKey: string | null = null;
    if (this.cacheDir) {
      try {
        cacheKey = await peelCacheKey({
          content: chunk.content,
          title: chunk.title,
          parentPath: chunk.parentPath,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          iteration: currentIteration,
          config: this.config,
        });
      } catch {
        // crypto.subtle is unavailable on insecure origins (e.g. LAN HTTP).
        // Peeling must still work; it just runs without cache reuse.
        cacheKey = null;
      }
    }
    if (this.cacheDir && cacheKey) {
      const cached = await loadPeelCache(this.cacheDir, cacheKey);
      if (cached) {
        try {
          this.adoptCachedSubtree(chunk, ChunkNode.fromDict(cached));
          this.cacheHits += 1;
          this.logFn(`  [Cache] ${chunk.title}`);
          return collectLeaves(chunk);
        } catch {
          // Corrupt cache entry: discard it and peel normally.
        }
      }
    }

    console.debug(
      `  Peeling ${chunk.id} (iteration ${currentIteration}, ~${fmt(estimatedTokens)} tokens)...`,
    );

    const prompt = this.buildPeelPrompt(chunk, estimatedTokens);

    let anchors: Array<Record<string, unknown>>;
    try {
      const response = await this.llm.chat(prompt);
      if (!response || !response.trim()) {
        this.logFn(`    Empty response from LLM for ${chunk.id}`, 'warn');
        this.peelErrors += 1;
        return [chunk];
      }

      const jsonMatch = /(\{[\s\S]*\})/.exec(response);
      let result: Record<string, unknown>;
      if (jsonMatch) {
        result = JSON.parse(jsonMatch[1]) as Record<string, unknown>;
      } else {
        result = JSON.parse(response) as Record<string, unknown>;
      }

      if (result.is_atomic) {
        this.logFn(`  [Atomic] ${chunk.title} (AI decision)`);
        chunk.isAtomic = true;
        await this.persistPeelCache(cacheKey, chunk, errorsBefore);
        return [chunk];
      }

      anchors = (result.anchors as Array<Record<string, unknown>>) ?? [];
    } catch (e) {
      // Python catches json.JSONDecodeError, LLMParsingError and
      // requests.RequestException (timeouts). Connection/auth errors crash
      // the stage instead, so only LLM_PARSE/LLM_TIMEOUT are swallowed here.
      if ((e as Error).name === 'AbortError') throw e;
      const code = (e as { code?: string }).code;
      if (code && code !== 'LLM_PARSE' && code !== 'LLM_TIMEOUT') throw e;
      this.logFn(`    Could not parse LLM response: ${e}`, 'warn');
      this.peelErrors += 1;
      return [chunk];
    }

    if (anchors.length === 0) {
      await this.persistPeelCache(cacheKey, chunk, errorsBefore);
      return [chunk];
    }

    const contentCps = codePoints(chunk.content);
    const splitPositions: number[] = [0];
    const suggestedTitles: Array<string | null> = [];
    for (const anchorInfo of anchors) {
      const anchorText = (anchorInfo.anchor as string) ?? '';
      const match = this.findAnchorMatch(chunk.content, anchorText);
      if (match.pos > 0) {
        splitPositions.push(match.pos);
        suggestedTitles.push(((anchorInfo.suggested_title as string) ?? '') || null);
      } else if (match.pos === 0) {
        this.logFn(
          `    Anchor at chunk start ignored: '${anchorText.slice(0, 30)}...' (${match.detail})`,
          'info',
        );
      } else {
        this.logFn(
          `    Could not find anchor: '${anchorText.slice(0, 30)}...' (${match.detail})`,
          'warn',
        );
      }
    }

    splitPositions.push(contentCps.length);
    // Anchor i's title describes the segment STARTING at anchor i, so the
    // first segment (before any anchor) has no LLM title: prepend rather
    // than append, otherwise every title shifts one segment up and the
    // last segment falls to the "(Part N)" fallback. (Parity:
    // core/tree_merger.py — same fix applied on both sides.)
    suggestedTitles.unshift(null);
    while (suggestedTitles.length < splitPositions.length - 1) {
      suggestedTitles.push(null);
    }

    const combined = splitPositions
      .slice(0, -1)
      .map((pos, i) => [pos, suggestedTitles[i]] as const)
      .sort((a, b) => a[0] - b[0]);
    const sortedPositions = combined.map((x) => x[0]).concat(splitPositions[splitPositions.length - 1]);
    const sortedTitles = combined.map((x) => x[1]);

    if (sortedPositions.length <= 2) {
      await this.persistPeelCache(cacheKey, chunk, errorsBefore);
      return [chunk];
    }
    this.logFn(`  [Split] ${chunk.id} → ${sortedPositions.length - 1} parts`);

    const rawChildChunks: Array<{ content: string; title: string; startPos: number; endPos: number }> = [];
    for (let i = 0; i < sortedPositions.length - 1; i++) {
      const rawStart = sortedPositions[i];
      const rawEnd = sortedPositions[i + 1];
      const rawCps = contentCps.slice(rawStart, rawEnd);
      const rawText = rawCps.join('');
      const subContent = rawText.trim();
      if (!subContent) continue;
      // Map to the trimmed source span so child line ranges and merged
      // content stay exact slices of the parent text.
      const startPos = rawStart + (rawCps.length - codePoints(rawText.trimStart()).length);
      const endPos = startPos + codePoints(subContent).length;

      // Prefer the section headers actually present over a wrong-but-present
      // LLM suggestion, which otherwise lands the title one section ahead.
      const derived = this.deriveTitle(subContent, chunk.title);
      const title =
        derived ??
        (i < sortedTitles.length && sortedTitles[i]
          ? (sortedTitles[i] as string)
          : `${chunk.title} (Part ${i + 1})`);

      rawChildChunks.push({ content: subContent, title, startPos, endPos });
    }

    // Tiny chunk auto-merging
    const minThreshold = this.config.chunkMinThreshold;
    const childChunks: ChunkNode[] = [];
    const childSpans: Array<[number, number]> = [];

    let i = 0;
    while (i < rawChildChunks.length) {
      const current = rawChildChunks[i];

      if (charCount(current.content) < minThreshold) {
        if (i + 1 < rawChildChunks.length) {
          const nextChunk = rawChildChunks[i + 1];
          nextChunk.startPos = current.startPos;
          nextChunk.content = contentCps.slice(nextChunk.startPos, nextChunk.endPos).join('');
          nextChunk.title = this.mergeTitles(current.title, nextChunk.title);
          i += 1;
          continue;
        } else if (childChunks.length > 0) {
          const prevChunk = childChunks[childChunks.length - 1];
          const prevStart = childSpans[childSpans.length - 1][0];
          prevChunk.content = contentCps.slice(prevStart, current.endPos).join('');
          childSpans[childSpans.length - 1] = [prevStart, current.endPos];
          prevChunk.endLine = this.childLineRange(chunk, contentCps, prevStart, current.endPos)[1];
          prevChunk.title = this.mergeTitles(prevChunk.title, current.title);
          i += 1;
          continue;
        }
      }

      const [childStart, childEnd] = this.childLineRange(chunk, contentCps, current.startPos, current.endPos);
      childChunks.push(
        new ChunkNode(
          this.generateChunkId(),
          current.title,
          [...chunk.parentPath, chunk.title],
          current.content,
          childStart,
          childEnd,
          currentIteration,
          false,
        ),
      );
      childSpans.push([current.startPos, current.endPos]);
      i += 1;
    }

    const finalChunks: ChunkNode[] = [];
    for (const child of childChunks) {
      finalChunks.push(...(await this.recursivePeel(child, currentIteration + 1)));
    }

    chunk.children = childChunks;
    await this.persistPeelCache(cacheKey, chunk, errorsBefore);

    return finalChunks;
  }

  private buildPeelPrompt(chunk: ChunkNode, estimatedTokens: number): string {
    const maxIter = this.config.chunkMaxTokens;
    const anchorLen = this.config.chunkAnchorLength;
    const parentPath = chunk.parentPath.length
      ? chunk.parentPath.join(' > ')
      : 'Root';
    const contentPreview = codePoints(chunk.content).slice(0, 40000).join('');
    return `You are a document chunking assistant. Your task is to identify logical split points within this text.

## Chunk Information
- Parent path: ${parentPath}
- Current title: ${chunk.title}
- Content length: ${fmt(charCount(chunk.content))} characters (~${fmt(estimatedTokens)} tokens)
- Target chunk size: ${fmt(maxIter)} tokens

## Content to Split
(Note: Content is truncated or summarized if too long for prompt, focusing on representative sections)
\`\`\`
${contentPreview}
\`\`\`

## Your Task
Identify 2-5 split points (anchors) where this content should be divided.

## Special Focus: Atomic Units
- **ATOMIC RULE**: Identify coherent "Atomic Units" that should NEVER be split internally. These include:
    - **TECHNICAL BLOCKS**: Code listings, large tables, data sheets, mathematical proofs.
    - **INSTRUCTIONAL BLOCKS**: Lab procedures, step-by-step guides, complete recipes.
    - **ASSESSMENT BLOCKS**: Exercise sets, problem sets, quiz questions.
- **LEAD-IN RULE**: If a section ends with an Atomic Unit (e.g., Exercises), you MUST find an anchor at the start of the next section (the next # Header) AND an anchor at the start of the Atomic Unit itself.
- **NO FRAGMENTATION**: Do NOT split an Atomic Unit in the middle. If a chunk consists primarily of one Atomic Unit and exceeds the token limit, mark \`is_atomic: true\` rather than breaking the sequence.
- **DENSITY**: Avoid creating chunks smaller than 100 characters unless it is the very end of a chapter.

Rules:
1. SPLIT POINTS: Choose anchors at logical boundaries (between sections, topics, paragraphs).
2. The anchor should be EXACTLY ${anchorLen} characters from the text (including punctuation and spaces).
3. Do NOT hallucinate anchors. The anchor MUST exist in the provided text snippet.
4. IMPORTANT: Only use text from the FIRST 40,000 characters provided above to find anchors. If the text is longer than that, simply find anchors as close to the 20,000 - 35,000 char range as possible.
5. GENERATE TITLES: For each resulting sub-chunk (the parts between anchors), suggest a descriptive title. If a sub-chunk contains multiple headers, generate a title like "Section A & Section B" or "Problems (1.1 to 1.5)".

## Output Format
Return a JSON object:
\`\`\`json
{
  "anchors": [
    {
      "anchor": "exactly ${anchorLen} chars from text", 
      "description": "Start of Exercises",
      "suggested_title": "Section 17.4 & Exercises"
    },
    {
      "anchor": "exactly ${anchorLen} chars from text", 
      "description": "Start of Section 17.5",
      "suggested_title": "Section 17.5: Advanced Topics"
    } 
  ],
  "is_atomic": false
}
\`\`\`

IMPORTANT: Use a string of exactly ${anchorLen} characters for each anchor.
Return ONLY the JSON object. No prose.`;
  }

  /** Peel all base chunks and assemble them under a master root. */
  async buildAndMerge(llmChunks: BaseChunkInput[]): Promise<ChunkNode> {
    this.peelErrors = 0;
    this.cacheHits = 0;
    this.cacheWrites = 0;
    const masterRoot = new ChunkNode('master', 'Document', []);

    for (let idx = 0; idx < llmChunks.length; idx++) {
      const c = llmChunks[idx];
      let title = 'Document Section';
      const content = c.content;
      const lines = content.trim().split('\n');
      for (const line of lines) {
        const headerMatch = /^(#{1,6})\s+([^\n]+)$/.exec(line);
        if (headerMatch) {
          title = headerMatch[2].trim();
          break;
        }
      }

      let isAtomic = c.is_atomic ?? false;
      if (!isAtomic) {
        const contentLower = content.toLowerCase();
        if (/^(#+)\s+(目录|table of contents|toc)$/m.test(contentLower)) {
          isAtomic = true;
          this.logFn(`  Fallback: Auto-detected TOC as ATOMIC for chunk ${idx}`);
        }
      }

      const node = new ChunkNode(
        this.generateChunkId(),
        title,
        [],
        content,
        c.start_line ?? 0,
        c.end_line ?? 0,
        0,
        isAtomic,
      );

      const hitsBefore = this.cacheHits;
      await this.recursivePeel(node);
      masterRoot.children.push(node);
      this.onProgress?.(
        idx + 1,
        llmChunks.length,
        node.id,
        this.cacheHits > hitsBefore,
      );
    }

    if (this.cacheHits > 0) {
      this.logFn(`  [Cache] reused ${this.cacheHits} peeled subtree(s)`);
    }

    return masterRoot;
  }

  /**
   * Save the final peeled chunk tree: tree.json, chunks/*.md and
   * chunks_index.json under `outputDir`. Only leaf nodes become flat files.
   */
  async saveResults(outputDir: FileSystemDirectoryHandle, root: ChunkNode): Promise<void> {
    const flatChunks: ChunkNode[] = [];

    const collect = (node: ChunkNode): void => {
      if (node.id !== 'root' && node.id !== 'master' && node.children.length === 0) {
        flatChunks.push(node);
        return;
      }
      for (const child of node.children) collect(child);
    };

    collect(root);
    await this.writeChunkFiles(outputDir, flatChunks, { includeTree: true, root });
  }

  /** Save the un-peeled base chunks for reference (full_chunks_original/). */
  async saveOriginalChunks(
    outputDir: FileSystemDirectoryHandle,
    baseChunks: BaseChunkInput[],
  ): Promise<void> {
    const originalNodes = baseChunks.map((c, idx) => {
      const i = idx + 1;
      return new ChunkNode(
        `chunk_${String(i).padStart(4, '0')}`,
        `Original Chunk ${i}`,
        [],
        c.content ?? '',
        c.start_line ?? 0,
        c.end_line ?? 0,
        1,
        c.is_atomic ?? false,
      );
    });
    await this.writeChunkFiles(outputDir, originalNodes, {});
  }

  private async writeChunkFiles(
    outputDir: FileSystemDirectoryHandle,
    chunks: ChunkNode[],
    opts: { includeTree?: boolean; root?: ChunkNode },
  ): Promise<void> {
    if (opts.includeTree && opts.root) {
      await writeText(outputDir, 'tree.json', JSON.stringify(opts.root.toDict(), null, 2));
    }

    try {
      await outputDir.removeEntry('chunks');
    } catch {
      // no existing chunks dir
    }
    const chunksDir = await ensureDir(outputDir, 'chunks');

    const chunkIndex: Array<Record<string, unknown>> = [];
    for (const chunk of chunks) {
      const pathStr = chunk.parentPath.length ? chunk.parentPath.join(' > ') : 'Root';
      const metadata = `---
id: ${chunk.id}
title: ${formatYamlScalar(chunk.title)}
parent_path: ${formatYamlScalar(pathStr)}
start_line: ${chunk.startLine}
end_line: ${chunk.endLine}
iteration: ${chunk.iteration}
tokens: ~${this.estimateTokens(chunk.content)}
---

`;
      await writeText(chunksDir, `${chunk.id}.md`, metadata + chunk.content);

      chunkIndex.push({
        id: chunk.id,
        title: chunk.title,
        parent_path: chunk.parentPath,
        start_line: chunk.startLine,
        end_line: chunk.endLine,
        file: `chunks/${chunk.id}.md`,
        tokens: this.estimateTokens(chunk.content),
      });
    }

    await writeText(outputDir, 'chunks_index.json', JSON.stringify(chunkIndex, null, 2));
  }
}

function collectLeaves(node: ChunkNode): ChunkNode[] {
  if (node.children.length === 0) return [node];
  const leaves: ChunkNode[] = [];
  for (const child of node.children) leaves.push(...collectLeaves(child));
  return leaves;
}

/** Code-point-indexed substring search. */
function indexOfCp(haystack: readonly string[], needle: readonly string[]): number {
  if (needle.length === 0) return 0;
  const first = needle[0];
  const limit = haystack.length - needle.length;
  outer: for (let i = 0; i <= limit; i++) {
    if (haystack[i] !== first) continue;
    for (let j = 1; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

import type { InputIdentity, Pdf2SkillConfig, ResettableStage } from './types';
import type { Emitter } from './events';
import { Pdf2SkillError } from './errors';
import type { LlmTransport } from './stages/llmTransport';
import type { LlmStage } from './llm/llmClient';
import { LlmClient } from './llm/llmClient';
import { LlmChunker, type BaseChunk } from './stages/llmChunker';
import { TreeMerger, ChunkNode } from './stages/treeMerger';
import { PEEL_CACHE_VERSION } from './stages/peelCache';
import { SkillEngine } from './stages/skillEngine';
import { RemoteMinerUClient, LocalMinerUClient, type MinerUProgress } from './mineru/clients';
import {
  combineBundleMarkdown,
  copyImagesWithCollisionHandling,
  rewriteImageRefs,
} from './mineru/bundleUtils';
import { CheckpointManager } from './storage/checkpoint';
import { validatePdfFull, sanitizeFilename } from './pdf/validator';
import { mergePdfBytes } from './pdf/merger';
import {
  assertInputIdentity,
  inspectBundleInput,
  inspectInput,
  sameInputIdentity,
} from './input/identity';
import { dirExists, ensureDir, fileExists, getDir, listDir, readText, removeEntry, writeBytes, writeText } from './storage/opfs';

export interface PipelineSourceInput {
  bytes: Uint8Array;
  name: string;
}

export interface PipelineInput {
  kind: 'pdf' | 'markdown' | 'pdf-bundle';
  /** Raw input bytes. Required for single-file runs unless Stage 1 is checkpointed. */
  bytes?: Uint8Array;
  /** Ordered PDF sources for kind === 'pdf-bundle'. */
  sources?: PipelineSourceInput[];
  filename: string;
  /** Pre-validated identity from the facade (avoids rehashing/revalidating). */
  identity?: InputIdentity;
}

export interface MineruProcessor {
  process(
    pdfBytes: Uint8Array,
    filename: string,
    jobRoot: FileSystemDirectoryHandle,
  ): Promise<string>;
}

export interface RunPipelineOptions {
  jobRoot: FileSystemDirectoryHandle;
  config: Pdf2SkillConfig;
  input: PipelineInput;
  /** Pre-validated kebab-case skill name (user-specified output name). */
  outputName?: string;
  fromStage?: ResettableStage;
  restart?: boolean;
  signal?: AbortSignal;
  /** LLM factory (defaults to real clients through the proxy backend). */
  createLlm?: (stage: LlmStage) => LlmTransport;
  /** MinerU factory override (tests inject a mock). */
  createMineru?: (onProgress: (p: MinerUProgress) => void) => MineruProcessor;
  /** Event sink for stage progress and logs. */
  emitter?: Emitter;
}

export interface PipelineResult {
  skillName: string;
  skillMd: string;
  referenceCount: number;
  hasMergedPdf?: boolean;
  mergedPdfError?: string;
}

interface CompletedSourceRecord {
  index: number;
  name: string;
  sha256: string;
  md_file: string;
}

const PEEL_CACHE_DIR = 'peeling_cache';

/**
 * Stage 4 keeps its own checkpoint (generated_skills/.checkpoint.json) whose
 * summaries are keyed by deterministic chunk ids. Any Stage 2/3 re-run
 * rebuilds the tree with different boundaries under the same ids, so stale
 * summaries must never survive into the new run.
 */
async function clearSkillCheckpoint(
  jobRoot: FileSystemDirectoryHandle,
  reason: string,
  log: (level: 'info' | 'warn', message: string) => void,
): Promise<void> {
  const skillDir = await getDir(jobRoot, 'generated_skills');
  if (skillDir && (await fileExists(skillDir, '.checkpoint.json'))) {
    await removeEntry(skillDir, '.checkpoint.json');
    log('info', `${reason}: removed stale generated_skills checkpoint`);
  }
}

/**
 * Remove Stage 1 outputs so a re-run cannot reuse or mix old results. Stage 1
 * skips whenever full.md exists, so --restart / --from-stage pdf_conversion
 * must also drop cached split PDFs and raw conversion zips (parity:
 * main.py::_clear_stage1_artifacts).
 */
async function clearStage1Artifacts(
  jobRoot: FileSystemDirectoryHandle,
  reason: string,
  log: (level: 'info' | 'warn', message: string) => void,
): Promise<void> {
  const removed: string[] = [];
  if (await fileExists(jobRoot, 'full.md')) {
    await removeEntry(jobRoot, 'full.md');
    removed.push('full.md');
  }
  if (await fileExists(jobRoot, 'merged.pdf')) {
    await removeEntry(jobRoot, 'merged.pdf');
    removed.push('merged.pdf');
  }
  if (await dirExists(jobRoot, 'sources')) {
    await removeEntry(jobRoot, 'sources');
    removed.push('sources/');
  }
  if (await dirExists(jobRoot, 'images')) {
    await removeEntry(jobRoot, 'images');
    removed.push('images/');
  }
  if (await dirExists(jobRoot, 'splits')) {
    await removeEntry(jobRoot, 'splits');
    removed.push('splits/');
  }
  for (const entry of await listDir(jobRoot)) {
    if (entry.kind === 'file' && entry.name.endsWith('_mineru_output.zip')) {
      await removeEntry(jobRoot, entry.name);
      removed.push(entry.name);
    }
  }
  if (removed.length > 0) {
    log('info', `${reason}: removed stale Stage 1 artifacts: ${removed.join(', ')}`);
  }
}

async function clearPeelCache(
  jobRoot: FileSystemDirectoryHandle,
  reason: string,
  log: (level: 'info' | 'warn', message: string) => void,
): Promise<void> {
  if (await dirExists(jobRoot, PEEL_CACHE_DIR)) {
    await removeEntry(jobRoot, PEEL_CACHE_DIR);
    log('info', `${reason}: removed peeling cache`);
  }
}

async function hasPipelineArtifacts(jobRoot: FileSystemDirectoryHandle): Promise<boolean> {
  for (const name of ['.checkpoint.json', 'full.md', 'input.md', 'merged.pdf']) {
    if (await fileExists(jobRoot, name)) return true;
  }
  for (const name of [
    'sources',
    'full_chunks_original',
    'full_chunks',
    'generated_skills',
    'peeling_cache',
  ]) {
    if (await dirExists(jobRoot, name)) return true;
  }
  return false;
}

/**
 * Port of main.py::run_pipeline — the 4-stage orchestration with checkpoint
 * resume semantics:
 * - Stage 2 fallback does not write a checkpoint (retried next run)
 * - Stage 3 peel_errors > 0 does not write a checkpoint
 * - Stage 4 has its own fine-grained checkpoint inside generated_skills/
 */
export async function runPipeline(opts: RunPipelineOptions): Promise<PipelineResult> {
  const { jobRoot, config, input, emitter } = opts;
  const log = (
    level: 'info' | 'warn',
    message: string,
    kind: 'stage' | 'run' | 'detail' = 'run',
  ) => emitter?.emit('log', { level, message, kind });
  const stage = (
    s: 'mineru' | 'chunking' | 'peeling' | 'skill',
    status: 'active' | 'done',
    extra?: { percent?: number; detail?: string; resumed?: boolean },
  ) => emitter?.emit('stage', { stage: s, status, ...extra });

  // Long stages report progress via stage events; mirror it into the visible
  // log at 10% milestones so the log box doesn't look idle between stages.
  const progressMarks = new Map<string, number>();
  const logProgress = (label: string, idx: number, total: number, detail = '') => {
    if (total <= 0) return;
    const pct = Math.min(100, Math.floor((idx / total) * 100));
    const bucket = Math.floor(pct / 10) * 10;
    if (idx !== total && progressMarks.get(label) === bucket) return;
    progressMarks.set(label, bucket);
    log('info', `${label} ${idx}/${total}${detail ? ` · ${detail}` : ''}`);
  };

  const createLlm =
    opts.createLlm ?? ((s: LlmStage) => new LlmClient(s, config, opts.signal));

  const checkpoint = new CheckpointManager(jobRoot);
  await checkpoint.load();

  const incomingIdentity =
    input.identity ??
    (input.kind === 'pdf-bundle' && input.sources
      ? await inspectBundleInput(
          input.filename,
          input.sources.map((s) => ({ name: s.name, bytes: s.bytes })),
        )
      : input.bytes !== undefined && input.kind !== 'pdf-bundle'
        ? await inspectInput(input.kind, input.filename, input.bytes)
        : undefined);
  if (incomingIdentity) {
    assertInputIdentity(checkpoint.getInputIdentity(), incomingIdentity, {
      restart: !!opts.restart,
      hasExistingWork: checkpoint.hasProgress() || (await hasPipelineArtifacts(jobRoot)),
    });
  }

  if (opts.restart) {
    await checkpoint.clearAll();
    await clearStage1Artifacts(jobRoot, '--restart', log);
    await clearSkillCheckpoint(jobRoot, '--restart', log);
    await clearPeelCache(jobRoot, '--restart', log);
    log('info', '--restart: all checkpoint data cleared');
  } else if (opts.fromStage) {
    await checkpoint.resetFromStage(opts.fromStage);
    // The tree is rebuilt below, so Stage 4's id-keyed summaries are stale.
    await clearSkillCheckpoint(jobRoot, `--from-stage ${opts.fromStage}`, log);
    if (opts.fromStage === 'pdf_conversion') {
      await clearStage1Artifacts(jobRoot, `--from-stage ${opts.fromStage}`, log);
      // New markdown invalidates every cached peel result.
      await clearPeelCache(jobRoot, `--from-stage ${opts.fromStage}`, log);
    }
    log('info', `--from-stage ${opts.fromStage}: checkpoint reset from '${opts.fromStage}' onwards`);
  }

  if (incomingIdentity && !sameInputIdentity(checkpoint.getInputIdentity(), incomingIdentity)) {
    await checkpoint.setInputIdentity(incomingIdentity);
  }

  // A fallback Stage 2 run never checkpoints, but Stage 3 may still have
  // checkpointed a tree built from those fallback chunks. It must not outlive
  // Stage 2, or the next successful chunking plan is silently discarded.
  if (
    !checkpoint.isStageCompleted('llm_chunking') &&
    checkpoint.isStageCompleted('tree_merging')
  ) {
    await checkpoint.resetFromStage('llm_chunking');
    log(
      'warn',
      'Checkpoint inconsistency: tree_merging completed without llm_chunking. Resetting from Stage 2.',
    );
  }

  const treeCheckpoint = checkpoint.isStageCompleted('tree_merging')
    ? checkpoint.getStageData<{ peel_cache_version?: number }>('tree_merging')
    : undefined;
  if (
    checkpoint.isStageCompleted('tree_merging') &&
    treeCheckpoint?.peel_cache_version !== PEEL_CACHE_VERSION
  ) {
    await checkpoint.resetFromStage('tree_merging');
    log(
      'warn',
      `Stage 3 checkpoint was built by an older peel algorithm (expected peel_cache_version=${PEEL_CACHE_VERSION}); rebuilding tree.`,
    );
  }

  // ── Stage 1: PDF → Markdown ────────────────────────────────────────
  let mdFile = 'full.md';
  let mergedPdfError: string | undefined;
  let hasMergedPdf = await fileExists(jobRoot, 'merged.pdf');

  const createMineruClient = (
    onProgress: (p: MinerUProgress) => void,
  ): MineruProcessor => {
    if (opts.createMineru) return opts.createMineru(onProgress);
    const mineruOpts = { signal: opts.signal, onProgress };
    return config.mineru.api_mode === 'local'
      ? new LocalMinerUClient(config, mineruOpts)
      : new RemoteMinerUClient(config, mineruOpts);
  };

  if (!checkpoint.isStageCompleted('pdf_conversion')) {
    stage('mineru', 'active');
    if (input.kind === 'markdown') {
      if (input.bytes !== undefined) {
        await writeBytes(jobRoot, 'input.md', input.bytes);
      }
      await checkpoint.markStageCompleted('pdf_conversion', { md_file: 'input.md' });
      mdFile = 'input.md';
    } else if (input.kind === 'pdf-bundle') {
      const sources = input.sources ?? [];
      if (sources.length < 2) {
        throw new Pdf2SkillError(
          'INPUT_INVALID',
          '缺少多 PDF 输入文件且 Stage 1 未完成',
          '请重新选择至少 2 份 PDF 文件后运行',
          'mineru',
        );
      }

      // Generate merged.pdf as an independent downloadable artifact (ADR 0001).
      // Any failure here is non-fatal and must never block Skill generation.
      if (!hasMergedPdf) {
        try {
          log('info', `正在独立生成合并 PDF（共 ${sources.length} 份）…`);
          const mergedBytes = await mergePdfBytes(
            sources.map((s) => ({ name: s.name, bytes: s.bytes })),
          );
          await writeBytes(jobRoot, 'merged.pdf', mergedBytes);
          hasMergedPdf = true;
          log(
            'info',
            `merged.pdf 已生成（${(mergedBytes.byteLength / 1024 / 1024).toFixed(1)} MB）`,
          );
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          mergedPdfError = msg;
          log('warn', `合并 PDF 生成失败，但不影响 Skill 生成：${msg}`);
        }
      }

      const sourceIdentities = incomingIdentity?.sources ?? [];
      const existingStageData =
        (checkpoint.getStageData('pdf_conversion') as {
          completed_sources?: CompletedSourceRecord[];
        }) ?? {};
      const completedMap = new Map<number, CompletedSourceRecord>();
      for (const rec of existingStageData.completed_sources ?? []) {
        completedMap.set(rec.index, rec);
      }
      const sortedCompletedSources = () =>
        Array.from(completedMap.values()).sort((a, b) => a.index - b.index);

      const sourcesRoot = await ensureDir(jobRoot, 'sources');
      const sharedImagesDir = await ensureDir(jobRoot, 'images');
      const assembledMap = new Map<number, { name: string; markdown: string }>();

      interface PendingSource {
        index: number;
        name: string;
        safeName: string;
        bytes: Uint8Array;
        sourceDir: FileSystemDirectoryHandle;
        prefix: string;
        sourceRelMd: string;
        sha256: string;
      }
      const pendingSources: PendingSource[] = [];

      for (let i = 0; i < sources.length; i++) {
        if (opts.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const src = sources[i];
        const prefix = String(i + 1).padStart(2, '0');
        const safeName = sanitizeFilename(src.name);
        const safeStem = safeName.replace(/\.pdf$/i, '').slice(0, 48) || `source_${prefix}`;
        const sourceDirName = `${prefix}_${safeStem}`;
        const sourceRelMd = `sources/${sourceDirName}/full.md`;
        const srcSha = sourceIdentities[i]?.sha256 ?? '';

        const prev = completedMap.get(i);
        const sourceDir = await ensureDir(sourcesRoot, sourceDirName);
        if (
          prev &&
          prev.name === src.name &&
          prev.sha256 === srcSha &&
          prev.md_file === sourceRelMd &&
          (await fileExists(sourceDir, 'full.md'))
        ) {
          log('info', `[${i + 1}/${sources.length}] 复用已解析结果：${src.name}`);
          const savedMd = await readText(sourceDir, 'full.md');
          assembledMap.set(i, { name: src.name, markdown: savedMd });
          stage('mineru', 'active', {
            percent: Math.trunc(((i + 1) / sources.length) * 100),
            detail: `${i + 1}/${sources.length} · ${src.name}（复用）`,
          });
          continue;
        }
        pendingSources.push({
          index: i,
          name: src.name,
          safeName,
          bytes: src.bytes,
          sourceDir,
          prefix,
          sourceRelMd,
          sha256: srcSha,
        });
      }

      const recordCompletedSource = async (meta: PendingSource, md: string) => {
        const rec: CompletedSourceRecord = {
          index: meta.index,
          name: meta.name,
          sha256: meta.sha256,
          md_file: meta.sourceRelMd,
        };
        completedMap.set(meta.index, rec);
        // Save per-source progress without marking pdf_conversion complete yet.
        await checkpoint.setStageData('pdf_conversion', {
          completed_sources: sortedCompletedSources(),
        });
        assembledMap.set(meta.index, { name: meta.name, markdown: md });
        log('info', `[${meta.index + 1}/${sources.length}] 解析完成：${meta.name}`);
      };

      if (pendingSources.length > 0) {
        if (config.mineru.api_mode !== 'local' && !opts.createMineru) {
          log('info', `批量提交 MinerU 解析：共 ${pendingSources.length} 份 PDF`, 'stage');
          const pendingByIndex = new Map(pendingSources.map((s) => [s.index, s]));
          const batchClient = new RemoteMinerUClient(config, {
            signal: opts.signal,
            onProgress: (p) => {
              stage('mineru', 'active', {
                percent: p.pct,
                detail: p.total > 0 ? `${p.phase} (${p.extracted}/${p.total}页)` : p.phase,
              });
              logProgress('MinerU 批量', p.extracted, p.total, p.phase);
            },
          });
          await batchClient.processBatchSources(
            pendingSources.map((s) => ({
              index: s.index,
              name: s.safeName,
              bytes: s.bytes,
              sourceDir: s.sourceDir,
              prefix: s.prefix,
            })),
            sharedImagesDir,
            async (sourceIndex, markdown) => {
              const meta = pendingByIndex.get(sourceIndex);
              if (meta) await recordCompletedSource(meta, markdown);
            },
          );
        } else {
          for (const pending of pendingSources) {
            if (opts.signal?.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            const { index: i } = pending;
            log('info', `[${i + 1}/${sources.length}] MinerU 解析：${pending.name}`, 'stage');
            const client = createMineruClient((p) => {
              const overall = Math.trunc(((i + p.pct / 100) / sources.length) * 100);
              stage('mineru', 'active', {
                percent: overall,
                detail: `${i + 1}/${sources.length} · ${pending.name} · ${p.phase} ${p.extracted}/${p.total}页`,
              });
              logProgress(`MinerU [${i + 1}/${sources.length}]`, p.extracted, p.total, p.phase);
            });
            let md = await client.process(pending.bytes, pending.safeName, pending.sourceDir);

            // Copy images into shared jobRoot/images/ and rewrite only colliding names.
            const srcImgDir = await getDir(pending.sourceDir, 'images');
            if (srcImgDir) {
              const renames = await copyImagesWithCollisionHandling(
                srcImgDir,
                sharedImagesDir,
                pending.prefix,
              );
              if (renames.size > 0) {
                md = rewriteImageRefs(md, renames);
                log(
                  'info',
                  `[${i + 1}/${sources.length}] 已为 ${renames.size} 个同名图片添加前缀 ${pending.prefix}_ 并更新引用`,
                  'detail',
                );
              }
            }

            await writeText(pending.sourceDir, 'full.md', md);
            await recordCompletedSource(pending, md);
          }
        }
      }

      const assembled = sources.map((s, i) => assembledMap.get(i) ?? { name: s.name, markdown: '' });
      const combinedMd = combineBundleMarkdown(assembled);
      await writeText(jobRoot, 'full.md', combinedMd);
      await checkpoint.markStageCompleted('pdf_conversion', {
        md_file: 'full.md',
        completed_sources: sortedCompletedSources(),
      });
    } else {
      if (input.bytes === undefined) {
        throw new Pdf2SkillError(
          'PDF_INVALID_NAME',
          '缺少输入文件且 Stage 1 未完成',
          '请重新提供 PDF 文件',
          'mineru',
        );
      }
      const validation = incomingIdentity
        ? null
        : await validatePdfFull(input.bytes, input.filename);
      if (validation) {
        throw new Pdf2SkillError(
          validation.code,
          validation.message,
          validation.advice,
          'mineru',
        );
      }
      if (await fileExists(jobRoot, 'full.md')) {
        log('info', 'Markdown already generated. Skipping conversion.');
      } else {
        const safeName = sanitizeFilename(input.filename);
        const client = createMineruClient((p) => {
          stage('mineru', 'active', {
            percent: p.pct,
            detail: `${p.phase} ${p.extracted}/${p.total}页`,
          });
          logProgress('MinerU', p.extracted, p.total, p.phase);
        });
        const md = await client.process(input.bytes, safeName, jobRoot);
        await writeText(jobRoot, 'full.md', md);
      }
      await checkpoint.markStageCompleted('pdf_conversion', { md_file: 'full.md' });
    }
    stage('mineru', 'done', { percent: 100 });
  } else {
    const data = (checkpoint.getStageData('pdf_conversion') as { md_file?: string }) ?? {};
    mdFile = data.md_file ?? 'full.md';
    stage('mineru', 'done', { percent: 100, resumed: true });
    log('info', `Loaded existing markdown: ${mdFile}`);
  }
  const content = await readText(jobRoot, mdFile);

  // ── Stage 2: LLM chunking ──────────────────────────────────────────
  let baseChunks: BaseChunk[];
  if (!checkpoint.isStageCompleted('llm_chunking')) {
    stage('chunking', 'active');
    log('info', 'Stage 2 · Chunking', 'stage');
    const chunker = new LlmChunker(createLlm('chunking'));
    const splitData = await chunker.split(content);
    baseChunks = chunker.extractChunks(splitData);
    log('info', `Chunking complete: ${baseChunks.length} base chunks`);
    if (splitData.fallback) {
      log('warn', 'Stage 2 used fallback (LLM failed). Checkpoint NOT saved — will retry on next run.');
    } else {
      await checkpoint.markStageCompleted('llm_chunking', { base_chunks: baseChunks });
    }
    stage('chunking', 'done');
  } else {
    const data = (checkpoint.getStageData('llm_chunking') as { base_chunks?: BaseChunk[] }) ?? {};
    baseChunks = data.base_chunks ?? [];
    log('info', `Loaded ${baseChunks.length} base chunks from checkpoint`);
    stage('chunking', 'done', { resumed: true });
  }

  const merger = new TreeMerger(createLlm('peeling'), {
    config: {
      chunkMaxTokens: config.pdf.chunk_max_tokens,
      chunkMaxIterations: config.pdf.chunk_max_iterations,
      chunkAnchorLength: config.pdf.chunk_anchor_length,
      chunkMinThreshold: config.pdf.chunk_min_threshold,
    },
    cacheDir: await ensureDir(jobRoot, PEEL_CACHE_DIR),
    onProgress: (idx, total, chunkId, cached) => {
      stage('peeling', 'active', {
        percent: Math.trunc((idx / total) * 100),
        detail: `${chunkId} (${idx}/${total})${cached ? ' · 缓存' : ''}`,
      });
      logProgress('Peeling', idx, total, `${chunkId}${cached ? ' · 缓存' : ''}`);
    },
    log: (m, level = 'info') => log(level, m, 'detail'),
  });
  await merger.saveOriginalChunks(await ensureDir(jobRoot, 'full_chunks_original'), baseChunks);
  log('info', 'Original chunks saved to: full_chunks_original/', 'detail');

  // ── Stage 3: tree merging / TOC drilling ───────────────────────────
  let masterRoot: ChunkNode;
  if (!checkpoint.isStageCompleted('tree_merging')) {
    stage('peeling', 'active');
    log('info', 'Stage 3 · Peeling', 'stage');
    // Rebuilding the tree may change chunk boundaries under the same
    // deterministic ids, so Stage 4's summaries would describe old content.
    await clearSkillCheckpoint(jobRoot, 'Stage 3 rebuild', log);
    masterRoot = await merger.buildAndMerge(baseChunks);
    await merger.saveResults(await ensureDir(jobRoot, 'full_chunks'), masterRoot);
    log(
      'info',
      `Peeling cache: ${merger.cacheHits} hit(s), ${merger.cacheWrites} written.`,
    );
    if (merger.peelErrors > 0) {
      log(
        'warn',
        `Stage 3 had ${merger.peelErrors} LLM error(s) during peeling. Checkpoint NOT saved — will retry on next run.`,
      );
    } else {
      await checkpoint.markStageCompleted('tree_merging', {
        master_root: masterRoot.toDict(),
        peel_cache_version: PEEL_CACHE_VERSION,
      });
    }
    stage('peeling', 'done', { percent: 100 });
  } else {
    const data = (checkpoint.getStageData('tree_merging') as { master_root?: Record<string, unknown> }) ?? {};
    masterRoot = ChunkNode.fromDict(data.master_root ?? {});
    log('info', 'Loading merged tree from checkpoint...');
    stage('peeling', 'done', { percent: 100, resumed: true });
  }

  // ── Stage 4: skill generation ──────────────────────────────────────
  stage('skill', 'active');
  log('info', 'Stage 4 · Skill generation', 'stage');
  const bookTitle = opts.outputName || input.filename.replace(/\.[^.]*$/, '');
  const skillDir = await ensureDir(jobRoot, 'generated_skills');
  const engine = new SkillEngine(skillDir, createLlm('skill_engine'), {
    jobRoot,
    skillName: opts.outputName,
    onProgress: (idx, total, title) => {
      stage('skill', 'active', {
        percent: Math.trunc((idx / total) * 100),
        detail: `${title.slice(0, 20)} (${idx}/${total})`,
      });
      logProgress('Skill generation', idx, total, title.slice(0, 20));
    },
    log: (m, level = 'info') => log(level, m, 'detail'),
  });
  await engine.generate(masterRoot, bookTitle);

  const skillMd = await readText(skillDir, 'SKILL.md');
  const refDir = await ensureDir(skillDir, 'references');
  let referenceCount = 0;
  for (const entry of await listDir(refDir)) {
    if (entry.kind === 'file' && entry.name.endsWith('.md')) referenceCount++;
  }
  const nameMatch = /^name:\s*(.+)$/m.exec(skillMd);
  stage('skill', 'done', { percent: 100 });
  log('info', `Skill generation complete: ${referenceCount} reference files`);
  log('info', 'Pipeline finished');

  return {
    skillName: nameMatch ? nameMatch[1].trim() : bookTitle,
    skillMd,
    referenceCount,
    hasMergedPdf,
    ...(mergedPdfError ? { mergedPdfError } : {}),
  };
}

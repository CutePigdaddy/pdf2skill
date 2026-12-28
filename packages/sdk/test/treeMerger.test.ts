import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TreeMerger, ChunkNode } from '../src/stages/treeMerger';
import type { LlmTransport } from '../src/stages/llmTransport';
import { mockOpfsRoot, type MockDirHandle } from './helpers/mockOpfs';
import { ensureDir, readText, listDir, writeText } from '../src/storage/opfs';
import { peelCacheKey } from '../src/stages/peelCache';

function mockLlm(handler: (prompt: string) => string): LlmTransport & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    async chat(prompt: string) {
      prompts.push(prompt);
      return handler(prompt);
    },
    parseJson: (t: string) => JSON.parse(t),
  };
}

describe('findAnchorPosition', () => {
  const merger = new TreeMerger(mockLlm(() => ''));

  it('finds exact matches (code-point indexed)', () => {
    const content = 'aaaaChapter One starts herebbbb';
    expect(merger.findAnchorPosition(content, 'Chapter One starts here')).toBe(4);
  });

  it('trims the anchor before matching', () => {
    expect(merger.findAnchorPosition('xxhello worldyy', '  hello world  ')).toBe(2);
  });

  it('returns -1 for empty anchors', () => {
    expect(merger.findAnchorPosition('content', '   ')).toBe(-1);
  });

  it('fuzzy matches anchors with small edits within threshold', () => {
    // threshold for a 30-char anchor = max(2, 6) = 6
    const target = 'The beginning of section five is here';
    const anchor = 'The beginxing of section five is here'; // 2 edits
    expect(merger.findAnchorPosition(target, anchor)).toBe(0);
  });

  it('rejects anchors beyond the distance threshold', () => {
    const target = 'The beginning of section five is here';
    const anchor = 'xxxxxxxx of section five is here'; // 9 edits > 6
    expect(merger.findAnchorPosition(target, anchor)).toBe(-1);
  });

  it('skips fuzzy matching for content over 50k chars', () => {
    const content = 'a'.repeat(50001);
    expect(merger.findAnchorPosition(content, 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzz')).toBe(-1);
  });

  it('restricts the fuzzy window to first/last 20% for content over 20k chars', () => {
    const head = 'anchor lives at the very start!!';
    const marker = 'XQ7_MARKER_IN_MIDDLE';
    const middle = 'm'.repeat(10000) + marker + 'm'.repeat(10000);
    const tail = 'tail anchor at the very end here!';
    const content = head + middle + tail; // 20084 chars > 20000
    // The marker sits around position 10031 — deep middle, outside both
    // 20% windows. A near-match (1 edit, threshold 4) must not be found.
    const midAnchor = 'XZ7_MARKER_IN_MIDDLE';
    expect(merger.findAnchorPosition(content, midAnchor)).toBe(-1);
    // ...while the head is still findable exactly
    expect(merger.findAnchorPosition(content, 'anchor lives at the very start')).toBe(0);
  });

  it('treats astral characters as single code points', () => {
    const content = '😀😀😀target string here';
    expect(merger.findAnchorPosition(content, 'target string here')).toBe(3);
  });

  it('reports start and miss diagnostics', () => {
    const start = merger.findAnchorMatch(
      '## Groups\nWe begin our study',
      '  ## Groups\nWe begin our study  ',
    );
    expect(start.pos).toBe(0);
    expect(start.detail).toContain('start');

    const miss = merger.findAnchorMatch('a'.repeat(50001), 'z'.repeat(30));
    expect(miss.pos).toBe(-1);
    expect(miss.detail).toContain('skipped');

    const near = merger.findAnchorMatch(
      'The beginning of section five is here',
      'xxxxxxxx of section five is here',
    );
    expect(near.pos).toBe(-1);
    expect(near.detail).toContain('nearest');
  });
});

describe('recursivePeel', () => {
  it('returns small chunks untouched', async () => {
    const merger = new TreeMerger(mockLlm(() => { throw new Error('should not call LLM'); }));
    const node = new ChunkNode('chunk_0001', 'Small', [], 'tiny content', 1, 2, 1);
    const result = await merger.recursivePeel(node);
    expect(result).toEqual([node]);
  });

  it('returns atomic chunks untouched', async () => {
    const merger = new TreeMerger(mockLlm(() => { throw new Error('should not call LLM'); }));
    const node = new ChunkNode('chunk_0001', 'TOC', [], 'x'.repeat(30000), 1, 2, 1, true);
    const result = await merger.recursivePeel(node);
    expect(result).toEqual([node]);
  });

  it('splits at found anchors and merges tiny trailing chunks', async () => {
    const secA = '# Section A\n\n' + 'alpha content '.repeat(200); // ~3k chars
    const secB = '# Section B\n\n' + 'beta content '.repeat(200);
    const secC = '# Section C\n\n' + 'gamma content '.repeat(200);
    const content = secA + secB + secC;

    const anchorB = '# Section B\n\nbeta content beta c'; // 30 chars
    const anchorC = '# Section C\n\ngamma content gamma ';
    const llm = mockLlm(() =>
      JSON.stringify({
        anchors: [
          { anchor: anchorB, description: 'Section B', suggested_title: 'Section B' },
          { anchor: anchorC, description: 'Section C', suggested_title: 'Section C' },
        ],
        is_atomic: false,
      }),
    );
    // Disable auto-merge interference; lower token limit so the 7.8k-char
    // content actually gets peeled.
    const merger = new TreeMerger(llm, { chunkMinThreshold: 1, chunkMaxTokens: 1000 });
    const node = new ChunkNode('chunk_0001', 'Big Chapter', [], content, 1, 100, 1);
    const leaves = await merger.recursivePeel(node);

    expect(node.children.length).toBe(3);
    expect(node.children[0].title).toBe('Section A');
    expect(node.children[1].title).toBe('Section B');
    expect(node.children[2].title).toBe('Section C');
    // children are still too big? ~3k chars -> 1500 tokens < 10000 -> leaves
    expect(leaves.map((l) => l.id)).toEqual(node.children.map((c) => c.id));
    expect(node.children[1].parentPath).toEqual(['Big Chapter']);
    expect(merger.peelErrors).toBe(0);
  });

  it('merges tiny chunks into the next sibling', async () => {
    const part1 = 'A'.repeat(3000);
    const part2 = 'B'.repeat(3000);
    const part3 = 'C'.repeat(100); // tiny -> merged into previous or next
    const content = part1 + part2 + part3;
    const anchor2 = 'B'.repeat(30);
    const llm = mockLlm(() =>
      JSON.stringify({
        anchors: [
          { anchor: anchor2, description: '', suggested_title: 'Part B' },
          { anchor: 'C'.repeat(30), description: '', suggested_title: 'Part C' },
        ],
        is_atomic: false,
      }),
    );
    const merger = new TreeMerger(llm, { chunkMinThreshold: 1000, chunkMaxTokens: 1000 });
    const node = new ChunkNode('chunk_0001', 'Chapter', [], content, 1, 100, 1);
    await merger.recursivePeel(node);
    // Anchor titles describe the segment starting at the anchor, so:
    // [0,3000) has no LLM title -> 'Chapter (Part 1)'; [3000,6000) 'Part B';
    // [6000,6100) 'Part C'. The last (100 chars < 1000) has no next sibling
    // and merges into the previous one.
    expect(node.children.length).toBe(2);
    expect(node.children[0].title).toBe('Chapter (Part 1)');
    expect(node.children[1].content.endsWith(part3)).toBe(true);
    expect(node.children[1].title).toBe('Part B & Part C');
  });

  it('counts peel errors on unparseable responses and keeps the chunk', async () => {
    const llm = mockLlm(() => 'This is not JSON at all {{{');
    const merger = new TreeMerger(llm);
    // 60k Latin chars ≈ 15k tokens under the CJK-weighted estimator, so the
    // chunk exceeds the default 10k-token limit and the peel LLM is called.
    const node = new ChunkNode('chunk_0001', 'Big', [], 'x'.repeat(60000), 1, 100, 1);
    const result = await merger.recursivePeel(node);
    expect(result).toEqual([node]);
    expect(node.children.length).toBe(0);
    expect(merger.peelErrors).toBe(1);
  });

  it('propagates LLM_PARSE from unparseable responses but swallows LLM_TIMEOUT', async () => {
    // swallowed: timeout
    const timeoutLlm = mockLlm(() => { throw Object.assign(new Error('timeout'), { code: 'LLM_TIMEOUT' }); });
    const m1 = new TreeMerger(timeoutLlm);
    const n1 = new ChunkNode('c', 't', [], 'x'.repeat(60000), 1, 2, 1);
    expect(await m1.recursivePeel(n1)).toEqual([n1]);
    expect(m1.peelErrors).toBe(1);

    // swallowed: LLM_PARSE (JSON decode / response format errors)
    const parseLlm = mockLlm(() => { throw Object.assign(new Error('bad format'), { code: 'LLM_PARSE' }); });
    const m2 = new TreeMerger(parseLlm);
    const n2 = new ChunkNode('c', 't', [], 'x'.repeat(60000), 1, 2, 1);
    expect(await m2.recursivePeel(n2)).toEqual([n2]);
    expect(m2.peelErrors).toBe(1);

    // propagated: auth error (Python ValueError)
    const authLlm = mockLlm(() => { throw Object.assign(new Error('401'), { code: 'LLM_AUTH' }); });
    const m3 = new TreeMerger(authLlm);
    const n3 = new ChunkNode('c', 't', [], 'x'.repeat(60000), 1, 2, 1);
    await expect(m3.recursivePeel(n3)).rejects.toMatchObject({ code: 'LLM_AUTH' });
  });

  it('honours the AI atomic decision', async () => {
    const llm = mockLlm(() => JSON.stringify({ anchors: [], is_atomic: true }));
    const merger = new TreeMerger(llm);
    const node = new ChunkNode('chunk_0001', 'Exercises', [], 'q'.repeat(60000), 1, 100, 1);
    const result = await merger.recursivePeel(node);
    expect(result).toEqual([node]);
    expect(node.isAtomic).toBe(true);
  });

  it('derives titles from content headers', async () => {
    const h1 = '# First Header\n\n' + 'a'.repeat(3000);
    const h2 = '# Second Header\n\n' + 'b'.repeat(3000);
    const content = h1 + h2;
    const llm = mockLlm(() =>
      JSON.stringify({
        anchors: [{ anchor: '# Second Header\n\n' + 'b'.repeat(15), description: '', suggested_title: 'Chapter (Part 2)' }],
        is_atomic: false,
      }),
    );
    const merger = new TreeMerger(llm, { chunkMinThreshold: 1, chunkMaxTokens: 1500 });
    const node = new ChunkNode('chunk_0001', 'Chapter', [], content, 1, 100, 1);
    await merger.recursivePeel(node);
    expect(node.children[0].title).toBe('First Header');
    expect(node.children[1].title).toBe('Second Header');
  });

  it('does not warn when the anchor starts the chunk', async () => {
    const logs: Array<{ msg: string; level?: string }> = [];
    const content = '## Groups\nWe begin our study ' + 'x'.repeat(200);
    const anchor = '## Groups\nWe begin our study';
    const llm = mockLlm(() =>
      JSON.stringify({
        anchors: [{ anchor, description: '', suggested_title: 'Groups' }],
        is_atomic: false,
      }),
    );
    const merger = new TreeMerger(llm, {
      config: { chunkMaxTokens: 5, chunkMinThreshold: 1 },
      log: (msg, level) => logs.push({ msg, level }),
    });
    const node = new ChunkNode('chunk_0001', 'Root', [], content, 1, 2, 1);

    await merger.recursivePeel(node);

    expect(logs.some((l) => l.msg.includes('Could not find anchor'))).toBe(false);
    expect(logs.some((l) => l.msg.includes('chunk start') && l.level === 'info')).toBe(true);
  });

  it('stops at max iterations', async () => {
    let calls = 0;
    const llm = mockLlm(() => {
      calls += 1;
      return JSON.stringify({
        anchors: [{ anchor: 'y'.repeat(30), description: '', suggested_title: 'mid' }],
        is_atomic: false,
      });
    });
    const merger = new TreeMerger(llm, { chunkMaxIterations: 2, chunkMinThreshold: 1 });
    const node = new ChunkNode('chunk_0001', 'Chapter', [], 'x'.repeat(60000) + 'y'.repeat(30), 1, 100, 1);
    const leaves = await merger.recursivePeel(node);
    // First peel splits into two; the 60k-char half would need iteration 3,
    // which exceeds maxIterations=2, so it is kept as-is with no extra LLM call.
    expect(calls).toBe(1);
    expect(node.children.length).toBe(2);
    expect(leaves).toHaveLength(2);
    const big = leaves.find((l) => l.content.length === 60000)!;
    expect(big.iteration).toBe(2);
    expect(big.children.length).toBe(0);
  });
});

describe('peeling cache', () => {
  const cacheConfig = { chunkMinThreshold: 1, chunkMaxTokens: 1000 };

  function cacheFixture(): { content: string; anchors: Array<Record<string, string>> } {
    const secA = '# Section A\n\n' + 'alpha content '.repeat(200);
    const secB = '# Section B\n\n' + 'beta content '.repeat(200);
    const secC = '# Section C\n\n' + 'gamma content '.repeat(200);
    return {
      content: secA + secB + secC,
      anchors: [
        { anchor: '# Section B\n\nbeta content beta c', description: '', suggested_title: 'Section B' },
        { anchor: '# Section C\n\ngamma content gamma ', description: '', suggested_title: 'Section C' },
      ],
    };
  }

  it('reuses a cached subtree without calling the LLM and assigns fresh ids', async () => {
    const { content, anchors } = cacheFixture();
    const jobRoot = mockOpfsRoot();
    const cacheDir = await ensureDir(jobRoot, 'peeling_cache');

    const llm1 = mockLlm(() => JSON.stringify({ anchors, is_atomic: false }));
    const merger1 = new TreeMerger(llm1, { config: cacheConfig, cacheDir });
    const root1 = await merger1.buildAndMerge([{ content, start_line: 1, end_line: 100 }]);
    expect(root1.children[0].children.length).toBe(3);
    expect(merger1.cacheWrites).toBeGreaterThan(0);

    const progress: boolean[] = [];
    const llm2 = mockLlm(() => {
      throw new Error('cache miss');
    });
    const merger2 = new TreeMerger(llm2, {
      config: cacheConfig,
      cacheDir,
      onProgress: (_idx, _total, _id, cached) => progress.push(!!cached),
    });
    const root2 = await merger2.buildAndMerge([{ content, start_line: 1, end_line: 100 }]);

    expect(llm2.prompts).toEqual([]);
    expect(merger2.cacheHits).toBeGreaterThan(0);
    expect(root2.children[0].children.length).toBe(3);
    expect(progress).toEqual([true]);

    const ids = [root2.children[0].id, ...root2.children[0].children.map((c) => c.id)];
    expect(new Set(ids).size).toBe(ids.length);
    expect(root2.children[0].children[1].parentPath).toEqual(['Section A']);
    expect(root2.children[0].children[1].content).toBe(root1.children[0].children[1].content);
  });

  it('does not cache a subtree that had peel errors', async () => {
    const { content } = cacheFixture();
    const jobRoot = mockOpfsRoot();
    const cacheDir = await ensureDir(jobRoot, 'peeling_cache');

    const broken = mockLlm(() => 'not json at all {{{');
    const merger1 = new TreeMerger(broken, { config: cacheConfig, cacheDir });
    await merger1.buildAndMerge([{ content, start_line: 1, end_line: 100 }]);
    expect(merger1.peelErrors).toBe(1);
    expect(merger1.cacheWrites).toBe(0);

    const healthy = mockLlm(() => JSON.stringify({ anchors: [], is_atomic: false }));
    const merger2 = new TreeMerger(healthy, { config: cacheConfig, cacheDir });
    await merger2.buildAndMerge([{ content, start_line: 1, end_line: 100 }]);
    expect(healthy.prompts.length).toBe(1);
    expect(merger2.cacheHits).toBe(0);
  });

  it('invalidates the cache when peeling config changes', async () => {
    const jobRoot = mockOpfsRoot();
    const cacheDir = await ensureDir(jobRoot, 'peeling_cache');
    const content = 'x'.repeat(60000);

    const llm1 = mockLlm(() => JSON.stringify({ anchors: [], is_atomic: false }));
    const merger1 = new TreeMerger(llm1, {
      config: { chunkMaxTokens: 1000, chunkMinThreshold: 1 },
      cacheDir,
    });
    await merger1.buildAndMerge([{ content }]);
    expect(merger1.cacheWrites).toBe(1);

    const llm2 = mockLlm(() => JSON.stringify({ anchors: [], is_atomic: false }));
    const merger2 = new TreeMerger(llm2, {
      config: { chunkMaxTokens: 1000, chunkMinThreshold: 1000 },
      cacheDir,
    });
    await merger2.buildAndMerge([{ content }]);
    expect(llm2.prompts.length).toBe(1);
    expect(merger2.cacheHits).toBe(0);
  });

  it('ignores cache entries written by an older peel version', async () => {
    const jobRoot = mockOpfsRoot();
    const cacheDir = await ensureDir(jobRoot, 'peeling_cache');
    const content = 'x'.repeat(60000);
    const config = {
      chunkMaxTokens: 1000,
      chunkMaxIterations: 5,
      chunkAnchorLength: 30,
      chunkMinThreshold: 1,
    };
    const key = await peelCacheKey({
      content,
      title: 'Big',
      parentPath: [],
      startLine: 0,
      endLine: 0,
      iteration: 2,
      config,
    });
    await writeText(cacheDir, `${key}.json`, JSON.stringify({ version: 1, node: { id: 'stale' } }));

    const llm = mockLlm(() => JSON.stringify({ anchors: [], is_atomic: false }));
    const merger = new TreeMerger(llm, { config, cacheDir });
    const node = new ChunkNode('chunk_0001', 'Big', [], content, 0, 0, 1);
    await merger.recursivePeel(node);

    expect(llm.prompts.length).toBe(1);
    expect(merger.cacheHits).toBe(0);
    expect(merger.cacheWrites).toBe(1);
  });
});

describe('buildAndMerge and persistence', () => {
  it('builds a master root, detects TOC, and assigns sequential ids', async () => {
    const toc = '# 目录\n1. Chapter One ... 1\n2. Chapter Two ... 5';
    const ch1 = '# Chapter One\n' + 'one content '.repeat(300);
    const ch2 = '# Chapter Two\n' + 'two content '.repeat(300);
    const llm = mockLlm(() => JSON.stringify({ anchors: [], is_atomic: false }));
    const merger = new TreeMerger(llm);
    const root = await merger.buildAndMerge([
      { content: toc, start_line: 1, end_line: 3 },
      { content: ch1, start_line: 4, end_line: 310 },
      { content: ch2, start_line: 311, end_line: 700 },
    ]);
    expect(root.id).toBe('master');
    expect(root.title).toBe('Document');
    expect(root.children.map((c) => c.id)).toEqual(['chunk_0001', 'chunk_0002', 'chunk_0003']);
    expect(root.children[0].title).toBe('目录');
    expect(root.children[0].isAtomic).toBe(true); // auto-detected TOC
    expect(root.children[1].title).toBe('Chapter One');
    expect(root.children[1].startLine).toBe(4);
  });

  it('writes tree.json, chunks/*.md and chunks_index.json with exact frontmatter', async () => {
    const llm = mockLlm(() => JSON.stringify({ anchors: [], is_atomic: false }));
    const merger = new TreeMerger(llm);
    const content = '# Chapter\n\n' + 'some content '.repeat(100);
    const root = await merger.buildAndMerge([{ content, start_line: 1, end_line: 210 }]);

    const jobRoot = mockOpfsRoot() as unknown as MockDirHandle;
    const outDir = await ensureDir(jobRoot as never, 'full_chunks');
    await merger.saveResults(outDir, root);

    const treeJson = JSON.parse(await readText(outDir, 'tree.json'));
    expect(treeJson.id).toBe('master');
    expect(treeJson.children[0].line_range).toEqual([1, 210]);

    const index = JSON.parse(await readText(outDir, 'chunks_index.json'));
    expect(index).toHaveLength(1);
    expect(index[0].file).toBe('chunks/chunk_0001.md');
    expect(index[0].parent_path).toEqual([]);
    expect(index[0].tokens).toBe(merger.estimateTokens(content));

    const chunksDir = await (outDir as unknown as MockDirHandle).getDirectoryHandle('chunks');
    const names = await listDir(chunksDir);
    expect(names.map((e) => e.name)).toEqual(['chunk_0001.md']);

    const md = await readText(chunksDir, 'chunk_0001.md');
    const expected = `---
id: chunk_0001
title: Chapter
parent_path: Root
start_line: 1
end_line: 210
iteration: 0
tokens: ~${merger.estimateTokens(content)}
---

${content}`;
    expect(md).toBe(expected);
  });

  it('quotes unsafe YAML scalars in chunk frontmatter', async () => {
    const llm = mockLlm(() => '""');
    const merger = new TreeMerger(llm);
    const root = new ChunkNode('master', 'Document', []);
    root.children.push(
      new ChunkNode('chunk_0001', '*7.6 注意: 边界', ['Part: One', '*2'], 'body', 1, 1, 2),
    );
    const jobRoot = mockOpfsRoot() as unknown as MockDirHandle;
    const outDir = await ensureDir(jobRoot as never, 'full_chunks');
    await merger.saveResults(outDir, root);

    const chunksDir = await (outDir as unknown as MockDirHandle).getDirectoryHandle('chunks');
    const md = await readText(chunksDir, 'chunk_0001.md');
    expect(md).toContain("title: '*7.6 注意: 边界'");
    expect(md).toContain("parent_path: 'Part: One > *2'");
  });

  it('saveOriginalChunks writes chunk_NNNN.md with iteration 1', async () => {
    const llm = mockLlm(() => '""');
    const merger = new TreeMerger(llm);
    const jobRoot = mockOpfsRoot() as unknown as MockDirHandle;
    const outDir = await ensureDir(jobRoot as never, 'full_chunks_original');
    await merger.saveOriginalChunks(outDir, [
      { content: '# A\ncontent', start_line: 1, end_line: 2 },
      { content: 'plain', start_line: 3, end_line: 3 },
    ]);

    const chunksDir = await (outDir as unknown as MockDirHandle).getDirectoryHandle('chunks');
    const a = await readText(chunksDir, 'chunk_0001.md');
    expect(a).toBe(`---
id: chunk_0001
title: Original Chunk 1
parent_path: Root
start_line: 1
end_line: 2
iteration: 1
tokens: ~3
---

# A
content`);
    const index = JSON.parse(await readText(outDir, 'chunks_index.json'));
    expect(index.map((e: { title: string }) => e.title)).toEqual([
      'Original Chunk 1',
      'Original Chunk 2',
    ]);
  });

  it('only leaf nodes become flat chunk files', async () => {
    // Parent with children -> parent excluded from flat chunks
    const llm = mockLlm(() =>
      JSON.stringify({
        anchors: [{ anchor: '# B\n\n' + 'b'.repeat(25), description: '', suggested_title: 'B' }],
        is_atomic: false,
      }),
    );
    const content = '# A\n\n' + 'a'.repeat(3000) + '# B\n\n' + 'b'.repeat(3000);
    const merger = new TreeMerger(llm, { chunkMinThreshold: 1, chunkMaxTokens: 1500 });
    const root = await merger.buildAndMerge([{ content, start_line: 1, end_line: 100 }]);

    const jobRoot = mockOpfsRoot() as unknown as MockDirHandle;
    const outDir = await ensureDir(jobRoot as never, 'full_chunks');
    await merger.saveResults(outDir, root);

    const index = JSON.parse(await readText(outDir, 'chunks_index.json'));
    // chunk_0001 is the parent (has children) -> only leaves chunk_0002/0003
    expect(index.map((e: { id: string }) => e.id)).toEqual(['chunk_0002', 'chunk_0003']);
    expect(index.map((e: { parent_path: string[] }) => e.parent_path)).toEqual([
      ['A'],
      ['A'],
    ]);
  });
});

describe('ChunkNode serialization', () => {
  it('round-trips through to_dict/from_dict', () => {
    const parent = new ChunkNode('chunk_0001', 'Chapter', [], 'content', 10, 20, 1, false);
    parent.children.push(new ChunkNode('chunk_0002', 'Sub', ['Chapter'], 'sub', 10, 20, 2, true));
    const dict = parent.toDict();
    expect(dict).toEqual({
      id: 'chunk_0001',
      title: 'Chapter',
      parent_path: [],
      children: [
        {
          id: 'chunk_0002',
          title: 'Sub',
          parent_path: ['Chapter'],
          children: [],
          content: 'sub',
          line_range: [10, 20],
          iteration: 2,
          is_atomic: true,
        },
      ],
      content: 'content',
      line_range: [10, 20],
      iteration: 1,
      is_atomic: false,
    });
    const restored = ChunkNode.fromDict(dict);
    expect(restored.children[0].title).toBe('Sub');
    expect(restored.children[0].isAtomic).toBe(true);
    expect(restored.toDict()).toEqual(dict);
  });
});

describe('deriveTitle from section headers', () => {
  const merger = new TreeMerger(mockLlm(() => ''));

  it('names all top-level sections of a multi-section chunk', () => {
    const content =
      '## 7.6 实例:Intel Core i7+Linux 存储系统\n正文\n' +
      '## 7.6.1 层次化结构\n正文\n' +
      '## 7.7 堆区动态分配\n正文\n' +
      '## 7.7.3 隐式动态分配\n正文';
    expect(merger.deriveTitle(content, '第 7 章 虚拟存储器')).toBe(
      '7.6 实例:Intel Core i7+Linux 存储系统 & 7.7 堆区动态分配',
    );
  });

  it('does not fuse numbered sub-items into the title', () => {
    const content =
      '## 7.7.4 与存储访问相关的常见错误\n正文\n' +
      '## 1. 间接引用坏指针\n正文\n' +
      '## 10. 忘记释放已分配块而造成内存泄漏\n正文';
    expect(merger.deriveTitle(content, '7.7 堆区动态分配')).toBe('7.7.4 与存储访问相关的常见错误');
  });

  it('skips a leading header duplicating the parent title', () => {
    const content = '## 第 7 章 虚拟存储器\n正文\n## 7.1 虚拟存储器概述\n正文';
    expect(merger.deriveTitle(content, '第 7 章 虚拟存储器')).toBe('7.1 虚拟存储器概述');
  });

  it('joins named sections into the span', () => {
    const content = '## 7.8 本章小结\n正文\n## 习题\n正文\n## 1. 给出以下概念的解释说明。\n正文';
    expect(merger.deriveTitle(content, '第 7 章 虚拟存储器')).toBe('7.8 本章小结 & 习题');
  });

  it('returns null when there are no headers', () => {
    expect(merger.deriveTitle('plain paragraph with no headers', 'X')).toBeNull();
  });

  it('returns null when only sub-items are present', () => {
    const content = '## 1. 间接引用坏指针\n正文\n## 2. 对堆中未初始化变量进行读操作\n正文';
    expect(merger.deriveTitle(content, 'X')).toBeNull();
  });

  it('unescapes a leading asterisk', () => {
    const content = '## \\*7.6 实例:Intel Core i7\n正文';
    expect(merger.deriveTitle(content, 'X')).toBe('*7.6 实例:Intel Core i7');
  });

  it('excludes sidebar callouts from the title', () => {
    const content = '## 7.1 虚拟存储器概述\n正文\n## 小贴士\n正文';
    expect(merger.deriveTitle(content, '第 7 章 虚拟存储器')).toBe('7.1 虚拟存储器概述');
  });

  it('excludes callouts with a trailing colon', () => {
    const content = '## 7.1 概述\n正文\n## 注意：边界情况\n正文';
    expect(merger.deriveTitle(content, 'X')).toBe('7.1 概述');
  });

  it('keeps real named sections (not callouts)', () => {
    const content = '## 本章小结\n正文\n## 习题\n正文\n## 参考文献\n正文';
    expect(merger.deriveTitle(content, 'X')).toBe('本章小结 & 习题 & 参考文献');
  });

  it('ignores hash lines inside fenced code blocks', () => {
    const content = '```awk\n# define N 1000\n```\n## 7.6.1 层次化结构\n正文';
    expect(merger.deriveTitle(content, '第 7 章 虚拟存储器')).toBe('7.6.1 层次化结构');
  });

  it('returns null when only fenced code lines start with #', () => {
    const content = '```awk\n# define N 1000\n```\n正文';
    expect(merger.deriveTitle(content, 'X')).toBeNull();
  });

  it('ignores tilde-fenced blocks', () => {
    const content = '~~~python\n## 7.9 fake heading\n~~~\n## 7.1 概述\n正文';
    expect(merger.deriveTitle(content, 'X')).toBe('7.1 概述');
  });

  it('deduplicates repeated headers', () => {
    const content = '## 7.7 堆区动态分配\n正文\n## 7.7 堆区动态分配\n正文';
    expect(merger.deriveTitle(content, 'X')).toBe('7.7 堆区动态分配');
  });

  it('does not treat a bare hash line as a header', () => {
    const content = '#\n正文\n## 7.8 本章小结\n正文';
    expect(merger.deriveTitle(content, 'X')).toBe('7.8 本章小结');
  });

  it('handles CRLF headers', () => {
    const content = '## 7.6 A\r\n正文\r\n## 7.7 B\r\n正文';
    expect(merger.deriveTitle(content, 'X')).toBe('7.6 A & 7.7 B');
  });

  it('filters subitems without space and with fullwidth paren', () => {
    const content =
      '## 7.7.4 与存储访问相关的常见错误\n正文\n' +
      '## 1.间接引用坏指针\n正文\n' +
      '## 2）调用系统调用处理函数\n正文';
    expect(merger.deriveTitle(content, '7.7 堆区动态分配')).toBe('7.7.4 与存储访问相关的常见错误');
  });

  it('treats Chinese-numeral and English chapter headings as depth one', () => {
    expect(merger.deriveTitle('## 第七章 图论\n正文\n## 7.1 基本概念\n正文', 'X')).toBe(
      '第七章 图论 & 7.1 基本概念',
    );
    expect(merger.deriveTitle('## CHAPTER 2 Cryptography\n正文\n## 2.1 数论\n正文', 'X')).toBe(
      'CHAPTER 2 Cryptography & 2.1 数论',
    );
  });

  it('combines a bare chapter header with the following chapter name', () => {
    const content = '## 第1章\n正文\n## 二进制编码\n正文\n## 1.1 计算机系统概述\n正文';
    expect(merger.deriveTitle(content, 'X')).toBe('第1章 二进制编码 & 1.1 计算机系统概述');
  });

  it('keeps a leading deeper section alongside shallower sections', () => {
    const content =
      '## 7.5.2 线性地址到物理地址的转换\n正文\n' +
      '## \\*7.6 实例\n正文\n' +
      '## 7.6.1 层次化结构\n正文\n' +
      '## \\*7.7 堆区动态分配\n正文';
    expect(merger.deriveTitle(content, '第 7 章 虚拟存储器')).toBe(
      '7.5.2 线性地址到物理地址的转换 & *7.6 实例 & *7.7 堆区动态分配',
    );
  });

  it('filters noisy non-section headers', () => {
    const content =
      '## 6.3 欧拉图\n正文\n' +
      '## Exercise 6.3-1\n正文\n' +
      '## Theorem 6.10\n正文\n' +
      '## Principle 1.1 (Sum Principle)\n正文\n' +
      '## 例 2.30 计算\n正文\n' +
      '## 80483d2: 89 85 a0 fe ff ff mov\n正文\n' +
      '## - 保留多少附加位才能保证运算的精度？\n正文\n' +
      '## 执行时间的归一化值 = X / Y\n正文';
    expect(merger.deriveTitle(content, 'X')).toBe('6.3 欧拉图');
  });

  it('returns null when only noisy headers are present', () => {
    const content = '## Exercise 1.1-1\n正文\n## 例 2.30 计算\n正文';
    expect(merger.deriveTitle(content, 'X')).toBeNull();
  });

  it('caps the title by section count and length', () => {
    const content = '## 1.1 甲\n## 1.2 乙\n## 1.3 丙\n## 1.4 丁\n## 1.5 戊\n正文';
    expect(merger.deriveTitle(content, 'X')).toBe('1.1 甲 & 1.2 乙 & 1.3 丙 & 1.4 丁 …');
    const longContent = '## 1.1 ' + 'a'.repeat(60) + '\n正文\n## 1.2 ' + 'b'.repeat(60) + '\n正文';
    expect(merger.deriveTitle(longContent, 'X')).toBe('1.1 ' + 'a'.repeat(60) + ' …');
  });

  it('parses fullwidth digits like Python unicode \\d', () => {
    expect(merger.deriveTitle('## １. 题目\n正文', 'X')).toBeNull();
    expect(merger.deriveTitle('## 第７章 导论\n正文\n## 7.1 小节\n正文', 'X')).toBe(
      '第７章 导论 & 7.1 小节',
    );
    expect(merger.deriveTitle('## ７.８ 二级\n正文\n## ７.８.９ 三级\n正文', 'X')).toBe('７.８ 二级');
  });
});

describe('title and line-range metadata', () => {
  it('content section title overrides a wrong LLM suggestion', async () => {
    const llm = mockLlm(() =>
      JSON.stringify({
        anchors: [
          { anchor: '## 7.5.2 线性地址到物理地址的转换', description: '', suggested_title: 'Core i7 Address Translation' },
        ],
        is_atomic: false,
      }),
    );
    const merger = new TreeMerger(llm, { chunkMaxTokens: 500, chunkMinThreshold: 1 });
    const content =
      '## 7.4 存储保护机制\n' + 'x'.repeat(1500) + '\n' +
      '## 7.5.2 线性地址到物理地址的转换\n' + 'y'.repeat(1500) + '\n' +
      '## 1. 控制寄存器\n' + 'z'.repeat(1500);
    const node = new ChunkNode('chunk_0001', '第 7 章 虚拟存储器', [], content, 100, 105, 1);
    await merger.recursivePeel(node);
    expect(node.children.length).toBe(2);
    expect(node.children[1].title).toBe('7.5.2 线性地址到物理地址的转换');
  });

  it('children get distinct nested line ranges', async () => {
    const llm = mockLlm(() =>
      JSON.stringify({
        anchors: [{ anchor: '## 7.7 Section B', description: '', suggested_title: 'Title B' }],
        is_atomic: false,
      }),
    );
    const merger = new TreeMerger(llm, { chunkMaxTokens: 500, chunkMinThreshold: 1 });
    const content = '## 7.6 Section A\n' + 'a'.repeat(1500) + '\n## 7.7 Section B\n' + 'b'.repeat(1500);
    const node = new ChunkNode('chunk_0001', 'Big Chapter', [], content, 100, 103, 1);
    await merger.recursivePeel(node);
    expect(node.children.length).toBe(2);
    expect([node.children[0].startLine, node.children[0].endLine]).toEqual([100, 101]);
    expect([node.children[1].startLine, node.children[1].endLine]).toEqual([102, 103]);
  });

  it('merged child line range spans both segments', async () => {
    const llm = mockLlm(() =>
      JSON.stringify({
        anchors: [
          { anchor: '## 7.7 B', description: '', suggested_title: 'B' },
          { anchor: '## 7.8 C', description: '', suggested_title: 'C' },
        ],
        is_atomic: false,
      }),
    );
    const merger = new TreeMerger(llm, { chunkMaxTokens: 500, chunkMinThreshold: 1000 });
    const content =
      '## 7.6 A\n' + 'a'.repeat(1500) + '\n' +
      '## 7.7 B\n' + 'b'.repeat(1500) + '\n' +
      '## 7.8 C\n' + 'c'.repeat(50);
    const node = new ChunkNode('chunk_0001', 'Big Chapter', [], content, 100, 105, 1);
    await merger.recursivePeel(node);
    expect(node.children.length).toBe(2);
    expect([node.children[0].startLine, node.children[0].endLine]).toEqual([100, 101]);
    expect([node.children[1].startLine, node.children[1].endLine]).toEqual([102, 105]);
  });

  it('tiny lead-in merged into a multi-section chunk keeps its title', async () => {
    const llm = mockLlm(() =>
      JSON.stringify({
        anchors: [{ anchor: '## 7.7 B', description: '', suggested_title: 'B' }],
        is_atomic: false,
      }),
    );
    const merger = new TreeMerger(llm, { chunkMaxTokens: 500, chunkMinThreshold: 1000 });
    const content =
      '## 7.6 A\n短\n' +
      '## 7.7 B\n' + 'b'.repeat(2200) + '\n' +
      '## 7.8 C\n' + 'c'.repeat(200);
    const node = new ChunkNode('chunk_0001', 'Big Chapter', [], content, 100, 105, 1);
    await merger.recursivePeel(node);
    expect(node.children.length).toBe(1);
    expect([node.children[0].startLine, node.children[0].endLine]).toEqual([100, 105]);
    expect(node.children[0].title).toBe('7.6 A & 7.7 B & 7.8 C');
  });

  it('tiny tail merged into a multi-section chunk keeps its title', async () => {
    const llm = mockLlm(() =>
      JSON.stringify({
        anchors: [
          { anchor: '## 7.7 B', description: '', suggested_title: 'B' },
          { anchor: '## 7.9 D', description: '', suggested_title: 'D' },
        ],
        is_atomic: false,
      }),
    );
    const merger = new TreeMerger(llm, { chunkMaxTokens: 500, chunkMinThreshold: 1000 });
    const content =
      '## 7.6 A\n' + 'a'.repeat(1500) + '\n' +
      '## 7.7 B\n' + 'b'.repeat(2200) + '\n' +
      '## 7.8 C\n' + 'c'.repeat(200) + '\n' +
      '## 7.9 D\n短';
    const node = new ChunkNode('chunk_0001', 'Big Chapter', [], content, 100, 107, 1);
    await merger.recursivePeel(node);
    expect(node.children.length).toBe(2);
    expect(node.children[1].title).toBe('7.7 B & 7.8 C & 7.9 D');
  });

  it('maps leading blank lines out of the child start line', async () => {
    const llm = mockLlm(() =>
      JSON.stringify({
        anchors: [{ anchor: '## 7.7 B', description: '', suggested_title: 'B' }],
        is_atomic: false,
      }),
    );
    const merger = new TreeMerger(llm, { chunkMaxTokens: 500, chunkMinThreshold: 1 });
    const content = '\n\n## 7.6 A\n' + 'a'.repeat(1500) + '\n## 7.7 B\n' + 'b'.repeat(1500);
    const node = new ChunkNode('chunk_0001', 'Big Chapter', [], content, 10, 15, 1);
    await merger.recursivePeel(node);
    expect(node.children.length).toBe(2);
    expect([node.children[0].startLine, node.children[0].endLine]).toEqual([12, 13]);
    expect([node.children[1].startLine, node.children[1].endLine]).toEqual([14, 15]);
  });

  it('merged child content preserves the original source slice', async () => {
    const llm = mockLlm(() =>
      JSON.stringify({
        anchors: [
          { anchor: '## 7.7 B', description: '', suggested_title: 'B' },
          { anchor: '## 7.8 C', description: '', suggested_title: 'C' },
        ],
        is_atomic: false,
      }),
    );
    const merger = new TreeMerger(llm, { chunkMaxTokens: 500, chunkMinThreshold: 1000 });
    const content =
      '## 7.6 A\n' + 'a'.repeat(1500) + '\n' +
      '## 7.7 B\n' + 'b'.repeat(1500) + '\n' +
      '## 7.8 C\n' + 'c'.repeat(50);
    const node = new ChunkNode('chunk_0001', 'Big Chapter', [], content, 100, 105, 1);
    await merger.recursivePeel(node);
    expect(node.children[1].content).toBe('## 7.7 B\n' + 'b'.repeat(1500) + '\n## 7.8 C\n' + 'c'.repeat(50));
  });

  it('recursive split after merge keeps line mapping', async () => {
    let call = 0;
    const responses = [
      JSON.stringify({
        anchors: [{ anchor: '## 7.7 B', description: '', suggested_title: 'B' }],
        is_atomic: false,
      }),
      JSON.stringify({
        anchors: [{ anchor: '## 7.8 C', description: '', suggested_title: 'C' }],
        is_atomic: false,
      }),
      JSON.stringify({ anchors: [], is_atomic: false }),
    ];
    const llm = mockLlm(() => responses[Math.min(call++, responses.length - 1)]);
    const merger = new TreeMerger(llm, { chunkMaxTokens: 500, chunkMinThreshold: 1000 });
    const content =
      '## 7.6 A\n短\n' +
      '## 7.7 B\n' + 'b'.repeat(2200) + '\n' +
      '## 7.8 C\n' + 'c'.repeat(1500);
    const node = new ChunkNode('chunk_0001', 'Big Chapter', [], content, 100, 105, 1);
    await merger.recursivePeel(node);
    expect(node.children.length).toBe(1);
    const merged = node.children[0];
    expect(merged.children.length).toBe(2);
    expect([merged.children[0].startLine, merged.children[0].endLine]).toEqual([100, 103]);
    expect([merged.children[1].startLine, merged.children[1].endLine]).toEqual([104, 105]);
  });

  it('never emits an inverted range for an empty parent range', async () => {
    const llm = mockLlm(() =>
      JSON.stringify({
        anchors: [{ anchor: '## 7.7 B', description: '', suggested_title: 'B' }],
        is_atomic: false,
      }),
    );
    const merger = new TreeMerger(llm, { chunkMaxTokens: 500, chunkMinThreshold: 1 });
    const content = '## 7.6 A\n' + 'a'.repeat(1500) + '\n## 7.7 B\n' + 'b'.repeat(1500);
    const node = new ChunkNode('chunk_0001', 'Chapter', [], content, 0, 0, 1);
    await merger.recursivePeel(node);
    expect([node.children[1].startLine, node.children[1].endLine]).toEqual([2, 2]);
  });
});

describe('deriveTitle parity fixture', () => {
  interface TitleCase {
    name: string;
    content: string;
    parent: string;
    expected: string | null;
  }
  const cases = (
    JSON.parse(
      readFileSync(
        fileURLToPath(new URL('./fixtures/tree_title_parity.json', import.meta.url)),
        'utf-8',
      ),
    ) as { cases: TitleCase[] }
  ).cases;
  const merger = new TreeMerger(mockLlm(() => ''));

  it('fixture is populated', () => {
    expect(cases.length).toBeGreaterThanOrEqual(15);
    expect(cases.some((c) => c.expected === null)).toBe(true);
  });

  for (const c of cases) {
    it(c.name, () => {
      expect(merger.deriveTitle(c.content, c.parent)).toBe(c.expected);
    });
  }
});

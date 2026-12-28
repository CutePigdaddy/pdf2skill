import { afterEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { PDFDocument } from 'pdf-lib';
import { BATCH_UPLOAD_LIMIT, RemoteMinerUClient } from '../src/mineru/mineruClient';
import { defaultConfig } from '../src/config';
import { Pdf2SkillError } from '../src/errors';
import { dirExists, ensureDir, fileExists, getDir, readBytes, readText } from '../src/storage/opfs';
import { mockOpfsRoot } from './helpers/mockOpfs';

async function makePdf(pageCount: number): Promise<Uint8Array<ArrayBuffer>> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) doc.addPage([300, 400]);
  return new Uint8Array(await doc.save());
}

async function makeZip(
  label: string,
  imageBytes?: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const zip = new JSZip();
  zip.file('book/auto/book.md', `${label} ![fig](images/fig1.png)`);
  if (imageBytes) zip.file('book/auto/images/fig1.png', imageBytes);
  return new Uint8Array(await zip.generateAsync({ type: 'arraybuffer' }));
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

interface CapturedBatch {
  batchId: string;
  files: Array<{ name: string; data_id?: string }>;
}

/** Mock the proxy backend's four MinerU routes with full multi-file batch support. */
function stubFetch(
  opts: {
    download?: (zipUrl: string) => Promise<Response>;
    reverseResults?: boolean;
    failDataId?: { dataId: string; errCode: string; errMsg: string };
    imageBytesByName?: Record<string, Uint8Array>;
  } = {},
): {
  batches: CapturedBatch[];
  uploadedNames: string[];
  polledBatchIds: string[];
} {
  const batches: CapturedBatch[] = [];
  const uploadedNames: string[] = [];
  const polledBatchIds: string[] = [];
  const batchFiles = new Map<string, Array<{ name: string; data_id?: string; zipId: string }>>();
  const zipInfo = new Map<string, { name: string; dataId: string; idx: number }>();
  let batchSeq = 0;
  let fileSeq = 0;

  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/api/mineru/file-urls/batch')) {
      batchSeq += 1;
      const batchId = `batch-${batchSeq}`;
    const body = JSON.parse(String(init?.body)) as {
      files: Array<{ name: string; data_id?: string; enable_formula?: boolean; enable_table?: boolean; language?: string }>;
      enable_formula?: boolean;
      enable_table?: boolean;
      language?: string;
    };
    expect(typeof body.enable_formula).toBe('boolean');
    expect(typeof body.enable_table).toBe('boolean');
    expect(typeof body.language).toBe('string');
    for (const f of body.files) {
      expect(f.enable_formula).toBeUndefined();
      expect(f.enable_table).toBeUndefined();
      expect(f.language).toBeUndefined();
    }
      batches.push({ batchId, files: body.files });
      const tracked = body.files.map((f) => {
        fileSeq += 1;
        const zipId = `file-${fileSeq}`;
        uploadedNames.push(f.name);
        zipInfo.set(zipId, { name: f.name, dataId: f.data_id ?? '', idx: fileSeq });
        return { ...f, zipId };
      });
      batchFiles.set(batchId, tracked);
      return jsonResponse({
        code: 0,
        data: {
          batch_id: batchId,
          file_urls: tracked.map((f) => `https://upload.example/${f.zipId}`),
        },
      });
    }
    if (url.includes('/api/mineru/upload')) return jsonResponse({ ok: true });
    if (url.includes('/api/mineru/extract-results/batch/')) {
      const batchId = decodeURIComponent(url.split('/batch/')[1]);
      polledBatchIds.push(batchId);
      const tracked = batchFiles.get(batchId) ?? [];
      const results = tracked.map((f) => {
        if (opts.failDataId && f.data_id === opts.failDataId.dataId) {
          return {
            data_id: f.data_id,
            file_name: f.name,
            state: 'failed',
            err_code: opts.failDataId.errCode,
            err_msg: opts.failDataId.errMsg,
          };
        }
        return {
          data_id: f.data_id,
          file_name: f.name,
          state: 'done',
          full_zip_url: `https://download.example/${f.zipId}.zip`,
        };
      });
      if (opts.reverseResults) results.reverse();
      return jsonResponse({ code: 0, data: { extract_result: results } });
    }
    if (url.includes('/api/mineru/download')) {
      const target = new URL(url, 'http://x').searchParams.get('url') ?? '';
      if (opts.download) return opts.download(target);
      const zipId = target.match(/(file-\d+)\.zip/)?.[1] ?? '';
      const info = zipInfo.get(zipId);
      const label = info ? `Content of ${info.name}` : 'Content of unknown';
      const imgBytes = info ? opts.imageBytesByName?.[info.name] : undefined;
      return new Response(await makeZip(label, imgBytes), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  return { batches, uploadedNames, polledBatchIds };
}

interface ProgressEvent {
  phase: string;
  pct: number;
  extracted: number;
  total: number;
}

function makeProgressClient(config: ReturnType<typeof defaultConfig>): {
  client: RemoteMinerUClient;
  events: ProgressEvent[];
} {
  const events: ProgressEvent[] = [];
  const client = new RemoteMinerUClient(config, { onProgress: (p) => events.push({ ...p }) });
  (client as unknown as { sleep(ms: number): Promise<void> }).sleep = async () => {};
  return { client, events };
}

/** Stub one MinerU batch whose extract-result polls follow a fixed sequence. */
function stubPollSequence(polls: Array<(dataIds: string[]) => unknown[]>): void {
  let dataIds: string[] = [];
  let pollCount = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/api/mineru/file-urls/batch')) {
      const body = JSON.parse(String(init?.body)) as { files: Array<{ data_id: string }> };
      dataIds = body.files.map((f) => f.data_id);
      return jsonResponse({
        code: 0,
        data: { batch_id: 'batch-1', file_urls: dataIds.map(() => 'https://upload.example/x') },
      });
    }
    if (url.includes('/api/mineru/upload')) return jsonResponse({ ok: true });
    if (url.includes('/api/mineru/extract-results/batch/')) {
      const poll = polls[Math.min(pollCount, polls.length - 1)];
      pollCount += 1;
      return jsonResponse({ code: 0, data: { extract_result: poll(dataIds) } });
    }
    if (url.includes('/api/mineru/download')) {
      return new Response(await makeZip('part'), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('RemoteMinerUClient.process', () => {
  it('splits an over-limit PDF into one shared batch request and one shared poll', async () => {
    const config = defaultConfig();
    config.pdf.page_limit = 2;
    const client = new RemoteMinerUClient(config);
    const root = mockOpfsRoot();
    const { batches, uploadedNames, polledBatchIds } = stubFetch({
      imageBytesByName: { 'book_part01.pdf': new Uint8Array([1, 2, 3]) },
    });

    const md = await client.process(await makePdf(3), 'book.pdf', root);

    expect(md).toBe(
      'Content of book_part01.pdf ![fig](images/fig1.png)\n\n---\n\n# Part 2\n\nContent of book_part02.pdf ![fig](images/fig1.png)',
    );
    expect(batches).toHaveLength(1);
    expect(batches[0].files.map((f) => f.name)).toEqual(['book_part01.pdf', 'book_part02.pdf']);
    const dataIds = batches[0].files.map((f) => f.data_id);
    expect(new Set(dataIds).size).toBe(2);
    expect(dataIds.every((id) => typeof id === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(id))).toBe(true);
    expect(polledBatchIds).toEqual(['batch-1']);
    expect(uploadedNames).toEqual(['book_part01.pdf', 'book_part02.pdf']);

    // Python: splits are written to output_dir/splits/ when over the limit
    expect(await dirExists(root, 'splits')).toBe(true);
    const splitsDir = await getDir(root, 'splits');
    expect(splitsDir).toBeTruthy();
    const part1 = await PDFDocument.load(await readBytes(splitsDir!, 'book_part01.pdf'));
    const part2 = await PDFDocument.load(await readBytes(splitsDir!, 'book_part02.pdf'));
    expect(part1.getPageCount()).toBe(2);
    expect(part2.getPageCount()).toBe(1);

    // Images from part 1's zip land in jobRoot/images
    const imgDir = await getDir(root, 'images');
    expect(imgDir && (await fileExists(imgDir, 'fig1.png'))).toBe(true);
  });

  it('keeps an under-limit PDF whole and writes no splits/', async () => {
    const config = defaultConfig();
    config.pdf.page_limit = 5;
    const client = new RemoteMinerUClient(config);
    const root = mockOpfsRoot();
    const { batches, uploadedNames, polledBatchIds } = stubFetch();

    const md = await client.process(await makePdf(3), 'book.pdf', root);

    expect(md).toBe('Content of book.pdf ![fig](images/fig1.png)');
    expect(batches).toHaveLength(1);
    expect(polledBatchIds).toEqual(['batch-1']);
    expect(uploadedNames).toEqual(['book.pdf']);
    expect(await dirExists(root, 'splits')).toBe(false);
  });

  it('surfaces a proxy error that arrives as HTTP 200 + JSON envelope', async () => {
    const client = new RemoteMinerUClient(defaultConfig());
    const root = mockOpfsRoot();
    stubFetch({
      download: async () =>
        jsonResponse({
          detail: {
            ok: false,
            error: {
              code: 'MINERU_DOWNLOAD',
              message: '下载 MinerU 结果失败: boom',
              advice: '请检查网络连接后重试',
            },
          },
        }),
    });

    const err = await client.process(await makePdf(1), 'book.pdf', root).catch((e) => e);

    expect(err).toBeInstanceOf(Pdf2SkillError);
    expect((err as Pdf2SkillError).code).toBe('MINERU_DOWNLOAD');
    expect((err as Pdf2SkillError).message).toBe('下载 MinerU 结果失败: boom');
    expect((err as Pdf2SkillError).advice).toBe('请检查网络连接后重试');
  });

  it('keeps page totals sticky and monotonic while split parts report and finish', async () => {
    const config = defaultConfig();
    config.pdf.page_limit = 2;
    const { client, events } = makeProgressClient(config);
    const root = mockOpfsRoot();

    let dataIds: string[] = [];
    let pollCount = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/api/mineru/file-urls/batch')) {
        const body = JSON.parse(String(init?.body)) as { files: Array<{ data_id: string }> };
        dataIds = body.files.map((f) => f.data_id);
        return jsonResponse({
          code: 0,
          data: { batch_id: 'batch-1', file_urls: dataIds.map(() => 'https://upload.example/x') },
        });
      }
      if (url.includes('/api/mineru/upload')) return jsonResponse({ ok: true });
      if (url.includes('/api/mineru/extract-results/batch/')) {
        pollCount += 1;
        const [p1, p2] = dataIds;
        const byPoll: Record<number, unknown[]> = {
          1: [{ data_id: p1, state: 'running', extract_progress: { extracted_pages: 1, total_pages: 2 } }],
          2: [
            { data_id: p1, state: 'running', extract_progress: { extracted_pages: 2, total_pages: 2 } },
            { data_id: p2, state: 'running', extract_progress: { extracted_pages: 0, total_pages: 1 } },
          ],
          3: [
            { data_id: p1, state: 'done', full_zip_url: 'https://download.example/1.zip' },
            { data_id: p2, state: 'running', extract_progress: { extracted_pages: 1, total_pages: 1 } },
          ],
          4: [
            { data_id: p1, state: 'done', full_zip_url: 'https://download.example/1.zip' },
            { data_id: p2, state: 'done', full_zip_url: 'https://download.example/2.zip' },
          ],
        };
        return jsonResponse({ code: 0, data: { extract_result: byPoll[pollCount] ?? byPoll[4] } });
      }
      if (url.includes('/api/mineru/download')) {
        return new Response(await makeZip('part'), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    await client.process(await makePdf(3), 'book.pdf', root);

    const reports = events.filter((e) => e.total > 0);
    expect(reports.length).toBeGreaterThanOrEqual(5);
    // Totals are seeded from the split parts' page counts before MinerU reports anything.
    expect(reports.map((e) => e.total)).toEqual([3, 3, 3, 3, 3]);
    expect(reports.map((e) => e.extracted)).toEqual([0, 1, 2, 3, 3]);
    expect(reports[2].phase).toBe('解析中（0/2 已完成）');
    expect(reports[3].phase).toBe('解析中（1/2 已完成）');
    expect(reports[4]).toMatchObject({ phase: '解析完成（2/2）', pct: 100 });
  });

  it('keeps pct and page counters monotonic when a reporting part disappears or regresses', async () => {
    const config = defaultConfig();
    config.pdf.page_limit = 2;
    const { client, events } = makeProgressClient(config);
    const root = mockOpfsRoot();
    const zip = 'https://download.example/part.zip';

    stubPollSequence([
      ([p1]) => [
        { data_id: p1, state: 'running', extract_progress: { extracted_pages: 2, total_pages: 2 } },
      ],
      ([, p2]) => [
        { data_id: p2, state: 'running', extract_progress: { extracted_pages: 0, total_pages: 1 } },
      ],
      ([p1, p2]) => [
        { data_id: p1, state: 'running', extract_progress: { extracted_pages: 1, total_pages: 2 } },
        { data_id: p2, state: 'running', extract_progress: { extracted_pages: 0, total_pages: 1 } },
      ],
      ([p1, p2]) => [
        { data_id: p1, state: 'done', full_zip_url: zip },
        { data_id: p2, state: 'running', extract_progress: { extracted_pages: 1, total_pages: 1 } },
      ],
      ([p1, p2]) => [
        { data_id: p1, state: 'done', full_zip_url: zip },
        { data_id: p2, state: 'done', full_zip_url: zip },
      ],
    ]);

    await client.process(await makePdf(3), 'book.pdf', root);

    const pcts = events.map((e) => e.pct);
    expect(pcts).toEqual([...pcts].sort((a, b) => a - b));
    for (let i = 1; i < events.length; i++) {
      expect(events[i].extracted).toBeGreaterThanOrEqual(events[i - 1].extracted);
      expect(events[i].total).toBeGreaterThanOrEqual(events[i - 1].total);
    }
    expect(events.at(-1)).toEqual({ phase: '解析完成（2/2）', pct: 100, extracted: 3, total: 3 });
  });

  it('counts a part already done on the first poll toward totals and extracted pages', async () => {
    const config = defaultConfig();
    config.pdf.page_limit = 2;
    const { client, events } = makeProgressClient(config);
    const root = mockOpfsRoot();
    const zip = 'https://download.example/part.zip';

    stubPollSequence([
      ([p1, p2]) => [
        { data_id: p1, state: 'done', full_zip_url: zip },
        { data_id: p2, state: 'running', extract_progress: { extracted_pages: 0, total_pages: 1 } },
      ],
      ([p1, p2]) => [
        { data_id: p1, state: 'done', full_zip_url: zip },
        { data_id: p2, state: 'done', full_zip_url: zip },
      ],
    ]);

    await client.process(await makePdf(3), 'book.pdf', root);

    expect(events.every((e) => e.total === 3)).toBe(true);
    expect(events.at(-1)).toEqual({ phase: '解析完成（2/2）', pct: 100, extracted: 3, total: 3 });
  });

  it('reports a single-part PDF done on the first poll as 解析完成（1/1） with real page counts', async () => {
    const config = defaultConfig();
    config.pdf.page_limit = 200;
    const { client, events } = makeProgressClient(config);
    const root = mockOpfsRoot();
    stubFetch();

    await client.process(await makePdf(4), 'book.pdf', root);

    expect(events.at(-1)).toEqual({ phase: '解析完成（1/1）', pct: 100, extracted: 4, total: 4 });
    expect(events.every((e) => e.pct >= 0 && e.pct <= 100 && e.phase !== 'done')).toBe(true);
  });
});

describe('RemoteMinerUClient.processBatchSources', () => {
  it('batches multiple sources (including splits) into one call, matches out-of-order results by data_id, handles image collisions, and invokes onSourceCompleted', async () => {
    const config = defaultConfig();
    config.pdf.page_limit = 2;
    const client = new RemoteMinerUClient(config);
    const root = mockOpfsRoot();
    const sourcesRoot = await ensureDir(root, 'sources');
    const sharedImagesDir = await ensureDir(root, 'images');
    const dirA = await ensureDir(sourcesRoot, '01_alpha');
    const dirB = await ensureDir(sourcesRoot, '02_beta');

    const { batches, polledBatchIds } = stubFetch({
      reverseResults: true,
      imageBytesByName: {
        'alpha_part01.pdf': new Uint8Array([1, 1, 1]),
        'beta.pdf': new Uint8Array([2, 2, 2]),
      },
    });

    const completed: Array<{ index: number; markdown: string }> = [];
    const outputs = await client.processBatchSources(
      [
        { index: 1, name: 'beta.pdf', bytes: await makePdf(1), sourceDir: dirB, prefix: '02' },
        { index: 0, name: 'alpha.pdf', bytes: await makePdf(3), sourceDir: dirA, prefix: '01' },
      ],
      sharedImagesDir,
      async (sourceIndex, markdown) => {
        completed.push({ index: sourceIndex, markdown });
      },
    );

    expect(batches).toHaveLength(1);
    expect(batches[0].files.map((f) => f.name)).toEqual([
      'alpha_part01.pdf',
      'alpha_part02.pdf',
      'beta.pdf',
    ]);
    expect(batches[0].files.map((f) => f.data_id)).toEqual(['s01_p01', 's01_p02', 's02_p01']);
    expect(polledBatchIds).toEqual(['batch-1']);

    // Results and callback are ordered by source.index and matched by data_id despite reversed response.
    expect(outputs.map((o) => o.index)).toEqual([0, 1]);
    expect(completed.map((c) => c.index)).toEqual([0, 1]);
    expect(outputs[0].markdown).toBe(
      'Content of alpha_part01.pdf ![fig](images/fig1.png)\n\n---\n\n# Part 2\n\nContent of alpha_part02.pdf ![fig](images/fig1.png)',
    );
    expect(outputs[1].markdown).toBe('Content of beta.pdf ![fig](images/02_fig1.png)');

    expect(await readText(dirA, 'full.md')).toBe(outputs[0].markdown);
    expect(await readText(dirB, 'full.md')).toBe(outputs[1].markdown);
    expect(Array.from(await readBytes(sharedImagesDir, 'fig1.png'))).toEqual([1, 1, 1]);
    expect(Array.from(await readBytes(sharedImagesDir, '02_fig1.png'))).toEqual([2, 2, 2]);
  });

  it('chunks submissions exceeding BATCH_UPLOAD_LIMIT (50) into sequential batches of 50 + 2', async () => {
    const config = defaultConfig();
    config.pdf.page_limit = 5;
    const { client, events } = makeProgressClient(config);
    const root = mockOpfsRoot();
    const sourcesRoot = await ensureDir(root, 'sources');
    const sharedImagesDir = await ensureDir(root, 'images');
    const singlePagePdf = await makePdf(1);

    const sources = [];
    for (let i = 0; i < BATCH_UPLOAD_LIMIT + 2; i++) {
      const prefix = String(i + 1).padStart(2, '0');
      sources.push({
        index: i,
        name: `doc_${prefix}.pdf`,
        bytes: singlePagePdf,
        sourceDir: await ensureDir(sourcesRoot, `${prefix}_doc`),
        prefix,
      });
    }

    const { batches, polledBatchIds } = stubFetch();
    const outputs = await client.processBatchSources(sources, sharedImagesDir);

    expect(batches).toHaveLength(2);
    expect(batches[0].files).toHaveLength(50);
    expect(batches[1].files).toHaveLength(2);
    expect(polledBatchIds).toEqual(['batch-1', 'batch-2']);
    expect(outputs).toHaveLength(52);
    expect(outputs[0].markdown).toContain('Content of doc_01.pdf');
    expect(outputs[51].markdown).toContain('Content of doc_52.pdf');

    const pcts = events.map((e) => e.pct);
    expect(pcts).toEqual([...pcts].sort((a, b) => a - b));
    expect(events).toContainEqual({
      phase: '本批完成（50/52），继续提交下一批',
      pct: 96,
      extracted: 50,
      total: 52,
    });
    expect(events.at(-1)).toEqual({
      phase: '解析完成（52/52）',
      pct: 100,
      extracted: 52,
      total: 52,
    });
  });

  it('fails immediately with mineruError mentioning the failing filename when any batch item fails', async () => {
    const config = defaultConfig();
    config.pdf.page_limit = 5;
    const client = new RemoteMinerUClient(config);
    const root = mockOpfsRoot();
    const sourcesRoot = await ensureDir(root, 'sources');
    const sharedImagesDir = await ensureDir(root, 'images');
    const pdf = await makePdf(1);

    stubFetch({
      failDataId: { dataId: 's02_p01', errCode: '-60003', errMsg: 'corrupt file' },
    });

    const err = await client
      .processBatchSources(
        [
          { index: 0, name: 'ok.pdf', bytes: pdf, sourceDir: await ensureDir(sourcesRoot, '01_ok'), prefix: '01' },
          { index: 1, name: 'broken.pdf', bytes: pdf, sourceDir: await ensureDir(sourcesRoot, '02_broken'), prefix: '02' },
        ],
        sharedImagesDir,
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(Pdf2SkillError);
    expect((err as Pdf2SkillError).code).toBe('MINERU_FILE');
    expect((err as Pdf2SkillError).message).toContain('broken.pdf');
  });
});

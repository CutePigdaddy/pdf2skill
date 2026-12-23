import type { Pdf2SkillConfig } from '../types';
import { Pdf2SkillError } from '../errors';
import { mineruError } from './errors';
import { extractMineruZip, parseJsonErrorBody } from './zipExtract';
import { splitPdfIfNeeded } from '../pdf/splitter';
import { copyImagesWithCollisionHandling, rewriteImageRefs } from './bundleUtils';
import { ensureDir, writeBytes, writeText, copyDirFiles, getDir } from '../storage/opfs';

export const BATCH_UPLOAD_LIMIT = 50;

const UPLOAD_CONCURRENCY = 4;

const PHASE_MAP: Record<string, string> = {
  'waiting-file': '上传中',
  pending: '排队中',
  running: '解析中',
  converting: '格式转换中',
  uploading: '上传中',
};

const STATE_PRIORITY: Record<string, number> = {
  'waiting-file': 1,
  pending: 2,
  converting: 3,
  running: 4,
};

export interface MinerUProgress {
  phase: string;
  pct: number;
  extracted: number;
  total: number;
}

export interface MinerUClientOptions {
  signal?: AbortSignal;
  /** Progress callback (same shape as the old __MINERU_PROGRESS__ marker). */
  onProgress?: (p: MinerUProgress) => void;
}

export interface BatchSourceInput {
  index: number;
  name: string;
  bytes: Uint8Array;
  sourceDir: FileSystemDirectoryHandle;
  prefix: string;
}

interface BatchPartItem {
  dataId: string;
  name: string;
  bytes: Uint8Array;
  targetDir: FileSystemDirectoryHandle;
  sourceIndex: number;
  partIndex: number;
}

interface FileResult {
  data_id?: string;
  file_name?: string;
  state: string;
  full_zip_url?: string;
  err_code?: string | number;
  err_msg?: string;
  extract_progress?: { extracted_pages?: number; total_pages?: number; start_time?: string };
}

/**
 * Port of core/pdf_processor.py::RemoteMinerUProcessor. All MinerU traffic is
 * relayed through the thin proxy backend (which holds MINERU_API_KEY), so the
 * browser never needs CORS access or the key itself.
 */
export class RemoteMinerUClient {
  private readonly config: Pdf2SkillConfig;
  private readonly opts: MinerUClientOptions;

  constructor(config: Pdf2SkillConfig, opts: MinerUClientOptions = {}) {
    this.config = config;
    this.opts = opts;
  }

  private api(path: string): string {
    return `${this.config.backendBaseUrl}${path}`;
  }

  private emitProgress(state: string, extracted = 0, total = 0): void {
    const phase = PHASE_MAP[state] ?? state;
    const pct = total > 0 ? Math.trunc((extracted / total) * 100) : 0;
    this.opts.onProgress?.({ phase, pct, extracted, total });
  }

  private async proxyJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
    let resp: Response;
    try {
      resp = await fetch(url, { ...init, signal: this.opts.signal });
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      throw new Pdf2SkillError(
        'MINERU_CONNECT',
        `无法连接代理后端 (${url})`,
        '请确认代理服务已启动（python frontend/proxy_server.py）',
        'mineru',
        e,
      );
    }
    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      throw new Pdf2SkillError(
        'MINERU_CONNECT',
        `代理后端返回了非 JSON 响应 (HTTP ${resp.status})`,
        '请检查代理服务版本与地址',
        'mineru',
      );
    }
    const envelope = (body as { detail?: unknown })?.detail ?? body;
    const err = envelope as { ok?: boolean; error?: { code: string; message: string; advice?: string } };
    if (err && err.ok === false && err.error) {
      throw new Pdf2SkillError(err.error.code, err.error.message, err.error.advice || '', 'mineru');
    }
    return envelope as Record<string, unknown>;
  }

  /** Request signed upload URLs for a batch of files (POST /file-urls/batch through the proxy). */
  private async requestUploadUrls(
    files: Array<{ name: string; dataId: string }>,
  ): Promise<{ batchId: string; uploadUrls: string[] }> {
    const remote = this.config.mineru.remote;
    const filePayloads = files.map((file) => {
      const item: Record<string, unknown> = {
        name: file.name,
        data_id: file.dataId,
        is_ocr: remote.is_ocr,
      };
      if (remote.page_ranges) item.page_ranges = remote.page_ranges;
      return item;
    });

    const payload: Record<string, unknown> = {
      files: filePayloads,
      model_version: remote.model_version,
      enable_formula: remote.enable_formula,
      enable_table: remote.enable_table,
      language: this.config.mineru.language,
    };
    if (remote.extra_formats?.length) payload.extra_formats = remote.extra_formats;

    const data = await this.proxyJson(this.api('/api/mineru/file-urls/batch'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (data.code !== 0) {
      throw mineruError(data.code as string, String(data.msg ?? ''));
    }
    const result = data.data as { batch_id?: string; file_urls?: string[] };
    const batchId = result?.batch_id;
    const uploadUrls = result?.file_urls;
    if (!batchId || !Array.isArray(uploadUrls) || uploadUrls.length !== files.length) {
      throw new Pdf2SkillError(
        'MINERU_API',
        `MinerU 返回的上传链接数量与请求不一致（期望 ${files.length}，实际 ${Array.isArray(uploadUrls) ? uploadUrls.length : 0}）`,
        '请重试',
        'mineru',
      );
    }
    return { batchId, uploadUrls };
  }

  /** PUT the PDF bytes to the signed URL (streamed through the proxy). */
  private async uploadPdf(uploadUrl: string, bytes: Uint8Array): Promise<void> {
    let resp: Response;
    try {
      resp = await fetch(
        `${this.api('/api/mineru/upload')}?url=${encodeURIComponent(uploadUrl)}`,
        { method: 'PUT', body: new Blob([bytes as BlobPart]), signal: this.opts.signal },
      );
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      throw new Pdf2SkillError('MINERU_UPLOAD', '上传 PDF 到 MinerU 失败', '请检查网络连接后重试', 'mineru', e);
    }
    const body = (await resp.json().catch(() => null)) as
      | { ok?: boolean; error?: { code: string; message: string; advice?: string }; detail?: unknown }
      | null;
    const envelope = (body?.detail ?? body) as
      | { ok?: boolean; error?: { code: string; message: string; advice?: string } }
      | undefined;
    if (envelope && envelope.ok === false && envelope.error) {
      throw new Pdf2SkillError(envelope.error.code, envelope.error.message, envelope.error.advice || '', 'mineru');
    }
    if (!resp.ok && !envelope?.ok) {
      throw new Pdf2SkillError('MINERU_UPLOAD', `上传 PDF 到 MinerU 失败 (HTTP ${resp.status})`, '请重试', 'mineru');
    }
  }

  /** Upload multiple parts to their signed URLs with bounded concurrency. */
  private async uploadParts(
    items: BatchPartItem[],
    uploadUrls: string[],
    concurrency = UPLOAD_CONCURRENCY,
  ): Promise<void> {
    const workerCount = Math.min(concurrency, items.length);
    let next = 0;
    let hasError = false;
    let firstError: unknown;
    const worker = async (): Promise<void> => {
      while (!hasError && next < items.length) {
        if (this.opts.signal?.aborted) {
          if (!hasError) {
            hasError = true;
            firstError = new DOMException('Aborted', 'AbortError');
          }
          return;
        }
        const i = next++;
        try {
          await this.uploadPdf(uploadUrls[i], items[i].bytes);
        } catch (e) {
          if (!hasError) {
            hasError = true;
            firstError = e;
          }
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (hasError) throw firstError;
  }

  /** Poll a shared batch_id until every submitted item finishes (10s interval, 1800s timeout). */
  private async waitForBatchCompletion(
    batchId: string,
    batchItems: BatchPartItem[],
    timeoutMs = 1800_000,
    globalOffset = 0,
    globalTotal = batchItems.length,
  ): Promise<Map<string, FileResult>> {
    const url = this.api(`/api/mineru/extract-results/batch/${encodeURIComponent(batchId)}`);
    const itemByDataId = new Map<string, BatchPartItem>(batchItems.map((item) => [item.dataId, item]));
    const start = Date.now();
    for (;;) {
      if (Date.now() - start > timeoutMs) {
        throw new Pdf2SkillError('MINERU_TIMEOUT', 'MinerU conversion timed out', '任务超时（30 分钟），请重试或拆分文件', 'mineru');
      }
      const data = await this.proxyJson(url);
      if (data.code !== 0) {
        throw mineruError(data.code as string, String(data.msg ?? ''));
      }
      const results = (data.data as { extract_result?: FileResult[] } | null | undefined)?.extract_result ?? [];
      if (results.length === 0) {
        this.opts.onProgress?.({
          phase: globalTotal > 1 ? `排队中 ${globalOffset}/${globalTotal} 完成` : PHASE_MAP.pending,
          pct: globalTotal > 0 ? Math.trunc((globalOffset / globalTotal) * 100) : 0,
          extracted: 0,
          total: 0,
        });
        await this.sleep(10_000);
        continue;
      }

      const matched = new Map<string, FileResult>();
      for (let idx = 0; idx < results.length; idx++) {
        const res = results[idx];
        const targetItem =
          res.data_id && itemByDataId.has(res.data_id)
            ? itemByDataId.get(res.data_id)
            : !res.data_id && idx < batchItems.length
              ? batchItems[idx]
              : undefined;
        if (targetItem) matched.set(targetItem.dataId, res);
      }

      let doneCount = 0;
      let extractedPages = 0;
      let totalPages = 0;
      let partProgressSum = 0;
      let activeState = 'pending';
      let activePriority = 0;

      for (const item of batchItems) {
        const fileResult = matched.get(item.dataId);
        if (!fileResult) continue;

        if (fileResult.state === 'failed') {
          const err = mineruError(fileResult.err_code, fileResult.err_msg ?? 'Unknown error');
          throw new Pdf2SkillError(err.code, `${item.name}: ${err.message}`, err.advice, 'mineru');
        }

        const progress = fileResult.extract_progress ?? {};
        const ext = progress.extracted_pages ?? 0;
        const tot = progress.total_pages ?? 0;
        extractedPages += ext;
        totalPages += tot;

        if (fileResult.state === 'done') {
          doneCount++;
          partProgressSum += 1;
        } else {
          partProgressSum += tot > 0 ? Math.min(1, ext / tot) : 0;
          const prio = STATE_PRIORITY[fileResult.state] ?? 1;
          if (prio > activePriority) {
            activePriority = prio;
            activeState = fileResult.state;
          }
        }
      }

      if (doneCount === batchItems.length) {
        if (globalTotal === 1) {
          this.emitProgress('done', Math.max(extractedPages, 1), Math.max(totalPages, 1));
        } else {
          const completedGlobal = globalOffset + doneCount;
          this.opts.onProgress?.({
            phase: `解析中 ${completedGlobal}/${globalTotal} 完成`,
            pct: Math.trunc((completedGlobal / globalTotal) * 100),
            extracted: extractedPages,
            total: totalPages,
          });
        }
        return matched;
      }

      const pct = Math.min(
        100,
        globalTotal === 1 && totalPages > 0
          ? Math.trunc((extractedPages / totalPages) * 100)
          : Math.trunc(((globalOffset + partProgressSum) / globalTotal) * 100),
      );
      const basePhase = PHASE_MAP[activeState] ?? activeState;
      const phase =
        globalTotal > 1 ? `${basePhase} ${globalOffset + doneCount}/${globalTotal} 完成` : basePhase;
      this.opts.onProgress?.({ phase, pct, extracted: extractedPages, total: totalPages });
      await this.sleep(10_000);
    }
  }

  /** Submit all parts in sequential batches of <= BATCH_UPLOAD_LIMIT, upload, and poll each batch. */
  private async submitAndPollParts(parts: BatchPartItem[]): Promise<Map<string, FileResult>> {
    const allResults = new Map<string, FileResult>();
    if (parts.length === 0) return allResults;

    for (let offset = 0; offset < parts.length; offset += BATCH_UPLOAD_LIMIT) {
      const chunk = parts.slice(offset, offset + BATCH_UPLOAD_LIMIT);
      this.opts.onProgress?.({
        phase: parts.length > 1 ? `上传中 ${offset}/${parts.length} 完成` : PHASE_MAP.uploading,
        pct: Math.trunc((offset / parts.length) * 100),
        extracted: 0,
        total: 0,
      });
      const { batchId, uploadUrls } = await this.requestUploadUrls(
        chunk.map((item) => ({ name: item.name, dataId: item.dataId })),
      );
      await this.uploadParts(chunk, uploadUrls);
      const batchResults = await this.waitForBatchCompletion(
        batchId,
        chunk,
        1800_000,
        offset,
        parts.length,
      );
      for (const [dataId, res] of batchResults) {
        allResults.set(dataId, res);
      }
    }
    return allResults;
  }

  private async sleep(ms: number): Promise<void> {
    const signal = this.opts.signal;
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(t);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      const t = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async downloadZip(zipUrl: string): Promise<Uint8Array<ArrayBuffer>> {
    let resp: Response;
    try {
      resp = await fetch(`${this.api('/api/mineru/download')}?url=${encodeURIComponent(zipUrl)}`, {
        signal: this.opts.signal,
      });
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      throw new Pdf2SkillError('MINERU_DOWNLOAD', '下载 MinerU 结果文件超时或失败', '请检查网络后重试', 'mineru', e);
    }
    if (!resp.ok) {
      const errBody = (await resp.json().catch(() => null)) as
        | { detail?: { error?: { code: string; message: string; advice?: string } } }
        | null;
      if (errBody?.detail?.error) {
        throw new Pdf2SkillError(
          errBody.detail.error.code,
          errBody.detail.error.message,
          errBody.detail.error.advice ?? '',
          'mineru',
        );
      }
      throw new Pdf2SkillError('MINERU_DOWNLOAD', `下载 MinerU 结果失败 (HTTP ${resp.status})`, '请重试', 'mineru');
    }
    const zipBytes = new Uint8Array(await resp.arrayBuffer());
    // The proxy sometimes reports errors with HTTP 200; catch that here so
    // the JSON body is not handed to JSZip as if it were the result ZIP.
    const jsonErr = parseJsonErrorBody(zipBytes);
    if (jsonErr) {
      throw new Pdf2SkillError(jsonErr.code, jsonErr.message, jsonErr.advice ?? '', 'mineru');
    }
    return zipBytes;
  }

  /**
   * Download one completed part ZIP, extract into `part.targetDir/{partStem}`,
   * and copy extracted images into `part.targetDir/images`.
   */
  private async downloadAndExtractPart(part: BatchPartItem, result: FileResult): Promise<string> {
    const zipUrl = result.full_zip_url;
    if (!zipUrl) {
      throw new Pdf2SkillError('MINERU_API', `${part.name}: MinerU 结果缺少 full_zip_url`, '请重试', 'mineru');
    }
    const zipBytes = await this.downloadZip(zipUrl);

    const partStem = part.name.replace(/\.pdf$/i, '');
    const extractDir = await ensureDir(part.targetDir, partStem);
    await writeBytes(extractDir, 'remote_mineru_output.zip', zipBytes);
    const { mdText, mdPath } = await extractMineruZip(zipBytes, extractDir);

    // Copy images next to the md file into targetDir/images (Python: output_dir.parent/images)
    const mdSegs = mdPath.split('/').filter(Boolean);
    mdSegs.pop();
    const imgDir = await getDir(extractDir, mdSegs.concat('images').join('/'));
    if (imgDir) {
      const targetImgDir = await ensureDir(part.targetDir, 'images');
      await copyDirFiles(imgDir, targetImgDir);
    }
    return mdText;
  }

  private joinPartMarkdowns(partMarkdowns: string[]): string {
    const mdContents: string[] = [];
    for (let i = 0; i < partMarkdowns.length; i++) {
      if (i > 0) {
        mdContents.push('\n\n---\n\n');
        mdContents.push(`# Part ${i + 1}\n\n`);
      }
      mdContents.push(partMarkdowns[i]);
    }
    return mdContents.join('');
  }

  /**
   * Full Stage 1 conversion: split if over the page limit, submit all parts in
   * shared batches of <= 50, download/extract each part, and concatenate with
   * `\n\n---\n\n# Part N` separators.
   */
  async process(
    pdfBytes: Uint8Array,
    filename: string,
    jobRoot: FileSystemDirectoryHandle,
  ): Promise<string> {
    const pageLimit = this.config.pdf.page_limit;
    const parts = await splitPdfIfNeeded(pdfBytes, filename, pageLimit);
    if (parts.length > 1) {
      // Python: _split_pdf_if_needed writes parts to output_dir/splits/ (only when over the limit).
      const splitsDir = await ensureDir(jobRoot, 'splits');
      for (const part of parts) await writeBytes(splitsDir, part.name, part.bytes);
    }
    const batchItems: BatchPartItem[] = parts.map((part, idx) => ({
      dataId: `p${String(idx + 1).padStart(2, '0')}`,
      name: part.name,
      bytes: part.bytes,
      targetDir: jobRoot,
      sourceIndex: 0,
      partIndex: idx,
    }));
    const results = await this.submitAndPollParts(batchItems);
    const mdContents: string[] = [];
    for (const item of batchItems) {
      const res = results.get(item.dataId);
      if (!res) {
        throw new Pdf2SkillError('MINERU_API', `${item.name}: 缺少 MinerU 解析结果`, '请重试', 'mineru');
      }
      mdContents.push(await this.downloadAndExtractPart(item, res));
    }
    return this.joinPartMarkdowns(mdContents);
  }

  /**
   * Batch Stage 1 conversion across multiple Source PDFs: splits each source if
   * needed, flattens all pending parts into shared `/file-urls/batch` calls
   * (<= 50 parts per batch), downloads and extracts each source's parts, copies
   * images into `sharedImagesDir` with collision handling, writes each
   * `sourceDir/full.md`, and invokes `onSourceCompleted`.
   */
  async processBatchSources(
    sources: BatchSourceInput[],
    sharedImagesDir: FileSystemDirectoryHandle,
    onSourceCompleted?: (sourceIndex: number, markdown: string) => Promise<void>,
  ): Promise<Array<{ index: number; markdown: string }>> {
    const pageLimit = this.config.pdf.page_limit;
    const orderedSources = [...sources].sort((a, b) => a.index - b.index);
    const sourcePlans: Array<{ source: BatchSourceInput; items: BatchPartItem[] }> = [];
    const allParts: BatchPartItem[] = [];

    for (const source of orderedSources) {
      const parts = await splitPdfIfNeeded(source.bytes, source.name, pageLimit);
      if (parts.length > 1) {
        const splitsDir = await ensureDir(source.sourceDir, 'splits');
        for (const part of parts) await writeBytes(splitsDir, part.name, part.bytes);
      }
      const safePrefix = source.prefix.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120);
      const items: BatchPartItem[] = parts.map((part, partIdx) => ({
        dataId: `s${safePrefix}_p${String(partIdx + 1).padStart(2, '0')}`,
        name: part.name,
        bytes: part.bytes,
        targetDir: source.sourceDir,
        sourceIndex: source.index,
        partIndex: partIdx,
      }));
      sourcePlans.push({ source, items });
      allParts.push(...items);
    }

    const results = await this.submitAndPollParts(allParts);
    const outputs: Array<{ index: number; markdown: string }> = [];

    for (const { source, items } of sourcePlans) {
      const partMarkdowns: string[] = [];
      for (const item of items) {
        const res = results.get(item.dataId);
        if (!res) {
          throw new Pdf2SkillError('MINERU_API', `${item.name}: 缺少 MinerU 解析结果`, '请重试', 'mineru');
        }
        partMarkdowns.push(await this.downloadAndExtractPart(item, res));
      }
      let md = this.joinPartMarkdowns(partMarkdowns);
      const srcImgDir = await getDir(source.sourceDir, 'images');
      if (srcImgDir) {
        const renames = await copyImagesWithCollisionHandling(
          srcImgDir,
          sharedImagesDir,
          source.prefix,
        );
        if (renames.size > 0) {
          md = rewriteImageRefs(md, renames);
        }
      }
      await writeText(source.sourceDir, 'full.md', md);
      if (onSourceCompleted) {
        await onSourceCompleted(source.index, md);
      }
      outputs.push({ index: source.index, markdown: md });
    }

    return outputs;
  }
}

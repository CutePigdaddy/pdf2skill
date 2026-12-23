import {
  Pdf2Skill,
  isPdf2SkillError,
  validateSkillName,
  slugifySkillName,
  mergePdfBytes,
  sha256Hex,
  MAX_FILE_SIZE,
} from '@pdf2skill/sdk';
import type { JobSummary, LogKind, ResettableStage, StageEvent } from '@pdf2skill/sdk';
import { $, escapeHtml, errInfoOf, showToast } from '../ui/dom';
import { syncSelect } from '../ui/dropdown';
import { fmtBytes, triggerBlobDownload } from '../ui/format';

const STAGE_KEYS = ['mineru', 'chunking', 'peeling', 'skill'] as const;

const RESTART_MODE_TO_STAGE: Record<string, ResettableStage | undefined> = {
  'from-pdf': 'pdf_conversion',
  'from-chunk': 'llm_chunking',
  'from-tree': 'tree_merging',
};

interface RestartOption {
  value: string;
  label: string;
}

const RESTART_OPTIONS: RestartOption[] = [
  { value: 'continue', label: '继续运行（断点续跑）' },
  { value: 'from-pdf', label: '从 PDF 解析重跑' },
  { value: 'from-chunk', label: '从 Chunking 重跑（保留 Peeling 缓存）' },
  { value: 'from-tree', label: '从 Peeling 重跑（复用已完成分块）' },
  { value: 'restart', label: '全部清空重跑' },
];

/** Modes that only need an existing job checkpoint (no source bytes). */
const RESUME_MODES = new Set(['continue', 'from-chunk', 'from-tree']);

let pdf2skill: Pdf2Skill;
let selectedFiles: File[] = [];
let selectedMode: 'pdf' | 'markdown' = 'pdf';
let running = false;
/** Last name auto-generated from a filename; used to detect it's safe to replace. */
let autoOutputName = '';
let resumeJobId = '';
let lastMergedJobId = '';
let dragFromIndex: number | null = null;
let jobSummaries: JobSummary[] = [];
const MAX_LOG_LINES = 500;
let logPinned = true;

// ── Stage progress ────────────────────────────────────────────────

const stageStatus: Record<string, string> = {};

function renderStage(e: StageEvent): void {
  $('pipeline-progress').classList.add('visible');
  const i = STAGE_KEYS.indexOf(e.stage as (typeof STAGE_KEYS)[number]);
  if (i === -1) return;
  stageStatus[e.stage] = e.status;

  const stepEl = $('step-' + e.stage);
  stepEl.classList.remove('pending', 'active', 'done', 'failed');
  stepEl.classList.add(e.status);
  if (e.status === 'active' || e.status === 'done') {
    const detailEl = $('step-' + e.stage + '-detail');
    const parts: string[] = [];
    if (e.resumed) parts.push('已从 checkpoint 恢复');
    if (e.percent !== undefined) parts.push(`${e.percent}%`);
    if (e.detail) parts.push(e.detail);
    detailEl.textContent = parts.join(' · ');
  }

  const connEl = document.getElementById('conn-' + (i + 1));
  if (connEl) {
    const prev = stageStatus[STAGE_KEYS[i]];
    const next = stageStatus[STAGE_KEYS[i + 1]];
    connEl.classList.toggle('done', !!(next && (prev === 'done' || prev === 'failed')));
  }
}

function resetPipelineProgress(): void {
  $('pipeline-progress').classList.remove('visible');
  STAGE_KEYS.forEach((key, i) => {
    const stepEl = $('step-' + key);
    stepEl.classList.remove('active', 'done', 'failed');
    stepEl.classList.add('pending');
    $('step-' + key + '-detail').textContent = '';
    stageStatus[key] = 'pending';
    const connEl = document.getElementById('conn-' + (i + 1));
    if (connEl) connEl.classList.remove('done');
  });
}

// ── Logs & errors ─────────────────────────────────────────────────

const LOG_PLACEHOLDER = `
  <div class="log-placeholder">
    <div class="log-placeholder-icon"><i class="ph ph-terminal-window"></i></div>
    选择文件并点击「开始运行」
  </div>`;

function resetLogBox(): void {
  $('log-box').innerHTML = LOG_PLACEHOLDER;
  logPinned = true;
}

function isLogNearBottom(box: HTMLElement): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight < 32;
}

/** Keep the log tail visible when the Run tab comes back into view. */
export function scrollLogToLatest(): void {
  const box = $('log-box');
  if (logPinned) box.scrollTop = box.scrollHeight;
}

function appendLog(
  level: 'info' | 'warn' | 'error',
  message: string,
  kind: LogKind = 'run',
): void {
  const box = $('log-box');
  box.querySelector('.log-placeholder')?.remove();

  const fullText = message.replace(/\s+/g, ' ').trim();
  let text = kind === 'stage' ? fullText.replace(/^---\s*|\s*---$/g, '') : fullText;
  if (text.length > 360) text = text.slice(0, 357) + '…';

  const row = document.createElement('div');
  const collapsible = kind === 'detail' && level === 'info';
  row.className = `log-line log-${level} log-${kind}${collapsible ? ' is-detail' : ''}`;

  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const badge = document.createElement('span');
  badge.className = 'log-level';
  badge.textContent = kind === 'stage' ? 'STAGE' : level.toUpperCase();
  const msg = document.createElement('span');
  msg.className = 'log-msg';
  msg.textContent = text;
  if (fullText !== text) msg.title = fullText;

  row.append(time, badge, msg);
  box.appendChild(row);
  while (box.children.length > MAX_LOG_LINES) box.firstElementChild?.remove();
  if (logPinned && box.offsetParent !== null) box.scrollTop = box.scrollHeight;
}

function showPipelineError(code: string, message: string, advice: string): void {
  $('mineru-error-code').textContent = code ? `错误码: ${code} · ${message}` : message;
  $('mineru-error-advice').textContent = advice || '请稍后重试或检查配置';
  $('mineru-error').classList.add('active');
}

function hidePipelineError(): void {
  $('mineru-error').classList.remove('active');
}

function showUploadError(message: string, advice: string): void {
  $('upload-error-text').textContent = message;
  $('upload-error-advice').textContent = advice || '';
  $('upload-error').style.display = 'block';
}

// ── Output name ───────────────────────────────────────────────────

const OUTPUT_NAME_HINT =
  '命名规范：仅小写字母、数字和中划线（-），≤64 字符，不能以 - 开头/结尾或连续 --。该名称将作为 SKILL.md 的 name 字段。';

function outputNameInput(): HTMLInputElement {
  return $('output-name') as HTMLInputElement;
}

/** Live-validate the output name field. Empty means auto-generate (valid). */
function validateOutputNameField(): boolean {
  const hint = $('output-name-hint');
  const value = outputNameInput().value.trim();
  if (!value) {
    hint.textContent =
      selectedFiles.length > 1
        ? `多 PDF 建议手动填写合集名（未填时默认取首文件「${selectedFiles[0].name}」，纯中文则由 LLM 生成）。${OUTPUT_NAME_HINT}`
        : OUTPUT_NAME_HINT;
    hint.className = 'field-hint';
    return true;
  }
  const issues = validateSkillName(value);
  if (issues.length > 0) {
    hint.textContent = `✗ ${issues[0]}。${OUTPUT_NAME_HINT}`;
    hint.className = 'field-hint invalid';
    return false;
  }
  hint.textContent = '✓ 符合命名规范';
  hint.className = 'field-hint valid';
  return true;
}

function syncOutputNameFromSelection(): void {
  const nameInput = outputNameInput();
  const first = selectedFiles[0];
  if (!first) {
    if (nameInput.value === autoOutputName) {
      nameInput.value = '';
      autoOutputName = '';
    }
    validateOutputNameField();
    return;
  }
  if (!nameInput.value.trim() || nameInput.value === autoOutputName) {
    autoOutputName = slugifySkillName(first.name.replace(/\.[^.]*$/, ''));
    nameInput.value = autoOutputName;
  }
  validateOutputNameField();
}

// ── Existing-job resume ───────────────────────────────────────────

function resumeJobSelect(): HTMLSelectElement {
  return $('resume-job-select') as HTMLSelectElement;
}

function setSelectDisabled(sel: HTMLSelectElement, disabled: boolean): void {
  sel.disabled = disabled;
  const trigger = sel.nextElementSibling?.querySelector<HTMLButtonElement>('.dd-trigger');
  if (trigger) trigger.disabled = disabled;
}

function setRestartOptions(allowSourceStages: boolean): void {
  const sel = document.getElementById('restart-mode') as HTMLSelectElement;
  const previous = sel.value;
  const options = allowSourceStages
    ? RESTART_OPTIONS
    : RESTART_OPTIONS.filter((o) => RESUME_MODES.has(o.value));
  sel.innerHTML = options
    .map((o) => `<option value="${o.value}">${escapeHtml(o.label)}</option>`)
    .join('');
  sel.value = options.some((o) => o.value === previous) ? previous : 'continue';
  syncSelect(sel);
}

function applyResumeSelection(jobId: string | null): void {
  resumeJobId = jobId ?? '';
  const isResume = !!resumeJobId;

  const dropzone = $('dropzone');
  dropzone.classList.toggle('disabled', isResume);
  dropzone.setAttribute('aria-disabled', String(isResume));
  dropzone.tabIndex = isResume ? -1 : 0;
  const upload = $('upload-input') as HTMLInputElement;
  upload.disabled = isResume;
  $('upload-error').style.display = 'none';
  if (isResume) {
    // Keep selected files in memory: switching back to "不使用已有任务" restores them.
    $('input-bundle').style.display = 'none';
  } else if (selectedFiles.length > 0) {
    renderInputBundle();
  }

  updateInputModeSelect();
  outputNameInput().disabled = isResume;
  setRestartOptions(!isResume);
  $('btn-start').innerHTML = isResume
    ? '<i class="ph ph-play"></i>继续任务'
    : '<i class="ph ph-play"></i>开始运行';

  const hint = $('resume-job-hint');
  if (isResume) {
    const job = jobSummaries.find((j) => j.jobId === resumeJobId);
    hint.textContent = job
      ? `将从 ${job.jobId} 的 checkpoint 继续；已完成 ${job.completedStages.length}/4 阶段。要上传新文件，请先切回“不使用已有任务”。`
      : '将从该任务的 checkpoint 继续。要上传新文件，请先切回“不使用已有任务”。';
  } else {
    hint.textContent = jobSummaries.length
      ? '选择后可跳过上传，直接从该任务的 checkpoint 继续。只列出已完成 Stage 1 的任务。'
      : '当前浏览器没有可继续的任务。任务按访问地址（origin）隔离；若之前在 localhost:5173 或 localhost:8501 跑过，请用同一地址打开，或先运行一次任务。';
  }
}

export async function refreshRunJobs(): Promise<void> {
  const sel = resumeJobSelect();
  try {
    jobSummaries = (await pdf2skill.listJobs()).filter((j) => j.resumable);
  } catch (e) {
    console.warn('[pdf2skill] listJobs failed', e);
    jobSummaries = [];
  }

  sel.innerHTML =
    '<option value="">不使用已有任务</option>' +
    jobSummaries
      .map((j) => {
        const date = j.updatedAt ? new Date(j.updatedAt).toLocaleString() : '未知时间';
        return `<option value="${escapeHtml(j.jobId)}">${escapeHtml(j.inputName)}（${j.completedStages.length}/4 阶段，${date}）</option>`;
      })
      .join('');

  const keep =
    resumeJobId && jobSummaries.some((j) => j.jobId === resumeJobId) ? resumeJobId : '';
  sel.value = keep;
  syncSelect(sel);
  applyResumeSelection(keep || null);
}

/** Select a job from another tab and switch this panel into resume mode. */
export async function resumeJob(jobId: string): Promise<void> {
  await refreshRunJobs();
  if (!jobSummaries.some((j) => j.jobId === jobId)) {
    showToast('该任务缺少 Stage 1 输入，无法继续；请重新上传原文件', 'warn');
    return;
  }
  resumeJobSelect().value = jobId;
  syncSelect(resumeJobSelect());
  applyResumeSelection(jobId);
}

// ── Disk → OPFS import ────────────────────────────────────────────

interface DiskJobSummary {
  jobId: string;
  inputName: string;
  completedStages: string[];
  updatedAt: number;
  resumable: boolean;
  mdFile: string;
}

let importing = false;

function setImportStatus(text: string): void {
  $('import-status').textContent = text;
}

async function responseError(resp: Response): Promise<string> {
  try {
    const body = await resp.json();
    return body?.error?.message || `HTTP ${resp.status}`;
  } catch {
    return `HTTP ${resp.status}`;
  }
}

async function fetchDiskJobs(): Promise<DiskJobSummary[]> {
  const resp = await fetch('/api/jobs');
  if (resp.status === 404) {
    throw new Error('服务端没有 /api/jobs 接口；如果是刚更新的代码，请重启 python frontend/server.py');
  }
  if (!resp.ok) throw new Error(await responseError(resp));
  const body = await resp.json();
  if (!body?.ok || !Array.isArray(body.jobs)) throw new Error('服务端返回格式异常');
  return body.jobs as DiskJobSummary[];
}

async function readBundle(
  resp: Response,
  onProgress: (done: number, total: number) => void,
): Promise<Uint8Array> {
  const total = Number(resp.headers.get('content-length') || 0);
  if (!resp.body) return new Uint8Array(await resp.arrayBuffer());

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    chunks.push(value);
    received += value.byteLength;
    onProgress(received, total);
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function importDiskJob(job: DiskJobSummary, button: HTMLButtonElement): Promise<void> {
  if (importing) {
    button.disabled = false;
    return;
  }
  importing = true;
  try {
    setImportStatus(`正在下载 ${job.jobId}…`);
    const resp = await fetch(`/api/jobs/${encodeURIComponent(job.jobId)}/bundle`);
    if (!resp.ok) {
      setImportStatus(`导入失败：${await responseError(resp)}`);
      return;
    }

    const totalBytes = Number(resp.headers.get('content-length') || 0);
    if (
      totalBytes > 256 * 1024 * 1024 &&
      !window.confirm(
        `任务包约 ${fmtBytes(totalBytes)}，导入会占用较多浏览器内存与存储空间。仍要继续吗？`,
      )
    ) {
      setImportStatus('已取消');
      return;
    }

    const zipBytes = await readBundle(resp, (done, total) => {
      setImportStatus(
        total ? `下载中 ${fmtBytes(done)} / ${fmtBytes(total)}` : `下载中 ${fmtBytes(done)}`,
      );
    });

    setImportStatus('正在写入浏览器 OPFS…');
    let summary: JobSummary;
    try {
      summary = await pdf2skill.importJob(job.jobId, zipBytes, {
        inputName: job.inputName,
        onProgress: (done, total) => setImportStatus(`导入中 ${done}/${total} 个文件`),
      });
    } catch (e) {
      if (isPdf2SkillError(e) && e.code === 'JOB_EXISTS') {
        setImportStatus('浏览器中已有同名任务；请先在「输出」页删除后再导入');
        return;
      }
      throw e;
    }

    setImportStatus('');
    ($('import-dialog') as HTMLDialogElement).close();
    showToast(`已导入 ${job.jobId}（${summary.completedStages.length}/4 阶段）`);
    await refreshRunJobs();
    resumeJobSelect().value = job.jobId;
    syncSelect(resumeJobSelect());
    applyResumeSelection(job.jobId);
  } catch (e) {
    const info = errInfoOf(e);
    setImportStatus(`导入失败：${info.message}${info.advice ? `（${info.advice}）` : ''}`);
  } finally {
    importing = false;
    button.disabled = false;
  }
}

function renderDiskJobs(jobs: DiskJobSummary[]): void {
  const box = $('import-job-list');
  if (jobs.length === 0) {
    box.innerHTML =
      '<div class="import-empty">服务端 outputs/ 中没有可导入的任务（需要已完成 Stage 1 的 checkpoint）。</div>';
    return;
  }

  box.innerHTML = jobs
    .map((job) => {
      const date = job.updatedAt ? new Date(job.updatedAt).toLocaleString() : '未知时间';
      return `<div class="import-job-row">
        <div>
          <div class="import-job-name">${escapeHtml(job.jobId)}</div>
          <div class="import-job-meta">${job.completedStages.length}/4 阶段 · ${escapeHtml(job.mdFile)} · ${escapeHtml(date)}</div>
        </div>
        <button class="btn btn-secondary btn-sm" type="button" data-import-job="${escapeHtml(job.jobId)}">导入</button>
      </div>`;
    })
    .join('');

  box.querySelectorAll<HTMLButtonElement>('[data-import-job]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const job = jobs.find((j) => j.jobId === btn.dataset.importJob);
      if (!job || btn.disabled) return;
      btn.disabled = true;
      void importDiskJob(job, btn);
    });
  });
}

async function openImportDialog(): Promise<void> {
  const dialog = $('import-dialog') as HTMLDialogElement;
  $('import-job-list').innerHTML = '';
  setImportStatus('正在读取服务端 outputs/…');
  if (!dialog.open) dialog.showModal();

  try {
    const jobs = await fetchDiskJobs();
    renderDiskJobs(jobs);
    setImportStatus(jobs.length ? `共 ${jobs.length} 个可导入任务` : '');
  } catch (e) {
    const info = errInfoOf(e);
    $('import-job-list').innerHTML = `<div class="import-empty">读取失败：${escapeHtml(info.message)}</div>`;
    setImportStatus(info.advice || '请确认服务端已启动，且 /api/jobs 可访问');
  }
}

// ── File selection & multi-PDF bundle ─────────────────────────────

function fileExt(name: string): string {
  return name.toLowerCase().split('.').pop() || '';
}

function isPdfExt(name: string): boolean {
  return fileExt(name) === 'pdf';
}

function isMdExt(name: string): boolean {
  const ext = fileExt(name);
  return ext === 'md' || ext === 'markdown';
}

async function sha256OfFile(file: File): Promise<string> {
  return sha256Hex(new Uint8Array(await file.arrayBuffer()));
}

/** Detect duplicate content via SHA-256 across ALL files currently in `selectedFiles`. */
async function isDuplicateFile(
  candidate: File,
  hashCache: Map<File, string>,
): Promise<boolean> {
  if (selectedFiles.length === 0) return false;
  let candidateHash = hashCache.get(candidate);
  if (!candidateHash) {
    candidateHash = await sha256OfFile(candidate);
    hashCache.set(candidate, candidateHash);
  }
  for (const existing of selectedFiles) {
    let existingHash = hashCache.get(existing);
    if (!existingHash) {
      existingHash = await sha256OfFile(existing);
      hashCache.set(existing, existingHash);
    }
    if (existingHash === candidateHash) return true;
  }
  return false;
}

let mergingPreview = false;

async function downloadBundleMergedPdf(): Promise<void> {
  if (running || selectedFiles.length < 2 || mergingPreview) return;
  const btn = document.getElementById('btn-bundle-download-merged') as HTMLButtonElement | null;
  mergingPreview = true;
  if (btn) {
    btn.disabled = true;
    btn.classList.add('loading');
  }
  try {
    if (lastMergedJobId) {
      try {
        const { blob, filename } = await pdf2skill.exportMergedPdf(lastMergedJobId);
        triggerBlobDownload(blob, filename);
        showToast(`已开始下载合并 PDF：${filename}`);
        return;
      } catch (e) {
        console.warn('[pdf2skill] exportMergedPdf failed, falling back to browser merge', e);
        lastMergedJobId = '';
      }
    }
    const sources = await Promise.all(
      selectedFiles.map(async (file) => ({
        name: file.name,
        bytes: new Uint8Array(await file.arrayBuffer()),
      })),
    );
    const mergedBytes = await mergePdfBytes(sources);
    const rawName = outputNameInput().value.trim();
    const baseName =
      (rawName && validateSkillName(rawName).length === 0 ? rawName : '') ||
      slugifySkillName(selectedFiles[0].name.replace(/\.[^.]*$/, '')) ||
      'bundle';
    const filename = `${baseName}-merged.pdf`;
    const copy = new Uint8Array(new ArrayBuffer(mergedBytes.byteLength));
    copy.set(mergedBytes);
    triggerBlobDownload(new Blob([copy], { type: 'application/pdf' }), filename);
    showToast(`已生成并开始下载：${filename}（${fmtBytes(mergedBytes.byteLength)}）`);
  } catch (e) {
    const info = errInfoOf(e);
    showToast(`合并 PDF 失败：${info.message}`, 'error');
  } finally {
    mergingPreview = false;
    const liveBtn = document.getElementById('btn-bundle-download-merged') as HTMLButtonElement | null;
    if (liveBtn) {
      liveBtn.classList.remove('loading');
      liveBtn.disabled = running;
    }
  }
}

function updateInputModeSelect(): void {
  const modeSelect = document.getElementById('input-mode') as HTMLSelectElement;
  modeSelect.value = selectedMode;
  syncSelect(modeSelect);
  // Multi-PDF strictly runs in PDF mode; keep single-file selector editable.
  setSelectDisabled(modeSelect, !!resumeJobId || selectedFiles.length > 1);
}

function moveFile(from: number, to: number): void {
  if (running || from === to || to < 0 || to >= selectedFiles.length) return;
  const [moved] = selectedFiles.splice(from, 1);
  selectedFiles.splice(to, 0, moved);
  lastMergedJobId = '';
  syncOutputNameFromSelection();
  renderInputBundle();
}

function removeFileAt(index: number): void {
  if (running) return;
  selectedFiles.splice(index, 1);
  lastMergedJobId = '';
  if (selectedFiles.length === 0) {
    selectedMode = 'pdf';
  }
  updateInputModeSelect();
  syncOutputNameFromSelection();
  renderInputBundle();
}

function renderInputBundle(): void {
  const wrap = $('input-bundle');
  if (resumeJobId || selectedFiles.length === 0) {
    wrap.style.display = 'none';
    wrap.innerHTML = '';
    return;
  }
  wrap.style.display = '';
  const totalBytes = selectedFiles.reduce((sum, f) => sum + f.size, 0);
  const isBundle = selectedFiles.length > 1;
  const overWarn = isBundle && totalBytes > MAX_FILE_SIZE;
  const locked = running;

  const rowsHtml = selectedFiles
    .map((f, i) => {
      const idx = String(i + 1).padStart(2, '0');
      const handle = isBundle
        ? `<span class="pb-handle" title="拖拽调整顺序" aria-hidden="true"><i class="ph ph-dots-six-vertical"></i></span>`
        : '';
      const orderBtns = isBundle
        ? `<button type="button" class="pb-ibtn" data-bact="up" data-idx="${i}" ${locked || i === 0 ? 'disabled' : ''} title="上移" aria-label="上移 ${escapeHtml(f.name)}"><i class="ph ph-arrow-up"></i></button>` +
          `<button type="button" class="pb-ibtn" data-bact="down" data-idx="${i}" ${locked || i === selectedFiles.length - 1 ? 'disabled' : ''} title="下移" aria-label="下移 ${escapeHtml(f.name)}"><i class="ph ph-arrow-down"></i></button>`
        : '';
      return `
        <div class="pb-row" draggable="${isBundle && !locked ? 'true' : 'false'}" data-idx="${i}">
          <span class="pb-idx">${handle}${idx}</span>
          <span class="pb-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
          <span class="pb-size">${fmtBytes(f.size)}</span>
          <span class="pb-actions">
            ${orderBtns}
            <button type="button" class="pb-ibtn is-danger" data-bact="remove" data-idx="${i}" ${locked ? 'disabled' : ''} title="移除" aria-label="移除 ${escapeHtml(f.name)}"><i class="ph ph-x"></i></button>
          </span>
        </div>`;
    })
    .join('');

  const mergedBtnTitle = lastMergedJobId
    ? `直接下载已生成的合并 PDF（${lastMergedJobId}-merged.pdf）`
    : '按上方顺序在浏览器内直接合并并下载 PDF（无需等待流水线完成）';

  const footerHtml = isBundle
    ? `<div class="pb-foot">
        <span class="pb-summary">已选 <strong>${selectedFiles.length}</strong> 个 PDF · 共 <span class="pb-total">${fmtBytes(totalBytes)}</span>（按上方顺序解析并合并）</span>
        <div class="pb-foot-actions">
          <button type="button" class="btn btn-ghost btn-sm" id="btn-bundle-clear" ${locked ? 'disabled' : ''}>清空</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-bundle-download-merged" ${locked || mergingPreview ? 'disabled' : ''} title="${escapeHtml(mergedBtnTitle)}"><i class="ph ph-file-pdf"></i>下载合并 PDF</button>
        </div>
      </div>`
    : `<div class="pb-foot">
        <span class="pb-summary">单文件模式（${selectedMode === 'pdf' ? '继续拖入 PDF 可组成合集' : 'Markdown 跳过解析'}）· <span class="pb-total">${fmtBytes(totalBytes)}</span></span>
        <div class="pb-foot-actions">
          <button type="button" class="btn btn-ghost btn-sm" id="btn-bundle-clear" ${locked ? 'disabled' : ''}>移除</button>
        </div>
      </div>`;

  const warnHtml = overWarn
    ? `<div class="pb-warn"><i class="ph ph-warning"></i><span>总大小已超过 200MB（${fmtBytes(totalBytes)}），浏览器内存占用较高，merged.pdf 生成可能较慢或失败（不影响 Skill 生成）。</span></div>`
    : '';

  wrap.innerHTML =
    `<div class="pb-head"><span>#</span><span>${isBundle ? '源 PDF 文档（可拖拽排序）' : '已选输入文档'}</span><span class="pb-head-size">大小</span><span class="pb-head-act">操作</span></div>` +
    `<div class="pb-body">${rowsHtml}</div>` +
    footerHtml +
    warnHtml;

  wrap.querySelectorAll<HTMLButtonElement>('[data-bact]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (running) return;
      const idx = Number(btn.dataset.idx);
      const act = btn.dataset.bact;
      if (act === 'up') moveFile(idx, idx - 1);
      else if (act === 'down') moveFile(idx, idx + 1);
      else if (act === 'remove') removeFileAt(idx);
    });
  });

  if (isBundle && !locked) {
    wrap.querySelectorAll<HTMLElement>('.pb-row').forEach((row) => {
      const idx = Number(row.dataset.idx);
      row.addEventListener('dragstart', (e) => {
        if (running) {
          e.preventDefault();
          return;
        }
        dragFromIndex = idx;
        row.classList.add('is-dragging');
        e.dataTransfer?.setData('text/plain', String(idx));
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
      });
      row.addEventListener('dragend', () => {
        dragFromIndex = null;
        wrap.querySelectorAll('.pb-row').forEach((el) => el.classList.remove('is-dragging', 'is-drop-target'));
      });
      row.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (dragFromIndex !== null && dragFromIndex !== idx) {
          row.classList.add('is-drop-target');
        }
      });
      row.addEventListener('dragleave', () => row.classList.remove('is-drop-target'));
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        row.classList.remove('is-drop-target');
        const from = dragFromIndex;
        dragFromIndex = null;
        if (from !== null && from !== idx) moveFile(from, idx);
      });
    });
  }

  document.getElementById('btn-bundle-clear')?.addEventListener('click', () => {
    if (running) return;
    selectedFiles = [];
    selectedMode = 'pdf';
    lastMergedJobId = '';
    updateInputModeSelect();
    syncOutputNameFromSelection();
    renderInputBundle();
  });
  document.getElementById('btn-bundle-download-merged')?.addEventListener('click', () => {
    void downloadBundleMergedPdf();
  });
}

async function addFiles(fileList: FileList | File[]): Promise<void> {
  const incoming = Array.from(fileList);
  if (incoming.length === 0) return;

  const hasNonSupported = incoming.some((f) => !isPdfExt(f.name) && !isMdExt(f.name));
  if (hasNonSupported) {
    showUploadError('仅支持 .pdf 或 .md 文件', '请移除其他格式的文件后重新选择');
    return;
  }

  const incomingHasMd = incoming.some((f) => isMdExt(f.name));
  const incomingHasPdf = incoming.some((f) => isPdfExt(f.name));

  // Q2: Multi-file mode strictly supports multiple .pdf files only.
  if (incoming.length > 1 && incomingHasMd) {
    showUploadError(
      '多文件模式仅支持多个 .pdf 文件合并',
      '不支持多 .md 或 .pdf + .md 混传；请只选择多个 PDF，或单独上传 1 个 Markdown 文件',
    );
    return;
  }

  if (resumeJobId) {
    resumeJobSelect().value = '';
    syncSelect(resumeJobSelect());
    applyResumeSelection(null);
  }

  if (incomingHasMd) {
    const mdFile = incoming[0];
    if (selectedFiles.length > 0 && selectedMode === 'pdf') {
      showUploadError(
        '多文件模式仅支持多个 .pdf 文件合并',
        '当前列表中已有 PDF；如需改用 Markdown，请先清空列表',
      );
      return;
    }
    $('upload-error').style.display = 'none';
    selectedFiles = [mdFile];
    selectedMode = 'markdown';
    lastMergedJobId = '';
    updateInputModeSelect();
    syncOutputNameFromSelection();
    renderInputBundle();
    return;
  }

  // Incoming are strictly PDFs
  if (selectedMode === 'markdown' && selectedFiles.length > 0) {
    selectedFiles = [];
  }
  selectedMode = 'pdf';

  let addedCount = 0;
  let skippedDupes = 0;
  const rejected: string[] = [];
  const hashCache = new Map<File, string>();

  for (const file of incoming) {
    if (file.size === 0) {
      rejected.push(`${file.name}（空文件）`);
      continue;
    }
    if (file.size > MAX_FILE_SIZE) {
      rejected.push(`${file.name}（超过单文件 200MB 上限，当前 ${fmtBytes(file.size)}）`);
      continue;
    }
    try {
      if (await isDuplicateFile(file, hashCache)) {
        skippedDupes++;
        continue;
      }
    } catch (e) {
      const info = errInfoOf(e);
      rejected.push(`${file.name}（读取或校验失败：${info.message}）`);
      continue;
    }
    selectedFiles.push(file);
    addedCount++;
  }

  if (rejected.length > 0) {
    showUploadError(
      `以下文件未添加：${rejected.join('、')}`,
      '单份 PDF 需可读、非空且不超过 200MB；请检查文件后重试',
    );
  } else {
    $('upload-error').style.display = 'none';
  }

  if (skippedDupes > 0) {
    showToast(`已跳过 ${skippedDupes} 个重复文件`, 'warn');
  } else if (addedCount > 0 && incomingHasPdf && selectedFiles.length > 1) {
    showToast(`已加入 ${addedCount} 份 PDF（当前共 ${selectedFiles.length} 份）`);
  }

  if (addedCount > 0) {
    lastMergedJobId = '';
  }
  updateInputModeSelect();
  syncOutputNameFromSelection();
  renderInputBundle();
}

function setupDropzone(): void {
  const zone = $('dropzone');
  const input = $('upload-input') as HTMLInputElement;
  const blocked = () => running || !!resumeJobId;
  zone.addEventListener('click', () => {
    if (!blocked()) input.click();
  });
  zone.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && !blocked()) {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener('change', () => {
    if (!blocked() && input.files && input.files.length > 0) {
      void addFiles(input.files);
    }
    input.value = '';
  });
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!blocked()) zone.classList.add('drag-over');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('drag-over');
    if (!blocked() && e.dataTransfer && e.dataTransfer.files.length > 0) {
      void addFiles(e.dataTransfer.files);
    }
  });
}

// ── Run / stop ────────────────────────────────────────────────────

function setRunning(isRunning: boolean): void {
  running = isRunning;
  $('panel-run').setAttribute('aria-busy', String(isRunning));
  ($('btn-start') as HTMLButtonElement).disabled = isRunning;
  $('btn-stop').style.display = isRunning ? 'inline-flex' : 'none';
  const dropBlocked = isRunning || !!resumeJobId;
  const zone = $('dropzone');
  zone.classList.toggle('disabled', dropBlocked);
  zone.setAttribute('aria-disabled', String(dropBlocked));
  zone.tabIndex = dropBlocked ? -1 : 0;
  ($('upload-input') as HTMLInputElement).disabled = dropBlocked;
  setSelectDisabled(resumeJobSelect(), isRunning);
  outputNameInput().disabled = isRunning || !!resumeJobId;
  setSelectDisabled(document.getElementById('restart-mode') as HTMLSelectElement, isRunning);
  renderInputBundle();
}

function setStatus(label: string, cls: string, dot = false): void {
  $('run-status').innerHTML = `<span class="status ${cls}">${dot ? '<span class="status-dot"></span>' : ''}${escapeHtml(label)}</span>`;
}

async function startPipeline(): Promise<void> {
  const resumeId = resumeJobId;
  if (!resumeId && selectedFiles.length === 0) {
    showToast('请先选择输入文件或已有任务', 'warn');
    return;
  }

  // The output name becomes the SKILL.md `name`; enforce the kebab-case spec
  // before starting so users get an actionable message instead of a broken skill.
  const outputName = outputNameInput().value.trim();
  if (!resumeId && !validateOutputNameField()) {
    showToast('输出名称不符合命名规范，请修改后再运行', 'warn');
    return;
  }

  const mode = (document.getElementById('input-mode') as HTMLSelectElement).value as 'pdf' | 'markdown';
  const restartMode = (document.getElementById('restart-mode') as HTMLSelectElement).value;
  if (resumeId && !RESUME_MODES.has(restartMode)) {
    showToast('继续已有任务时不能从 PDF 重跑或全部清空；请重新上传原文件', 'warn');
    return;
  }

  // Log box reset
  resetLogBox();
  hidePipelineError();
  resetPipelineProgress();
  setRunning(true);
  setStatus('运行中', 'status-running', true);
  lastMergedJobId = '';

  try {
    const runOpts = {
      outputName: outputName || undefined,
      restart: restartMode === 'restart',
      fromStage: RESTART_MODE_TO_STAGE[restartMode],
    };
    const result = resumeId
      ? await pdf2skill.resume(resumeId, {
          fromStage: RESTART_MODE_TO_STAGE[restartMode],
        })
      : selectedFiles.length > 1
        ? await pdf2skill.run(
            {
              kind: 'pdf-bundle',
              name: selectedFiles[0].name,
              files: selectedFiles.map((file) => ({ file, name: file.name })),
            },
            runOpts,
          )
        : await pdf2skill.run(
            { kind: mode, file: selectedFiles[0], name: selectedFiles[0].name },
            runOpts,
          );
    if (result.hasMergedPdf) {
      lastMergedJobId = result.jobId;
    }
    setStatus('完成', 'status-done');
    if (result.mergedPdfError) {
      showToast(`技能库已生成：${result.skillName}（合并 PDF 未生成，详见日志）`, 'warn');
    } else {
      showToast(`技能库已生成: ${result.skillName}（${result.referenceCount} 个引用文件）`);
    }
  } catch (e) {
    if (isPdf2SkillError(e) && e.code === 'ABORTED') {
      setStatus('已停止', 'status-failed');
      appendLog(
        'warn',
        resumeId
          ? '任务已中止：已完成阶段的 checkpoint 已保存，可从该任务继续'
          : '任务已中止：已完成阶段的 checkpoint 已保存，重新运行同一文件可断点续跑',
      );
    } else {
      const info = errInfoOf(e);
      setStatus('失败', 'status-failed');
      showPipelineError(info.code, info.message, info.advice);
      // Mark the failing stage dot as failed if known
      if (isPdf2SkillError(e) && e.stage) {
        const stepEl = document.getElementById('step-' + e.stage);
        if (stepEl) {
          stepEl.classList.remove('pending', 'active', 'done');
          stepEl.classList.add('failed');
        }
      }
    }
  } finally {
    setRunning(false);
    void refreshRunJobs();
  }
}

// ── Wire up ───────────────────────────────────────────────────────

export function setupRunTab(sdkInstance: Pdf2Skill): void {
  pdf2skill = sdkInstance;
  setupDropzone();
  outputNameInput().addEventListener('input', () => {
    validateOutputNameField();
  });
  $('btn-start').addEventListener('click', () => void startPipeline());
  $('btn-stop').addEventListener('click', () => pdf2skill.abort());
  resumeJobSelect().addEventListener('change', (e) => {
    applyResumeSelection((e.target as HTMLSelectElement).value || null);
  });
  setRestartOptions(true);
  void refreshRunJobs();

  const box = $('log-box');
  const detailToggle = $('log-detail-toggle') as HTMLInputElement;
  box.addEventListener('scroll', () => {
    logPinned = isLogNearBottom(box);
  });
  detailToggle.addEventListener('change', () => {
    box.classList.toggle('show-detail', detailToggle.checked);
    if (detailToggle.checked) scrollLogToLatest();
  });
  $('btn-clear-log').addEventListener('click', resetLogBox);

  $('btn-import-job').addEventListener('click', () => void openImportDialog());
  $('btn-import-close').addEventListener('click', () => {
    if (!importing) ($('import-dialog') as HTMLDialogElement).close();
  });
  $('import-dialog').addEventListener('cancel', (e) => {
    if (importing) e.preventDefault();
  });

  pdf2skill.on('stage', renderStage);
  pdf2skill.on('log', (e) => appendLog(e.level, e.message, e.kind ?? 'run'));
  pdf2skill.on('error', (e) => appendLog('error', `[${e.error.code}] ${e.error.message}`));

  window.addEventListener('beforeunload', (e) => {
    if (running) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

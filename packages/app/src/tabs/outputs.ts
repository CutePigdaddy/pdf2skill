import { Pdf2Skill } from '@pdf2skill/sdk';
import type { JobMeta, OutputTreeNode } from '@pdf2skill/sdk';
import { $, escapeHtml, errInfoOf, showToast } from '../ui/dom';
import { syncSelect } from '../ui/dropdown';
import { fmtBytes, triggerBlobDownload } from '../ui/format';

export interface OutputsTabOptions {
  /** Switch to the Run tab with this job selected for resume. */
  onResume?: (jobId: string) => void;
}

let pdf2skill: Pdf2Skill;
let currentJobId = '';
let blobUrl: string | null = null;
let outputsOptions: OutputsTabOptions = {};
let resumableJobIds = new Set<string>();
let skillReadyJobIds = new Set<string>();
let mergedPdfJobIds = new Set<string>();
let mergedPdfErrors = new Map<string, string>();
let selectedTreePath = '';
let lastViewerText = '';
let exporting = false;

function updateJobActions(): void {
  const set = (id: string, disabled: boolean) => {
    const btn = document.getElementById(id) as HTMLButtonElement | null;
    if (btn) btn.disabled = disabled;
  };
  const hasJob = !!currentJobId;
  set('btn-resume-job', !hasJob || !resumableJobIds.has(currentJobId));
  set('btn-download-zip', !hasJob || exporting);
  set('btn-download-skill-zip', !hasJob || exporting || !skillReadyJobIds.has(currentJobId));
  const hasMerged = hasJob && mergedPdfJobIds.has(currentJobId);
  set('btn-download-merged-pdf', !hasMerged || exporting);
  const mergedBtn = document.getElementById('btn-download-merged-pdf');
  if (mergedBtn) {
    const mergedErr = hasJob ? mergedPdfErrors.get(currentJobId) : undefined;
    mergedBtn.title = !hasJob
      ? '请先选择任务'
      : hasMerged
        ? '下载该多 PDF 任务生成的 merged.pdf'
        : mergedErr
          ? `合并 PDF 生成失败：${mergedErr}`
          : '该任务没有 merged.pdf（单文件任务或合并失败）';
  }
  set('btn-delete-job', !hasJob || exporting);
}

// ── Storage usage ─────────────────────────────────────────────────

async function updateStorageUsage(): Promise<void> {
  const el = document.getElementById('storage-usage');
  if (!el) return;
  try {
    const est = await pdf2skill.storageEstimate();
    el.textContent = est && est.quota > 0 ? `存储 ${fmtBytes(est.usage)} / ${fmtBytes(est.quota)}` : '';
  } catch {
    el.textContent = '';
  }
}

// ── Job list ──────────────────────────────────────────────────────

async function refreshJobList(): Promise<void> {
  const sel = $('job-select') as HTMLSelectElement;
  const jobs = await pdf2skill.listJobs();
  resumableJobIds = new Set(jobs.filter((j) => j.resumable).map((j) => j.jobId));
  skillReadyJobIds = new Set(
    jobs.filter((j) => j.completedStages.includes('skill_generation')).map((j) => j.jobId),
  );
  mergedPdfJobIds = new Set(jobs.filter((j) => j.hasMergedPdf).map((j) => j.jobId));
  mergedPdfErrors = new Map();
  for (const j of jobs) {
    const err = (j as { mergedPdfError?: string }).mergedPdfError;
    if (err) mergedPdfErrors.set(j.jobId, err);
  }
  const prev = currentJobId;
  sel.innerHTML = '<option value="">选择任务…</option>' + jobs
    .map((j: JobMeta) => {
      const date = j.updatedAt ? new Date(j.updatedAt).toLocaleString() : '未知时间';
      const stages = j.completedStages.length ? `${j.completedStages.length}/4 阶段` : '未完成';
      return `<option value="${escapeHtml(j.jobId)}">${escapeHtml(j.inputName)}（${stages}，${date}）</option>`;
    })
    .join('');
  if (prev && jobs.some((j) => j.jobId === prev)) sel.value = prev;
  currentJobId = sel.value;
  syncSelect(sel);
  updateJobActions();
}

// ── Tree rendering ────────────────────────────────────────────────

function renderTree(node: OutputTreeNode, parentEl: HTMLElement, pathPrefix: string): void {
  if (!node.children) return;
  for (const child of node.children) {
    const childPath = pathPrefix ? `${pathPrefix}/${child.name}` : child.name;
    const div = document.createElement('div');

    const item = document.createElement('div');
    item.className = 'tree-item';
    item.tabIndex = 0;
    item.setAttribute('role', 'treeitem');
    if (child.type === 'dir') {
      item.setAttribute('aria-expanded', 'false');
      const countLabel = child.count != null ? `<span class="tree-size">${child.count} 项</span>` : '';
      item.innerHTML = `<span class="tree-icon"><i class="ph ph-folder"></i></span><span class="tree-name">${escapeHtml(child.name)}</span>${countLabel}`;
      div.appendChild(item);

      const childrenDiv = document.createElement('div');
      childrenDiv.className = 'tree-children';
      childrenDiv.style.display = 'none';
      div.appendChild(childrenDiv);

      const toggleDir = () => {
        const open = childrenDiv.style.display !== 'none';
        childrenDiv.style.display = open ? 'none' : 'block';
        item.setAttribute('aria-expanded', String(!open));
        item.querySelector('.tree-icon i')!.className = open ? 'ph ph-folder' : 'ph ph-folder-open';
        if (!open && !childrenDiv.hasChildNodes()) renderTree(child, childrenDiv, childPath);
      };
      item.addEventListener('click', toggleDir);
      item.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleDir();
        }
      });
    } else {
      item.dataset.path = childPath;
      if (childPath === selectedTreePath) item.classList.add('is-selected');
      item.innerHTML = `<span class="tree-icon"><i class="ph ph-file-text"></i></span><span class="tree-name">${escapeHtml(child.name)}</span><span class="tree-size">${child.size ? fmtBytes(child.size) : ''}</span>`;
      const openFile = () => {
        selectedTreePath = childPath;
        document.querySelectorAll('.tree-item.is-selected').forEach((el) => el.classList.remove('is-selected'));
        item.classList.add('is-selected');
        void previewFile(childPath, child.size);
      };
      item.addEventListener('click', openFile);
      item.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openFile();
        }
      });
      div.appendChild(item);
    }
    parentEl.appendChild(div);
  }
}

const EMPTY_STATE = `
  <div class="outputs-empty">
    <div class="empty-icon"><i class="ph ph-folder-open"></i></div>
    <div class="empty-title">暂无输出</div>
    <div class="empty-desc">运行 Pipeline 后，输出文件将显示在这里</div>
  </div>`;

async function loadTree(): Promise<void> {
  const treeEl = $('output-tree');
  const viewer = $('file-viewer');
  const viewerBody = $('viewer-body');
  selectedTreePath = '';
  lastViewerText = '';
  treeEl.innerHTML = '';
  viewer.style.display = 'none';
  viewerBody.textContent = '';
  if (blobUrl) {
    URL.revokeObjectURL(blobUrl);
    blobUrl = null;
  }
  if (!currentJobId) {
    treeEl.innerHTML = EMPTY_STATE;
    return;
  }
  try {
    const tree = await pdf2skill.listOutputTree(currentJobId);
    if (!tree.children || tree.children.length === 0) {
      treeEl.innerHTML = `
        <div class="outputs-empty">
          <div class="empty-icon"><i class="ph ph-folder-open"></i></div>
          <div class="empty-title">暂无输出</div>
          <div class="empty-desc">该任务还没有输出文件</div>
        </div>`;
      return;
    }
    renderTree(tree, treeEl, '');
  } catch (e) {
    const info = errInfoOf(e);
    treeEl.innerHTML = `<div class="outputs-empty"><div class="empty-icon"><i class="ph ph-warning"></i></div><div class="empty-title">读取失败</div><div class="empty-desc">${escapeHtml(info.message)}</div></div>`;
  }
}

// ── File preview ──────────────────────────────────────────────────

async function previewFile(path: string, size?: number): Promise<void> {
  const viewer = $('file-viewer');
  const viewerPath = $('viewer-path');
  const viewerMeta = $('viewer-meta');
  const viewerBody = $('viewer-body');
  const copyBtn = $('btn-viewer-copy') as HTMLButtonElement;
  const jobId = currentJobId;
  if (!jobId) return;
  try {
    const file = await pdf2skill.readOutputFile(jobId, path);
    if (jobId !== currentJobId) return;
    viewer.style.display = 'block';
    viewerPath.textContent = path;
    viewerMeta.textContent = size != null ? fmtBytes(size) : '';
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl);
      blobUrl = null;
    }
    if (file.type === 'text') {
      lastViewerText = file.content;
      copyBtn.style.display = '';
      viewerBody.textContent = file.content;
    } else if (file.type === 'image') {
      lastViewerText = '';
      copyBtn.style.display = 'none';
      blobUrl = URL.createObjectURL(file.blob);
      viewerBody.innerHTML = `<img src="${blobUrl}" class="viewer-image" alt="${escapeHtml(path)}">`;
    } else {
      lastViewerText = '';
      copyBtn.style.display = 'none';
      viewerBody.textContent = `(二进制文件，${fmtBytes(file.size)})`;
      viewerMeta.textContent = fmtBytes(file.size);
    }
  } catch (e) {
    const info = errInfoOf(e);
    lastViewerText = '';
    copyBtn.style.display = 'none';
    viewer.style.display = 'block';
    viewerPath.textContent = path;
    viewerMeta.textContent = '读取失败';
    viewerBody.textContent = 'Error: ' + info.message;
  }
}

// ── Zip download / delete ─────────────────────────────────────────

async function downloadZip(): Promise<void> {
  if (!currentJobId || exporting) return;
  exporting = true;
  updateJobActions();
  try {
    const blob = await pdf2skill.exportZip(currentJobId);
    triggerBlobDownload(blob, `${currentJobId}.zip`);
    showToast('整包 zip 已生成，正在下载');
  } catch (e) {
    const info = errInfoOf(e);
    showToast('下载失败: ' + info.message + (info.advice ? '：' + info.advice : ''), 'error');
  } finally {
    exporting = false;
    updateJobActions();
  }
}

async function downloadSkillZip(): Promise<void> {
  if (!currentJobId || exporting) return;
  exporting = true;
  updateJobActions();
  try {
    const { blob, skillName } = await pdf2skill.exportSkillZip(currentJobId);
    triggerBlobDownload(blob, `${skillName}.zip`);
    showToast(`Skill zip 已生成：${skillName}.zip`);
  } catch (e) {
    const info = errInfoOf(e);
    showToast('下载失败: ' + info.message + (info.advice ? '：' + info.advice : ''), 'error');
  } finally {
    exporting = false;
    updateJobActions();
  }
}

async function downloadMergedPdf(): Promise<void> {
  if (!currentJobId || exporting) return;
  exporting = true;
  updateJobActions();
  try {
    const { blob, filename } = await pdf2skill.exportMergedPdf(currentJobId);
    triggerBlobDownload(blob, filename);
    showToast(`已开始下载合并 PDF：${filename}`);
  } catch (e) {
    const info = errInfoOf(e);
    showToast('下载失败: ' + info.message + (info.advice ? '：' + info.advice : ''), 'error');
  } finally {
    exporting = false;
    updateJobActions();
  }
}

async function deleteJob(): Promise<void> {
  if (!currentJobId) {
    showToast('请先选择任务', 'warn');
    return;
  }
  if (!confirm(`确定删除任务 '${currentJobId}'？其全部输出与 checkpoint 将从浏览器存储中移除。`)) return;
  try {
    await pdf2skill.deleteJob(currentJobId);
    currentJobId = '';
    showToast('任务已删除');
    await refreshJobList();
    await loadTree();
    await updateStorageUsage();
    $('file-viewer').style.display = 'none';
    updateJobActions();
  } catch (e) {
    const info = errInfoOf(e);
    showToast('删除失败: ' + info.message, 'error');
  }
}

// ── Wire up ───────────────────────────────────────────────────────

export function setupOutputsTab(
  sdkInstance: Pdf2Skill,
  options: OutputsTabOptions = {},
): void {
  pdf2skill = sdkInstance;
  outputsOptions = options;
  ($('job-select') as HTMLSelectElement).addEventListener('change', (e) => {
    currentJobId = (e.target as HTMLSelectElement).value;
    updateJobActions();
    void loadTree();
  });
  $('btn-refresh-outputs').addEventListener('click', () => void refreshOutputs());
  $('btn-download-zip').addEventListener('click', () => void downloadZip());
  $('btn-download-skill-zip').addEventListener('click', () => void downloadSkillZip());
  $('btn-download-merged-pdf').addEventListener('click', () => void downloadMergedPdf());
  $('btn-viewer-close').addEventListener('click', () => {
    $('file-viewer').style.display = 'none';
    selectedTreePath = '';
    document.querySelectorAll('.tree-item.is-selected').forEach((el) => el.classList.remove('is-selected'));
  });
  $('btn-viewer-copy').addEventListener('click', () => {
    if (!lastViewerText) return;
    void navigator.clipboard?.writeText(lastViewerText).then(
      () => showToast('已复制文件内容'),
      () => showToast('复制失败，请手动选中复制', 'warn'),
    );
  });
  $('btn-delete-job').addEventListener('click', () => void deleteJob());
  $('btn-resume-job').addEventListener('click', () => {
    if (!currentJobId) {
      showToast('请先选择任务', 'warn');
      return;
    }
    if (!resumableJobIds.has(currentJobId)) {
      showToast('该任务缺少 Stage 1 输入，无法继续；请重新上传原文件', 'warn');
      return;
    }
    outputsOptions.onResume?.(currentJobId);
  });
}

export async function refreshOutputs(): Promise<void> {
  await refreshJobList();
  await loadTree();
  await updateStorageUsage();
}

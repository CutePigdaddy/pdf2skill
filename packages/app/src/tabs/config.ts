import { Pdf2Skill, validateConfig } from '@pdf2skill/sdk';
import type {
  MineruConfig,
  PdfConfig,
  ProviderConfig,
  RoutersConfig,
} from '@pdf2skill/sdk';
import { fetchModels, getKeys, getServerConfig, saveServerConfig, setKey } from '../api/backend';
import type { EnvKeyStatus, KeyStatus } from '../api/backend';
import { enhanceModelInputs } from '../ui/combobox';
import { $, checked, escapeHtml, errInfoOf, setChecked, setVal, showToast, val } from '../ui/dom';
import { enhanceSelects, syncSelect } from '../ui/dropdown';

const STAGES: {
  selId: string;
  stageKey: 'chunking' | 'peeling' | 'skill_engine';
  routerKey: 'chunking' | 'peeling' | 'skillEngine';
  displayId: string;
}[] = [
  { selId: 'chunk-provider', stageKey: 'chunking', routerKey: 'chunking', displayId: 'chunk-model-display' },
  { selId: 'peel-provider', stageKey: 'peeling', routerKey: 'peeling', displayId: 'peel-model-display' },
  { selId: 'skill-provider', stageKey: 'skill_engine', routerKey: 'skillEngine', displayId: 'skill-model-display' },
];
const MODEL_KEYS = ['chunking_model', 'peeling_model', 'skill_engine_model'] as const;
const EFFORT_KEYS = {
  chunking_model: 'chunking_reasoning_effort',
  peeling_model: 'peeling_reasoning_effort',
  skill_engine_model: 'skill_engine_reasoning_effort',
} as const;
const REASONING_KEYS = [
  'chunking_reasoning_effort',
  'peeling_reasoning_effort',
  'skill_engine_reasoning_effort',
] as const;

// OpenAI Chat Completions reasoning_effort presets. Which levels a model
// accepts varies by model/provider; the empty value omits the field.
const EFFORT_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: '默认（不发送）' },
  { value: 'none', label: 'none · 关闭' },
  { value: 'minimal', label: 'minimal · 最少' },
  { value: 'low', label: 'low · 低' },
  { value: 'medium', label: 'medium · 中' },
  { value: 'high', label: 'high · 高' },
  { value: 'xhigh', label: 'xhigh · 很高' },
  { value: 'max', label: 'max · 最高' },
];

function effortOptionsHtml(current: string): string {
  const custom =
    current && !EFFORT_OPTIONS.some((o) => o.value === current)
      ? `<option value="${escapeHtml(current)}" selected>${escapeHtml(current)}（自定义）</option>`
      : '';
  return (
    custom +
    EFFORT_OPTIONS.map(
      (o) =>
        `<option value="${o.value}"${o.value === current ? ' selected' : ''}>${escapeHtml(o.label)}</option>`,
    ).join('')
  );
}

let mineruMode: 'local' | 'remote' = 'local';
const modelCache = new Map<string, string[]>();
const pendingDeletes = new Set<string>();
let keyStatus: Record<string, KeyStatus> = {};
let envKeyStatus: Record<string, EnvKeyStatus> = {};
let keyStatusLoaded = false;

function setConfigDirty(dirty: boolean): void {
  const bar = document.getElementById('config-save-bar');
  const state = document.getElementById('config-dirty-state');
  if (!bar || !state) return;
  bar.classList.toggle('is-dirty', dirty);
  state.textContent = dirty ? '有未保存的更改' : '配置已同步';
}

let pdf2skill: Pdf2Skill;

function sdk(): Pdf2Skill {
  return pdf2skill;
}

/** Server-registered status, or .env status for a browser-only provider. */
function keyStatusFor(name: string): {
  info?: KeyStatus;
  envVar: string;
  registered: boolean;
} {
  const cfg = sdk().getConfig().providers[name];
  const info = keyStatus[name];
  const envVar = info?.api_key_env || cfg?.api_key_env || `${name.toUpperCase()}_API_KEY`;
  if (info) return { info, envVar, registered: true };
  const envInfo = envKeyStatus[envVar];
  return {
    info: envInfo
      ? {
          api_key_env: envVar,
          api_key_set: envInfo.api_key_set,
          api_key_preview: envInfo.api_key_preview,
        }
      : undefined,
    envVar,
    registered: false,
  };
}

function keyBadgeHtml(name: string): string {
  if (!keyStatusLoaded) {
    return '<span class="key-badge key-checking">检查中…</span>';
  }
  const { info, registered } = keyStatusFor(name);
  if (!registered) {
    return info?.api_key_set
      ? `<span class="key-badge key-unsynced" title="Key 已写入本机 .env，但该 Provider 尚未保存到服务端；请先点「保存配置」"><i class="ph ph-warning"></i>已设置（未同步）</span>`
      : `<span class="key-badge key-unsynced" title="该 Provider 尚未保存到服务端；请先点「保存配置」"><i class="ph ph-warning"></i>未同步到服务端</span>`;
  }
  return info?.api_key_set
    ? `<span class="key-badge key-set"><i class="ph ph-check"></i>${escapeHtml(info.api_key_preview || '已设置')}</span>`
    : `<span class="key-badge key-missing"><i class="ph ph-x"></i>未设置 Key</span>`;
}

// ── Error banner ──────────────────────────────────────────────────

function showSaveError(e: unknown): void {
  const info = errInfoOf(e);
  const box = $('config-error');
  box.innerHTML =
    `<div class="error-title"><i class="ph ph-warning"></i>${escapeHtml(info.message)}</div>` +
    (info.advice ? `<div class="error-advice">${escapeHtml(info.advice)}</div>` : '');
  box.classList.add('active');
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function hideSaveError(): void {
  const box = $('config-error');
  box.classList.remove('active');
  box.innerHTML = '';
}

// ── Provider rows ─────────────────────────────────────────────────

function renderProviderRows(): void {
  const container = $('provider-rows');
  const providers = sdk().getConfig().providers;
  container.innerHTML = Object.keys(providers)
    .map((name) => {
      const cfg = providers[name];
      const badge = keyBadgeHtml(name);
      const modelFields = MODEL_KEYS.map((k) => {
        const effortKey = EFFORT_KEYS[k];
        const fieldId = `pf-${escapeHtml(name)}-${k}`;
        return (
          `<div class="pf-field"><label for="${fieldId}">${escapeHtml(k.replace('_model', ''))} 模型</label>` +
          `<input id="${fieldId}" type="text" data-field="${k}" list="dl-${escapeHtml(name)}-${k}" value="${escapeHtml(cfg[k] || '')}" placeholder="未配置">` +
          `<datalist id="dl-${escapeHtml(name)}-${k}"></datalist>` +
          `<label class="pf-sub-label" for="eff-${escapeHtml(name)}-${k}">思考强度</label>` +
          `<select id="eff-${escapeHtml(name)}-${k}" data-field="${effortKey}" title="OpenAI Chat Completions reasoning_effort；不同模型支持的档位不同">` +
          `${effortOptionsHtml(cfg[effortKey] || '')}</select></div>`
        );
      }).join('');
      const baseUrlId = `pf-${escapeHtml(name)}-base-url`;
      const apiKeyEnvId = `pf-${escapeHtml(name)}-api-key-env`;
      return `
    <div class="provider-row" data-provider="${escapeHtml(name)}">
      <div class="provider-head">
        <span class="provider-name">${escapeHtml(name)}</span>
        ${badge}
        <div class="provider-head-actions">
          <button class="btn btn-ghost btn-sm" data-action="models" data-name="${escapeHtml(name)}"><i class="ph ph-list-bullets"></i>获取模型列表</button>
          <button class="btn btn-danger btn-sm" data-action="delete" data-name="${escapeHtml(name)}"><i class="ph ph-trash"></i>删除</button>
        </div>
      </div>
      <div class="provider-fields">
        <div class="pf-field pf-wide"><label for="${baseUrlId}">base_url</label><input id="${baseUrlId}" type="text" data-field="base_url" value="${escapeHtml(cfg.base_url || '')}" placeholder="https://api.example.com/v1"></div>
        <div class="pf-field pf-wide"><label for="${apiKeyEnvId}">API Key 环境变量名</label><input id="${apiKeyEnvId}" type="text" data-field="api_key_env" value="${escapeHtml(cfg.api_key_env || '')}" placeholder="EXAMPLE_API_KEY"></div>
        <div class="pf-models">${modelFields}</div>
      </div>
      <div class="model-error" id="model-error-${escapeHtml(name)}" style="display:none"></div>
    </div>`;
    })
    .join('');

  container.querySelectorAll<HTMLButtonElement>('button[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.name!;
      if (btn.dataset.action === 'models') void fetchModelsFor(name);
      else void deleteProvider(name);
    });
  });

  for (const [name, models] of modelCache) renderDatalists(name, models);
  enhanceModelInputs(container);
  enhanceSelects(container);
}

function renderDatalists(providerName: string, models: string[]): void {
  for (const k of MODEL_KEYS) {
    const dl = document.getElementById(`dl-${providerName}-${k}`);
    if (dl) dl.innerHTML = models.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
  }
}

function providerModel(providerName: string, stageKey: 'chunking' | 'peeling' | 'skill_engine'): string {
  if (!providerName) return '';
  const rowInput = document.querySelector<HTMLInputElement>(
    `.provider-row[data-provider="${providerName}"] input[data-field="${stageKey}_model"]`,
  );
  if (rowInput && rowInput.value.trim() !== '') return rowInput.value.trim();
  const key = `${stageKey}_model` as const;
  return sdk().getConfig().providers[providerName]?.[key] || '';
}

function updateStageDisplay(
  s: (typeof STAGES)[number],
): void {
  const p = (document.getElementById(s.selId) as HTMLSelectElement).value;
  $(s.displayId).textContent = providerModel(p, s.stageKey) || '未配置模型';
}

// ── Model list fetch ──────────────────────────────────────────────

async function fetchModelsFor(providerName: string): Promise<void> {
  const row = document.querySelector(`.provider-row[data-provider="${providerName}"]`);
  if (!row) return;
  const btn = row.querySelector<HTMLButtonElement>('.provider-head-actions .btn-ghost');
  const errBox = document.getElementById(`model-error-${providerName}`);
  if (!btn) return;

  btn.classList.add('loading');
  btn.disabled = true;
  if (errBox) errBox.style.display = 'none';

  try {
    const data = await fetchModels(providerName);
    if (!data.ok) {
      const info = data.error!;
      if (errBox) {
        errBox.innerHTML =
          `<div class="model-error-title">${escapeHtml(info.message)}</div>` +
          (info.advice ? `<div class="model-error-advice">${escapeHtml(info.advice)}</div>` : '');
        errBox.style.display = 'block';
      }
      return;
    }
    modelCache.set(providerName, data.models || []);
    renderDatalists(providerName, data.models || []);
    showToast(`已获取 ${data.count} 个模型`);
  } catch (e) {
    const info = errInfoOf(e);
    if (errBox) {
      errBox.innerHTML =
        `<div class="model-error-title">${escapeHtml(info.message)}</div>` +
        (info.advice ? `<div class="model-error-advice">${escapeHtml(info.advice)}</div>` : '');
      errBox.style.display = 'block';
    }
  } finally {
    btn.classList.remove('loading');
    btn.disabled = false;
  }
}

// ── Provider add / delete ─────────────────────────────────────────

function showFormError(msg: string): void {
  const el = $('new-provider-error');
  el.textContent = msg;
  el.classList.add('active');
}

function hideAddProviderForm(): void {
  $('provider-form').classList.remove('active');
  $('btn-add-provider').style.display = '';
  for (const id of [
    'new-provider-name',
    'new-provider-env',
    'new-provider-base-url',
    'new-provider-chunking',
    'new-provider-peeling',
    'new-provider-skill',
  ]) {
    setVal(id, '');
  }
  $('new-provider-error').classList.remove('active');
}

async function saveNewProvider(): Promise<void> {
  hideSaveError();
  const name = val('new-provider-name').trim();
  const envVar = val('new-provider-env').trim();
  const base = val('new-provider-base-url').trim();

  if (name in sdk().getConfig().providers) {
    return showFormError(`Provider '${name}' 已存在，可直接在下方编辑`);
  }
  const candidate: ProviderConfig = {
    base_url: base,
    api_key_env: envVar,
    chunking_model: val('new-provider-chunking').trim(),
    peeling_model: val('new-provider-peeling').trim(),
    skill_engine_model: val('new-provider-skill').trim(),
  };
  // Validate the single candidate with the same rules the backend applies.
  const issues = validateConfig({
    ...sdk().getConfig(),
    providers: { [name]: candidate },
    routers: { chunking: '', peeling: '', skillEngine: '' },
  });
  if (issues.length > 0) {
    return showFormError(`${issues[0].message}：${issues[0].advice}`);
  }

  const cfg = sdk().getConfig();
  cfg.providers[name] = candidate;
  pendingDeletes.delete(name);
  sdk().configure({ providers: cfg.providers });
  hideAddProviderForm();
  await loadConfigUI();
  setConfigDirty(true);
  showToast('Provider 已添加（点「保存配置」写入服务端）');
}

async function deleteProvider(name: string): Promise<void> {
  if (!confirm(`确定删除 Provider '${name}'？删除后不可恢复。`)) return;
  const cfg = sdk().getConfig();
  if (Object.keys(cfg.providers).length <= 1) {
    return showSaveError({
      errInfo: { code: 'LAST_PROVIDER', message: `无法删除最后一个 Provider '${name}'`, advice: '至少保留一个 Provider' },
    });
  }
  for (const [stage, p] of Object.entries(cfg.routers)) {
    if (p === name) {
      return showSaveError({
        errInfo: {
          code: 'PROVIDER_IN_USE',
          message: `Provider '${name}' 正被阶段 ${stage} 使用，无法删除`,
          advice: '请先在阶段卡片中将对应阶段切换到其他 Provider',
        },
      });
    }
  }
  delete cfg.providers[name];
  pendingDeletes.add(name);
  sdk().configure({ providers: cfg.providers });
  await loadConfigUI();
  setConfigDirty(true);
  showToast(`已删除 Provider ${name}（点「保存配置」写入服务端）`);
}

// ── MinerU mode ───────────────────────────────────────────────────

function setMinerUMode(mode: 'local' | 'remote'): void {
  const changed = mineruMode !== mode;
  mineruMode = mode;
  $('mode-local').classList.toggle('active', mode === 'local');
  $('mode-remote').classList.toggle('active', mode === 'remote');
  $('mineru-local').classList.toggle('active', mode === 'local');
  $('mineru-remote').classList.toggle('active', mode === 'remote');
  if (changed) setConfigDirty(true);
}

// ── Load / save ───────────────────────────────────────────────────

export async function loadConfigUI(): Promise<void> {
  const cfg = sdk().getConfig();

  // Stage routing selects
  for (const s of STAGES) {
    const sel = document.getElementById(s.selId) as HTMLSelectElement;
    sel.innerHTML = Object.keys(cfg.providers)
      .map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`)
      .join('');
    const routed = cfg.routers[s.routerKey];
    sel.value = routed && cfg.providers[routed] ? routed : (sel.options.length ? (sel.options[0] as HTMLOptionElement).value : '');
    sel.onchange = () => updateStageDisplay(s);
    updateStageDisplay(s);
  }

  // PDF params
  setVal('request-interval', String(cfg.pdf.request_interval));
  setVal('pdf-page-limit', String(cfg.pdf.page_limit));
  setVal('pdf-merge-threshold', String(cfg.pdf.chunk_merge_threshold));
  setVal('pdf-min-threshold', String(cfg.pdf.chunk_min_threshold));

  // MinerU config
  setMinerUMode(cfg.mineru.api_mode);
  setVal('mu-local-url', cfg.mineru.local.base_url);
  setVal('mu-local-backend', cfg.mineru.local.backend);
  setVal('mu-local-parse', cfg.mineru.local.parse_method);
  setChecked('mu-local-formula', cfg.mineru.local.formula_enable);
  setChecked('mu-local-table', cfg.mineru.local.table_enable);
  setVal('mu-remote-model', cfg.mineru.remote.model_version);
  setVal('mu-remote-pages', cfg.mineru.remote.page_ranges);
  setChecked('mu-remote-ocr', cfg.mineru.remote.is_ocr);
  setChecked('mu-remote-formula', cfg.mineru.remote.enable_formula);
  setChecked('mu-remote-table', cfg.mineru.remote.enable_table);
  setVal('mu-language', cfg.mineru.language);
  setVal('mu-language-remote', cfg.mineru.language);

  renderProviderRows();
  // Reflect programmatically-set values on the themed dropdown triggers.
  document.querySelectorAll<HTMLSelectElement>('select').forEach(syncSelect);
  setConfigDirty(false);
  await loadKeyStatus();
}

async function loadKeyStatus(): Promise<void> {
  try {
    const data = await getKeys();
    keyStatus = data.providers || {};
    envKeyStatus = data.env_keys || {};
    keyStatusLoaded = true;

    // MinerU key badge
    const muKeyBadge = $('mu-key-badge');
    if (data.mineru?.api_key_set) {
      muKeyBadge.className = 'key-badge key-set';
      muKeyBadge.innerHTML = `<i class="ph ph-check"></i>${escapeHtml(data.mineru.api_key_preview || '已设置')}`;
    } else {
      muKeyBadge.className = 'key-badge key-missing';
      muKeyBadge.innerHTML = '<i class="ph ph-x"></i>未设置';
    }

    // API keys section
    const section = $('apikey-section');
    section.innerHTML = '';
    const cfg = sdk().getConfig();
    for (const name of Object.keys(cfg.providers)) {
      const { info, envVar, registered } = keyStatusFor(name);
      const set = !!info?.api_key_set;
      const preview = info?.api_key_preview || '';
      const badge = !registered
        ? set
          ? '<span class="key-badge key-unsynced"><i class="ph ph-warning"></i>已设置（未同步）</span>'
          : '<span class="key-badge key-unsynced"><i class="ph ph-warning"></i>未同步到服务端</span>'
        : set
          ? `<span class="key-badge key-set"><i class="ph ph-check"></i>${escapeHtml(preview || '已设置')}</span>`
          : '<span class="key-badge key-missing"><i class="ph ph-x"></i>未设置</span>';
      const row = document.createElement('div');
      row.className = 'key-row';
      row.innerHTML =
        `<strong>${escapeHtml(name)}</strong>` +
        badge +
        `<input type="password" placeholder="输入 ${escapeHtml(envVar)}" style="max-width:240px">` +
        '<button class="btn btn-sm btn-primary">设置</button>' +
        (registered ? '' : '<span class="key-row-hint">先点「保存配置」把 Provider 注册到服务端</span>');
      const input = row.querySelector('input')!;
      const submit = () => void applySetKey(envVar, input, name);
      row.querySelector('button')!.addEventListener('click', submit);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submit();
        }
      });
      section.appendChild(row);
    }
    renderProviderRows();
  } catch {
    // Backend offline: keys section shows a hint.
    $('apikey-section').innerHTML =
      '<div class="key-row"><span class="key-badge key-missing"><i class="ph ph-x"></i>代理后端未连接：Key 状态不可用</span></div>';
  }
}

async function applySetKey(
  envVar: string,
  input: HTMLInputElement,
  providerName?: string,
): Promise<void> {
  const value = input.value.trim();
  if (!value) {
    showToast('请先输入 API Key', 'error');
    input.focus();
    return;
  }
  try {
    const res = await setKey(envVar, value);
    input.value = '';
    modelCache.clear();
    await loadKeyStatus();
    if (providerName && !keyStatus[providerName]) {
      showToast('Key 已写入 .env；该 Provider 尚未保存到服务端，请先点「保存配置」', 'error');
    } else if (res.persisted === false) {
      showToast('Key 已生效，但未能写入 .env，重启后会丢失', 'error');
    } else {
      showToast('Key 已写入 .env 并生效');
    }
  } catch (e) {
    showSaveError(e);
  }
}

function gatherProvidersFromUI(): Record<string, Record<string, string>> {
  const providers: Record<string, Record<string, string>> = {};
  document.querySelectorAll<HTMLElement>('.provider-row').forEach((row) => {
    const name = row.dataset.provider!;
    providers[name] = {};
    row
      .querySelectorAll<HTMLInputElement | HTMLSelectElement>('input[data-field], select[data-field]')
      .forEach((inp) => {
        providers[name][inp.dataset.field!] = inp.value.trim();
      });
  });
  return providers;
}

/** Scraped UI fields / server payloads are all-strings; lift to a typed config. */
function toProviderConfig(fields: Record<string, string>): ProviderConfig {
  const cfg: ProviderConfig = {
    base_url: fields.base_url || '',
    api_key_env: fields.api_key_env || '',
  };
  for (const k of [...MODEL_KEYS, ...REASONING_KEYS]) {
    if (k in fields) cfg[k] = fields[k];
  }
  return cfg;
}

function toProviderConfigMap(all: Record<string, Record<string, string>>): Record<string, ProviderConfig> {
  const out: Record<string, ProviderConfig> = {};
  for (const [name, fields] of Object.entries(all)) out[name] = toProviderConfig(fields);
  return out;
}

function gatherRouters(): RoutersConfig {
  return {
    chunking: (document.getElementById('chunk-provider') as HTMLSelectElement).value,
    peeling: (document.getElementById('peel-provider') as HTMLSelectElement).value,
    skillEngine: (document.getElementById('skill-provider') as HTMLSelectElement).value,
  };
}

function gatherPdf(base: PdfConfig): PdfConfig {
  return {
    ...base,
    request_interval: parseFloat(val('request-interval')) || 0.3,
    page_limit: parseInt(val('pdf-page-limit'), 10) || 200,
    chunk_merge_threshold: parseInt(val('pdf-merge-threshold'), 10) || 5000,
    chunk_min_threshold: parseInt(val('pdf-min-threshold'), 10) || 1000,
  };
}

function gatherMineru(base: MineruConfig): MineruConfig {
  return {
    api_mode: mineruMode,
    language: mineruMode === 'local' ? val('mu-language') : val('mu-language-remote'),
    local: {
      ...base.local,
      base_url: val('mu-local-url'),
      backend: val('mu-local-backend'),
      parse_method: val('mu-local-parse'),
      formula_enable: checked('mu-local-formula'),
      table_enable: checked('mu-local-table'),
    },
    remote: {
      ...base.remote,
      model_version: val('mu-remote-model'),
      page_ranges: val('mu-remote-pages'),
      is_ocr: checked('mu-remote-ocr'),
      enable_formula: checked('mu-remote-formula'),
      enable_table: checked('mu-remote-table'),
    },
  };
}

export async function saveConfigUI(): Promise<boolean> {
  hideSaveError();

  const cfg = sdk().getConfig();
  const providers = toProviderConfigMap(gatherProvidersFromUI());
  const routers = gatherRouters();
  const pdf = gatherPdf(cfg.pdf);
  const mineru = gatherMineru(cfg.mineru);

  cfg.providers = providers;
  cfg.routers = routers;
  cfg.pdf = pdf;
  cfg.mineru = mineru;

  const issues = validateConfig(cfg);
  if (issues.length > 0) {
    showSaveError({ errInfo: issues[0] });
    return false;
  }

  // Browser-local persistence stays available when the proxy is offline;
  // server persistence is attempted on every save.
  sdk().configure(cfg);
  let serverSaved = false;
  try {
    const deletes = [...pendingDeletes].filter((name) => !(name in providers));
    await saveServerConfig(providers, routers, pdf, mineru, deletes);
    deletes.forEach((name) => pendingDeletes.delete(name));
    serverSaved = true;
    showToast('配置已保存（浏览器 + 服务端）');
  } catch (e) {
    const info = errInfoOf(e);
    showToast(`已保存至浏览器，服务端未同步：${info.message}`, 'error');
  }
  if (serverSaved) {
    await loadConfigUI();
  } else {
    setConfigDirty(true);
  }
  return true;
}

function routersFromServer(routers: Record<string, string>): RoutersConfig {
  return {
    chunking: routers?.chunking || routers?.chunking_provider || '',
    peeling: routers?.peeling || routers?.peeling_provider || '',
    skillEngine: routers?.skillEngine || routers?.skill_engine_provider || '',
  };
}

/** Fresh browser/origin: adopt the server config instead of showing defaults. */
export async function hydrateConfigFromServer(): Promise<void> {
  if (Object.keys(sdk().getConfig().providers).length > 0) return;
  try {
    const data = await getServerConfig();
    if (!data.ok || !data.providers || Object.keys(data.providers).length === 0) return;
    sdk().configure({
      providers: data.providers,
      routers: routersFromServer(data.routers),
      pdf: data.pdf,
      mineru: data.mineru,
    });
  } catch {
    // Proxy offline: keep local defaults; the import button retries later.
  }
}

async function importFromServer(): Promise<void> {
  hideSaveError();
  try {
    const data = await getServerConfig();
    if (!data.ok || !data.providers || Object.keys(data.providers).length === 0) {
      showSaveError({
        errInfo: { code: 'NO_PROVIDER', message: '服务端 settings.yaml 中没有 Provider', advice: '请先在服务端配置 llm.providers' },
      });
      return;
    }
    sdk().configure({
      providers: data.providers,
      routers: routersFromServer(data.routers),
      pdf: data.pdf,
      mineru: data.mineru,
    });
    pendingDeletes.clear();
    await loadConfigUI();
    showToast(`已从服务端导入 ${Object.keys(data.providers).length} 个 Provider 与全部参数`);
  } catch (e) {
    showSaveError(e);
  }
}

// ── Wire up ───────────────────────────────────────────────────────

export function setupConfigTab(sdkInstance: Pdf2Skill): void {
  pdf2skill = sdkInstance;
  $('btn-add-provider').addEventListener('click', () => {
    $('provider-form').classList.add('active');
    $('btn-add-provider').style.display = 'none';
    $('new-provider-name').focus();
  });
  $('btn-cancel-new-provider').addEventListener('click', hideAddProviderForm);
  $('btn-save-new-provider').addEventListener('click', () => void saveNewProvider());
  $('btn-import-providers').addEventListener('click', () => void importFromServer());
  $('mode-local').addEventListener('click', () => setMinerUMode('local'));
  $('mode-remote').addEventListener('click', () => setMinerUMode('remote'));
  const mineruKeyInput = $('mu-api-key') as HTMLInputElement;
  const submitMineruKey = () => void applySetKey('MINERU_API_KEY', mineruKeyInput);
  $('btn-set-mu-key').addEventListener('click', submitMineruKey);
  mineruKeyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitMineruKey();
    }
  });
  $('btn-save-config-sticky')?.addEventListener('click', () => void saveConfigUI());
  const configPanel = $('panel-config');
  const markDirty = (e: Event) => {
    const target = e.target as HTMLElement | null;
    if (
      !target ||
      target.id === 'mu-api-key' ||
      target.closest('#apikey-section') ||
      target.closest('#provider-form')
    ) {
      return;
    }
    setConfigDirty(true);
  };
  configPanel.addEventListener('input', markDirty);
  configPanel.addEventListener('change', markDirty);
}

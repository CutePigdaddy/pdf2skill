<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-lockup-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-lockup.svg" />
  <img alt="pdf2skill" src="docs/assets/logo-lockup.svg" width="320" />
</picture>

**将 PDF 教材、技术手册、行业规范与论文集自动提炼为结构化知识索引与可复用 AI Skill 库**

[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-1e40af?style=flat-square&logo=python&logoColor=white)](https://www.python.org/)
[![Node.js 18+](https://img.shields.io/badge/Node.js-18%2B-111315?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![OpenAI Compatible](https://img.shields.io/badge/LLM-OpenAI%20Compatible-3b82f6?style=flat-square)](https://platform.openai.com/docs/api-reference/chat)
[![License: MIT](https://img.shields.io/badge/License-MIT-1c542d?style=flat-square)](LICENSE)

[核心特性](#核心特性) · [快速启动](#快速启动) · [Web 工作台](#web-工作台说明) · [CLI 使用](#cli-使用) · [原理与流水线](#pdf-如何变成-skill) · [TypeScript SDK](#纯前端模式sdk--演示界面) · [配置指南](#配置)

</div>

---

## 为什么选择 pdf2skill

把整本几百页的教材、芯片手册或行业规范直接塞给 LLM，往往会遇到**上下文溢出、公式表格损坏、章节逻辑被硬截断、检索召回失真**等问题。

`pdf2skill` 通过四阶段确定性流水线，把静态 PDF 转化为 AI Agent 可直接按需查阅的技能包（`SKILL.md` 主索引 + `references/` 语义分块文件 + 完整图表资源）：

- **保真解析**：基于 MinerU 保留标题层级、LaTeX 公式、表格、代码块与图片。
- **结构感知切分**：不按固定字数暴力截断，而是先看全文目录树做章级规划，再递归剥离（TOC Peeling）超限大块，自动保护习题集、定理证明、代码块等不可分割单元。
- **即装即用**：一键导出标准 Skill ZIP（`SKILL.md` + `references/`），可直接挂载到支持 Agent Skills 的工作流中使用。

---

## 核心特性

- **双引擎 PDF 解析（MinerU）**：支持官方 Remote API（含超页自动拆分与批量轮询）与自部署 Local Gradio 双模式；支持直接导入 Markdown 跳过 Stage 1。
- **多 PDF 打包输入（Multi-PDF Bundle）**：Web 工作台与 SDK 支持一次上传多份 PDF 并自定义顺序，逐份解析后按 `# <文件名>` 边界拼接为统一 `full.md`（支持按源 PDF 粒度的 Stage 1 断点续跑），同时独立生成 `merged.pdf` 供单独下载（见 [ADR-0001](docs/adr/0001-per-pdf-parsing-with-separate-merged-pdf.md)）。
- **语义分块 + 递归 TOC 剥离**：Stage 2 仅用标题树规划章级切分；Stage 3 对超限块递归提取子标题锚点并用 Levenshtein 模糊匹配定位，直至每个叶子块控制在 token 阈值内。
- **细粒度断点续传与防污染指纹**：Stage 2/3/4 独立 checkpoint；输入按类型、文件名（及多文件顺序）与 SHA-256 绑定，输入变更拒绝误用旧产物；Stage 3 按子树哈希缓存 `peeling_cache/`，局部重跑不重复消耗 Token。
- **OpenAI 兼容多阶段路由**：所有 LLM 请求走 OpenAI Chat Completions 格式，Chunking / Peeling / Skill Engine 三个阶段可独立配置不同 Provider、模型与思考强度（`reasoning_effort`）。
- **纯前端流水线 + 蓝图工作台**：提供 `@pdf2skill/sdk`（浏览器 OPFS 存储、断点续传、双 ZIP / `merged.pdf` 导出）与 Swiss Blueprint Slate 风格 Web 工作台；后端瘦身为纯代理，API Key 仅存于服务端 `.env`，绝不进入浏览器。

---

## Pipeline 概览

```text
PDF / Multi-PDF / Markdown
      │
      ▼  Stage 1 (MinerU: Remote 批量轮询 / Local Gradio)
full.md + images/  (+ merged.pdf)
      │
      ▼  Stage 2 (LLM Chunking — 仅看标题树做章级规划)    ✓ checkpoint
full_chunks_original/
      │
      ▼  Stage 3 (LLM Peeling — 递归 TOC 剥离 + 子树缓存)  ✓ checkpoint
full_chunks/ (chunks/ + chunks_index.json + tree.json)
      │
      ▼  Stage 4 (Skill Engine — 概览 / 标签 / 命名)       ✓ per-chunk checkpoint
generated_skills/ (SKILL.md + references/)
```

> 每一阶段的详细算法、数据结构与断点行为见下文「[PDF 如何变成 Skill](#pdf-如何变成-skill)」。

---

## 快速启动

第一次使用建议选 **Web 工作台**：配置、多文件上传、实时日志、断点续跑与产物导出都在浏览器里完成。适合批处理或无 Node.js 环境时使用 **CLI**。两种方式共用同一套 Python 依赖，以下命令均在项目根目录执行。

### 0. 安装 Python 依赖（通用）

需要 **Python 3.10+**。

```bash
python -m venv venv

# Windows
venv\Scripts\activate
# Linux / macOS
source venv/bin/activate

python -m pip install -r requirements.txt
```

### 方式 A：Web 工作台（推荐）

额外需要 **Node.js 18+**。工作台包含 **教程 / 配置 / 运行 / 输出** 四个页面。

```bash
npm install
npm run build            # 构建 @pdf2skill/sdk 与 Web 工作台（首次和改前端代码后执行）
python frontend/server.py
```

浏览器打开 **http://localhost:8501**，按步骤完成首次配置：

1. **配置 → Provider 管理**：确认或新增 Provider，填写 `base_url`、三阶段模型与可选思考强度。
2. **配置 → API Keys**：填入 LLM Key 后点击该行的「设置」；使用 MinerU Remote 模式时再填入 `MINERU_API_KEY`。Key 会写入服务端 `.env` 并立即生效，重启后保留，不会保存在浏览器。
3. **保存配置**：将 Provider、路由、PDF 与 MinerU 参数同步写入 `config/settings.yaml`。
4. **运行**：上传单个 PDF、多个 PDF（支持拖拽排序）或 Markdown 文件，点击「开始运行」；完成后在「输出」页预览或导出 **Skill ZIP** / **整包 ZIP** / **`merged.pdf`**。

> - 使用自部署 MinerU 时，在配置页切换到「本地模式」并填写 Gradio 地址，无需 `MINERU_API_KEY`。
> - 若页面提示「代理后端未连接」，请确认通过 `python frontend/server.py` 启动（同时托管静态资源与 `/api/*`），而非普通静态服务器。

### 方式 B：CLI（纯 Python，适合批处理）

```bash
python main.py "path/to/book.pdf"
```

首次运行会自动进入引导向导，按提示配置 Provider、模型、MinerU 和 Key（写入 `.env`）。也可手动配置：

```bash
cp .env.example .env
# 编辑 .env，至少填写一个 LLM Provider Key；remote MinerU 还需 MINERU_API_KEY
```

输出默认写入 `--output` 指定目录（默认 `outputs/`；交互式入口 `run_test.py` 默认写入 `outputs/<文件名>/`）。常用续跑命令：

```bash
python main.py "path/to/book.pdf" --from-stage llm_chunking  # 保留 Stage 1，重跑分块并复用未变子树缓存
python main.py "path/to/book.pdf" --restart                  # 清空断点与缓存，从头运行
```

### 首次启动排错清单

| 现象 | 排查方式 |
|------|----------|
| 打不开 `8501` 端口 | 确认 `python frontend/server.py` 仍在运行，且 `8501` 未被占用 |
| 提示「代理后端未连接」 | 正式使用请运行 `python frontend/server.py`；仅开发热更新时才分开运行 `proxy_server.py` + `npm run dev:app` |
| 报错 `NO_API_KEY` | 到「配置 → API Keys」设置对应 Provider Key；Remote MinerU 需额外设置 `MINERU_API_KEY` |
| 报错 `LLM_CONTENT_FILTER` | 上游内容安全过滤拒绝该请求（重试无效）：切换该阶段的 Provider/模型，或检查当前文档/章节内容后重试 |
| 保存配置报 `MISSING_STAGE_MODEL` | 被路由到的 Provider 缺少该阶段的模型（如 `chunking_model`）：在 Provider 配置中补齐模型后再保存 |
| 反向代理或更换域名被拒绝 | 启动前通过环境变量 `PDF2SKILL_ALLOWED_HOSTS` 追加允许的 Host（防 DNS Rebinding） |

---

## Web 工作台说明

Web 工作台采用 **Swiss Blueprint Slate** 工程蓝图界面，由 `frontend/server.py` 单入口同时托管构建产物与 `/api/*` 代理：

- **安全边界**：API Key 仅保存在服务端 `.env`，浏览器请求只携带 Provider 名称，Key 绝不暴露给前端。
- **配置双向同步**：「配置」页参数保存在浏览器 `localStorage`，点「保存配置」写入服务端 `config/settings.yaml`；换浏览器或新 origin 打开时会自动从服务端恢复，也可手动「从服务端导入」。
- **多 PDF 打包与排序**：「运行」页支持单 PDF、多 PDF 队列（支持排序、移除、单独校验）与 Markdown 输入；多 PDF 模式下逐份经 MinerU 批量轮询解析，并独立生成可下载的 `merged.pdf`（不打入 ZIP 避免体积膨胀）。
- **OPFS 断点续跑**：任务保存在浏览器 OPFS（按 origin 隔离），已完成 Stage 1 的任务可在「运行」或「输出」页直接继续，无需重新上传原文件。
- **CLI 任务桥接**：「运行」页支持「从磁盘导入任务」——通过 `GET /api/jobs` 与 `GET /api/jobs/{id}/bundle` 将服务端 `outputs/` 中的 checkpoint、`full.md`、图片与产物导入浏览器 OPFS 后继续运行。
- **双模式日志**：「运行」页默认展示阶段与关键状态（带时间戳与级别）；勾选「详细」可查看逐 chunk、锚点匹配与缓存命中日志（最多保留 500 行）。

### 前端开发模式（热更新）

```bash
# 终端 1：启动瘦代理后端（默认 8502）
python frontend/proxy_server.py

# 终端 2：启动 Vite 开发服务器（默认 5173）
npm run dev:app
```

---

## CLI 使用

```bash
# 交互式选择文件与参数
python run_test.py

# 直接处理单个 PDF
python main.py "path/to/book.pdf"
python main.py "path/to/book.pdf" --output outputs/my-book

# 仅运行首次配置向导
python main.py --setup
```

### 断点续传参数

```bash
# 从 Stage 2 重新开始（保留 Stage 1 的 full.md 与 peeling_cache/）
python main.py "path/to/book.pdf" --from-stage llm_chunking

# 从 Stage 3 重新开始（保留 Stage 2 的 base chunks，仅补齐未完成子树）
python main.py "path/to/book.pdf" --from-stage tree_merging

# 清除全部 checkpoint 与缓存，从头运行
python main.py "path/to/book.pdf" --restart
```

`--from-stage` 可选值：`pdf_conversion`、`llm_chunking`、`tree_merging`。

- 所有续跑均会校验输入的 `kind`、文件名与内容 SHA-256；输入变化时必须显式 `--restart`，防止污染已有产物。
- 缺少输入指纹的旧版任务也会提示先 `--restart`。

---

## PDF 如何变成 Skill

一句话概括：**PDF 先由 MinerU 转为带标题层级的 Markdown，再由 LLM 按章节切出 base chunks，然后递归剥离为叶子 chunk 树，最后为每个叶子打标签并汇总成 `SKILL.md` 与 `references/`。**

```text
book.pdf (或 multi-PDF bundle)
  │  Stage 1  MinerU：PDF → Markdown（公式 / 表格 / 图片保留；多 PDF 额外生成 merged.pdf）
  ▼
full.md + images/
  │  Stage 2  LLM 仅看标题树，规划章级切分行号
  ▼
full_chunks_original/           # 3~6 个 base chunks（按行号切分，TOC 标记为 atomic）
  │  Stage 3  超限 base chunk 递归定位子标题锚点（精确 + Levenshtein 模糊匹配）
  ▼
full_chunks/
  ├── chunks/chunk_0001.md …    # 最终叶子 chunk
  ├── chunks_index.json         # 文件、标题、token 估算
  └── tree.json                 # 完整父子层级树
  │  Stage 4  生成书级概览、逐叶子打标签、生成技能名与主索引
  ▼
generated_skills/
  ├── SKILL.md                  # name + description + Overview + Reference Guide
  └── references/
      ├── chunk_0001.md …       # 带 frontmatter 的叶子引用文件
      └── images/               # 保留的图片资源
```

### Stage 1：PDF → Markdown

MinerU 将复杂版式 PDF 还原为 Markdown，保留 `#` 标题层级、公式、表格、代码块与 `images/` 引用：

- **Remote 模式**：检测页数，超 `page_limit` 时按 `min(page_limit, 200)` 页拆为 `splits/*_partNN.pdf`，申请签名上传地址、上传并批量轮询结果（约 10 秒一次，最长 30 分钟），下载解压后用 `---` 与 `# Part N` 拼接为统一 `full.md`。
- **Local 模式**：直接调用自部署 MinerU Gradio 服务，不分页拆分。
- **多 PDF 模式（Web / SDK）**：逐份解析各 Source PDF，按用户顺序以 `# <文件名去后缀>` 拼接为 `full.md` 并处理图片重名冲突；同时在任务开始时独立合并生成 `merged.pdf` 供单独下载（合并失败仅记录警告，不阻塞主流程）。
- **Markdown 模式（Web / SDK）**：直接写入 `input.md` 并标记 Stage 1 完成。

### Stage 2：Markdown → base chunks

不向 LLM 发送全文，而是先在本地提取 Markdown 标题树与行号，让 LLM 返回 `chapter_splits` 与 `toc_range`：

- 按章节/逻辑边界切出通常 3~6 个 base chunks，写入 `full_chunks_original/` 与 checkpoint。
- `toc_range` 内的目录块自动标记 `is_atomic`，避免被拆碎。
- LLM 失败重试一次；仍失败则退化为每约 2000 行均匀切分（退化结果**不写 Stage 2 checkpoint**，下次运行会重新尝试 LLM 规划）。

### Stage 3：base chunk → 叶子 chunk 树（Peeling）

对每个 chunk 递归执行：

1. 加权估算 token（CJK 约 1 token/字，其他字符约 4 字符/token）。
2. 不超过 `chunk_max_tokens`（默认 `10,000`）或已标记 `atomic`（如 TOC、习题集、完整证明、代码块）→ 直接作为叶子。
3. 超过阈值 → 取前 40,000 字符请 LLM 给出 2~5 个切分锚点（约 30 字符/段）或判定 `is_atomic`。
4. 原文先精确匹配锚点，失败则降级为 Levenshtein 模糊匹配；小于 `chunk_min_threshold`（默认 `1,000` 字符）的碎片自动并入相邻块。
5. 递归剥离最多 `chunk_max_iterations`（默认 `5`）层，输出 `full_chunks/chunks/chunk_XXXX.md`、`tree.json` 与 `chunks_index.json`。

**子树缓存机制**：每个无错误剥离的子树按 `content + title + parent_path + 行号 + iteration + 配置` 计算 SHA-256 存入 `peeling_cache/<hash>.json`。只要存在 `peel_errors > 0`，Stage 3 就不会标记完成，下次续跑仅补齐失败分支。

### Stage 4：叶子 chunk → Skill 包

1. **书级概览**：基于标题树生成 `Overview` 与 frontmatter `description`。
2. **逐 chunk 标签**：取每块前 2,000 字符提取主题关键词（如 `进程 | 虚拟内存 | 地址翻译`）。
3. **引用文件与图片**：写入带 YAML frontmatter 的 `references/chunk_XXXX.md`，并同步复制 `images/` 到 `references/images/`。
4. **技能命名**：优先采用用户指定的 `outputName`，否则由 LLM 生成并校验 kebab-case（小写字母/数字/中划线、≤64 字符、无首尾或连续 `-`）。
5. **独立断点**：`generated_skills/.checkpoint.json` 按 chunk 细粒度记录进度；若 Stage 2/3 重跑导致树结构变更，该子 checkpoint 会自动清空重建。

### 各阶段数据形态与续跑对照

| 阶段 | 输出形态 | 计算方 | 断点粒度 |
|------|----------|--------|----------|
| 输入 | 单 PDF / 多 PDF Bundle / Markdown | 用户 | SHA-256 指纹绑定 |
| Stage 1 | `full.md` + `images/`（多 PDF 含 `merged.pdf`） | MinerU | 整份 / 按 Source PDF |
| Stage 2 | 3~6 个章级 base chunks | LLM（标题树） | 单次规划 |
| Stage 3 | 叶子 chunk 树 + `tree.json` | LLM（递归锚点） | 按子树哈希缓存 |
| Stage 4 | `SKILL.md` + `references/*.md` | LLM（概览/标签/命名） | 按 chunk 细粒度续跑 |

| 续跑指令 | 保留产物 | 重跑 / 补齐范围 |
|----------|----------|-----------------|
| `--from-stage llm_chunking` | Stage 1 的 `full.md`、`peeling_cache/` | 重跑 Stage 2 规划；内容未变子树直接命中缓存 |
| `--from-stage tree_merging` | Stage 2 的 base chunks、`peeling_cache/` | 仅补齐未完成的 Peeling 子树 |
| `--from-stage pdf_conversion` / `--restart` | 无（清空 Stage 1 与缓存） | 从 PDF 解析开始全部重跑 |

---

## 纯前端模式（SDK + 演示界面）

`@pdf2skill/sdk` 将四阶段流水线、PDF 校验/拆分/合并、OPFS 存储、checkpoint 断点续传与 ZIP 导出全部封装在浏览器端运行；服务端仅需提供一个持有 Key 的薄代理（本仓库的 `frontend/proxy_server.py` 或同接口服务），转发 `POST /api/llm/chat` 与 `/api/mineru/*`。

> 运行环境要求：浏览器需处于 secure context（`https://` 或 `localhost`），以启用 OPFS 与 Web Crypto。

### 在自有前端项目中集成 SDK

```bash
# 1. 在本仓库构建 SDK
npm run build

# 2. 在目标项目安装本地 workspace 包及 peer 依赖
npm install /path/to/pdf2skill/packages/sdk jszip pdf-lib
```

```ts
import { Pdf2Skill } from '@pdf2skill/sdk';

const pdf2skill = new Pdf2Skill({
  config: {
    backendBaseUrl: '', // 同源代理留空；跨域代理填写服务地址
    providers: {
      'my-provider': {
        base_url: 'https://api.example.com/v1',
        api_key_env: 'MY_PROVIDER_API_KEY',
      },
    },
    routers: {
      chunking: 'my-provider',
      peeling: 'my-provider',
      skillEngine: 'my-provider',
    },
  },
});

pdf2skill.on('stage', (e) => console.log(e.stage, e.status, e.percent));
pdf2skill.on('log', (msg) => console.log(msg));

// 1) 运行单文件（pdf 或 markdown）
const result = await pdf2skill.run(
  {
    kind: 'markdown',
    file: new File([text], 'book.md', { type: 'text/markdown' }),
    name: 'book.md',
  },
  { outputName: 'my-book-notes' },
);

// 2) 运行多 PDF Bundle（按数组顺序逐份解析并生成独立 merged.pdf）
const bundleResult = await pdf2skill.run(
  {
    kind: 'pdf-bundle',
    name: 'course-lectures',
    files: [
      { file: lecture1File, name: '01-intro.pdf' },
      { file: lecture2File, name: '02-memory.pdf' },
    ],
  },
  { outputName: 'course-lectures' },
);

// 3) 任务管理、断点续跑与导出
const jobs = await pdf2skill.listJobs();
const tree = await pdf2skill.listOutputTree(jobs[0].jobId);
const fullZip = await pdf2skill.exportZip(jobs[0].jobId);               // 整包输出 ZIP
const skillZip = await pdf2skill.exportSkillZip(jobs[0].jobId);         // { blob, skillName }
const mergedPdf = await pdf2skill.exportMergedPdf(bundleResult.jobId);  // { blob, filename }

if (jobs[0].resumable) {
  await pdf2skill.resume(jobs[0].jobId, { fromStage: 'tree_merging' });
}

// 4) 将服务端 outputs/ 中的 CLI 任务导入浏览器 OPFS 续跑
const resp = await fetch(`/api/jobs/${encodeURIComponent('my-book')}/bundle`);
const imported = await pdf2skill.importJob('my-book', new Uint8Array(await resp.arrayBuffer()));
console.log(imported.completedStages);
```

---

## 配置

### `.env` vs `config/settings.yaml`

在 Web 工作台设置 API Key 或点击「保存配置」时会自动写入对应文件；手动编辑时按职责区分：

| 场景 | 编辑文件 |
|------|----------|
| API 密钥（严禁提交至 Git） | `.env` |
| 临时覆盖 Provider、模型或思考强度 | `.env` |
| 项目长期默认配置 / 团队基线 | `config/settings.yaml` |

### LLM Provider 与路由

所有 LLM 调用均走 OpenAI Chat Completions 兼容接口，任意官方平台、中转站或本地 vLLM/Ollama 服务均可零代码接入。

每个 Provider 支持的字段：

| 字段 | 说明 |
|------|------|
| `base_url` | OpenAI 兼容 API 地址（不含 `/chat/completions`） |
| `api_key_env` | 存放 API Key 的环境变量名 |
| `chunking_model` / `peeling_model` / `skill_engine_model` | Stage 2 / 3 / 4 对应模型 |
| `*_reasoning_effort` | 可选，OpenAI `reasoning_effort`（`none` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`；留空不发送） |

**配置示例：**

```yaml
# config/settings.yaml
llm:
  providers:
    my-provider:
      base_url: https://your-api-endpoint.com/v1
      api_key_env: MY_PROVIDER_API_KEY
      chunking_model: model-name-a
      peeling_model: model-name-b
      skill_engine_model: model-name-c
      chunking_reasoning_effort: low
      peeling_reasoning_effort: high
      skill_engine_reasoning_effort: high
```

```bash
# .env
MY_PROVIDER_API_KEY="your_key_here"
CHUNKING_PROVIDER="my-provider"
PEELING_PROVIDER="my-provider"
SKILL_ENGINE_PROVIDER="my-provider"
```

**环境变量覆盖优先级（高 → 低）**：
- **模型**：`{STAGE}_MODEL` → `{PROVIDER_NAME}_{STAGE}_MODEL` → `settings.yaml`
- **思考强度**：`{STAGE}_REASONING_EFFORT` → `{PROVIDER_NAME}_{STAGE}_REASONING_EFFORT` → `settings.yaml` → 不发送
- **任意字段**：`{PROVIDER_NAME}_{FIELD}`（连字符转下划线，如 `SILICONFLOW_BASE_URL`、`LOCAL_VLLM_BASE_URL`）

### MinerU 配置

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `MINERU_API_MODE` | `remote`（官方 API）或 `local`（本地 Gradio） | `remote` |
| `MINERU_LANGUAGE` | 语言：`ch` / `en` / `east_slavic` | `ch` |
| `MINERU_LOCAL_BASE_URL` | 本地 Gradio 服务地址 | `http://localhost:7860` |
| `MINERU_REMOTE_UPLOAD_MODE` | 远程上传模式 | `file` |

### PDF 处理参数

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `PDF_PAGE_LIMIT` | 单 PDF 拆分上限页数 | `200` |
| `CHUNK_MERGE_THRESHOLD` | 合并分片字符阈值 | `5000` |
| `CHUNK_MIN_THRESHOLD` | 碎片合并最小字符长度 | `1000` |
| `REQUEST_INTERVAL` | API 请求间隔（秒） | `1.0` |

---

## 输出结构

```text
outputs/
└── book_name/
    ├── .checkpoint.json        # 断点状态与输入 SHA-256 指纹
    ├── full.md                 # Stage 1 解析结果（Markdown 全文）
    ├── merged.pdf              # 多 PDF Bundle 独立生成的合并 PDF（不打入 ZIP）
    ├── full_chunks_original/   # Stage 2 章级原始分块
    ├── full_chunks/            # Stage 3 递归剥离产物
    │   ├── chunks/             # 最终叶子 Markdown 文件
    │   ├── chunks_index.json   # 文件、标题与 token 估算索引
    │   └── tree.json           # 完整父子层级树
    ├── peeling_cache/          # Peeling 子树哈希缓存（内部状态，不打包进 ZIP）
    └── generated_skills/       # Stage 4 最终技能库
        ├── SKILL.md            # 主索引（name + description + Overview + Reference Guide）
        └── references/         # 各叶子 chunk 引用文件及 images/
```

---

## 项目结构

```text
pdf2skill/
├── main.py                     # CLI 主入口 + run_pipeline()
├── run_test.py                 # 交互式 CLI 入口
├── GLOSSARY.md                 # 项目领域术语表
├── config/
│   ├── settings.yaml           # Provider / MinerU / PDF 默认配置
│   └── config.py               # 双层配置合并单例（yaml + env）
├── core/
│   ├── pdf_processor.py        # Stage 1: MinerU remote / local
│   ├── llm_chunker.py          # Stage 2: Chunking 语义分块
│   ├── tree_merger.py          # Stage 3: Peeling TOC 剥离
│   ├── skill_engine.py         # Stage 4: Skill Engine 技能生成
│   └── onboarding.py           # CLI 首次运行引导向导
├── frontend/
│   ├── server.py               # 单入口服务：托管 packages/app/dist + /api/* 代理（8501）
│   ├── proxy_server.py         # 瘦代理后端（LLM / MinerU 转发；开发模式 8502）
│   └── job_bridge.py           # 磁盘 outputs/ 任务枚举与打包（供浏览器导入 OPFS）
├── packages/
│   ├── sdk/                    # @pdf2skill/sdk：浏览器端完整流水线 SDK（Vite lib）
│   │   ├── src/                # pipeline / stages / mineru / pdf / storage / export
│   │   └── test/               # Vitest 单测 + 与 Python 录制回放逐字节对齐测试
│   └── app/                    # @pdf2skill/app：Swiss Blueprint Slate Web 工作台
├── utils/                      # logger / llm_client / retry_client / checkpoint
├── prompts/                    # 各阶段 LLM 提示词模板（自动同步至 SDK）
├── docs/
│   ├── assets/                 # 品牌 Logo SVG（明/暗色图标与横版 Lockup）
│   └── adr/                    # 架构决策记录（ADR）
└── tests/                      # Python pytest 测试套件
```

---

## 测试与开发文档

```bash
# Python 单元测试（核心逻辑 / 代理安全 / 任务桥接 / 配置持久化 / 回归测试）
python -m pytest tests -q

# TypeScript SDK 单元测试（Vitest，含多 PDF Bundle、批量轮询、与 Python 对齐测试）
npm test

# 端到端真实 API 手工验证脚本（需配置 .env）
python tests/test_e2e_real.py
python tests/test_mineru_stage.py
```

延伸文档：
- 术语定义：[GLOSSARY.md](GLOSSARY.md)
- 多 PDF 打包架构决策：[docs/adr/0001-per-pdf-parsing-with-separate-merged-pdf.md](docs/adr/0001-per-pdf-parsing-with-separate-merged-pdf.md)

---

## 许可证

本项目基于 [MIT License](LICENSE) 开源。

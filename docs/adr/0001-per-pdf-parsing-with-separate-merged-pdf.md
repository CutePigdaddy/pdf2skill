# 逐份解析源 PDF 再拼接 Markdown，并独立生成合并 PDF 产物

多 PDF 任务（Input Bundle）不在 Stage 1 之前合并 PDF 字节，而是由 MinerU 逐份解析各 Source PDF 后，按用户顺序以 `# <文件名去后缀>` 边界拼接为统一的 `full.md` 进入 Stage 2–4；同时额外在任务开始时独立生成一份 `merged.pdf` 供用户单独下载。

## Considered Options

- **Stage 1 前合并 PDF 再解析**：实现最简单且天然产出合并 PDF，但合并后容易触发远程 MinerU 单文件 200MB 上限、超过 `page_limit` 后又会被拆回 `_partNN.pdf`、本地 Gradio 模式无法拆分，浏览器同时 load/save 多份大 PDF 的内存峰值高，且会丢失原始文件边界。
- **每份 PDF 分别跑完 Stage 1–3 再合并 chunk 树**：改动面和成本显著高于收益。
- **逐份解析后拼接 Markdown + 独立生成 `merged.pdf`（已选）**：规避 200MB 合并上限、兼容本地模式、为 Stage 2 保留文档边界、支持按 Source PDF 粒度的 Stage 1 断点续跑，同时通过独立的 `merged.pdf` 满足用户获取合并 PDF 的诉求。

## Consequences

- `merged.pdf` 的生成失败（如特殊对象、加密或浏览器内存不足）只能记录警告并禁用下载入口，不得阻塞技能生成主流程。
- `merged.pdf` 保存在任务根目录供单独下载，但**不打入** `Skill zip` 与整包 zip，避免重复膨胀导出体积。
- `.checkpoint.json` 的输入指纹需在保持单文件格式兼容的前提下，为多 PDF 增加有序 `sources` 清单；调整顺序或增删任一文件均视为输入不匹配（`JOB_INPUT_MISMATCH`）。

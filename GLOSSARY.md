# pdf2skill

将教材、讲义和文档转化为结构化知识索引与可复用技能包的知识加工工作台。

## Language

**Job（任务）**:
一次从输入文档到 **Skill Package** 的完整转换单元，拥有唯一的输出名称、独立的处理进度和可续跑状态。
_Avoid_: Batch, project, session

**Source PDF（源 PDF）**:
用户提交给 **Job** 的单个 PDF 文件，是独立解析的基本单位。在多文件场景下，多个 **Source PDF** 按用户指定的顺序组成一次输入。
_Avoid_: Part, split, attachment

**Input Bundle（输入合集）**:
同一个 **Job** 中按顺序排列的一组 **Source PDF**（至少两份），共同构成一份 **Skill Package** 的来源。
_Avoid_: Queue, batch upload, merged input

**Merged PDF（合并 PDF）**:
由 **Input Bundle** 中的所有 **Source PDF** 按相同顺序拼接而成的单一 PDF 下载产物，独立于技能生成主流程之外，便于用户保存或查阅。
_Avoid_: Combined source, primary PDF

**Combined Markdown（合并全文）**:
将单个 **Source PDF** 或 **Input Bundle** 中各 **Source PDF** 的解析结果按顺序拼接、并保留文档边界标记后的完整 Markdown 文本，是语义分块与后续阶段的统一输入。
_Avoid_: Raw text, merged doc

**Skill Package（技能包）**:
**Job** 的最终交付物，由主索引文档（`SKILL.md`）与各知识点引用文件及配套图片组成，可直接安装或复用。
_Avoid_: Output folder, export zip

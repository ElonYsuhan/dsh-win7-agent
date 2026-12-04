---
name: tencent-pptx
description: 创建专业的 PowerPoint 演示文稿。适用于根据主题、大纲、文档、数据或参考材料生成完整 .pptx；在新建演示文稿时参考上传PPTX 的视觉风格；也可基于材料或旧 PPT 内容重新生成一版演示文稿。
description_en: Create professional PowerPoint presentations from a topic, outline, document, dataset, or other reference material. Use an uploaded PPTX as a visual-style reference when creating a new deck, or rebuild a presentation from existing materials or an older deck.
version: v20260904
---

# Tencent-PPTX Skill

## 本应用离线兼容路径（优先于下方托管环境教程）

- 技能目录不在用户工作区。读取任何随包参考文件时，继续用同一个技能 ID 调用 `load_skill`，例如 `{"name":"02-builtin-plugins/tencent-pptx/tencent-pptx","file":"references/create-from-scratch.md"}`。`file` 从技能根目录起算，不用 `read_file` 或命令行读取。
- 本应用不提供 `slidep`。把主题或可读取的参考材料整理成逐页标题与正文，按上面的调用方式加载 `references/create-from-scratch.md`，走其中的 `mcp__documents__pptx_create` 路径。下方涉及 SlideDSL、`slidep` 和 `present_files` 的托管环境步骤不适用于本应用，不要运行、安装或下载这些工具。
- 本路径只创建含可编辑文本框的新 `.pptx`，不复刻参考稿样式、不保留图像或图表，也不编辑旧稿。若需求超出能力，先说明限制；若文档工具未启用或创建失败，如实说明，不把提纲当作已生成文件。

## 快速导航（提供 slidep 的环境）
| 任务类型 | 执行路径 |
|---| --- | 
| 从零开始创建、生成PPT      | 阅读 [create-from-scratch](references/create-from-scratch.md) |
| 基于上传的参考材料创建、生成PPT | 阅读 [create-from-material](references/create-from-material.md) |

**核心原则：倘若基于选择的参考材料的生成PPT时，严格使用本SKILL的材料解析能力，避免寻求外部解析能力。**


## PPTX文件的编辑

**核心原则：PPTX 文件完全生成后，所有后续的内容修改/编辑通过阅读使用 `tencent-local-office-edit` SKILL完成。禁止回退到 SlideDSL 源文件进行修改。**

## 需求澄清

1. **只问缺失的，文字提问 ≤ 3 个**，一轮问完，禁止多轮追问
2. **风格预览卡按需触发**：默认弹出，但当用户已明确风格偏好、要求快速出稿、或命中预设风格分支时可跳过（详见 human-alignment.md §2.3）

沟通术语统一用「页 / 封面 / 目录 / 这一页」，不暴露内部实现。

完整对齐逻辑与关键信息优先级见 [human-alignment.md](references/human-alignment.md)。


## 目录结构规范

每个 PPT 对应一个独立的 `project_dir`，多个 PPT 项目并存于用户的 `workspace_dir` 下：

```markdown
<workspace_dir>/                    # 用户工作目录，可包含多个 PPT 项目
├── <project_dir>/                  # 单个 PPT 的完整工作目录（目录名 = pptx 文件名去后缀）
│   ├── DESIGN.md                   # PPT 视觉设计文档
│   ├── STORY.md                    # PPT 内容叙事文档
│   ├── assets/                     # PPT 页面引用的静态资源文件
│   ├── slides/                     # PPT 页面，即 SlideDSL 源文件（每页一个 .slide 文件）
│   │   ├── 01.slide
│   │   ├── 02.slide
│   │   └── 03.slide
│   └── <pptx_name>.pptx           # 生成的演示文稿
```

命名约定：
- 项目目录名：与 pptx 文件名去 `.pptx` 后缀一致（如文件名 `季度汇报.pptx` → 目录名 `季度汇报/`）。
- 页面文件：`{两位序号}.slide`，如 `01.slide`。
- 资源文件：禁用中文、空格、特殊字符。

## 托管环境介绍（不适用于本应用）

若托管环境已提供 slidep，可使用以下子命令：

| 命令 | 用途 |
|------|------|
| `slidep create <file>` | 创建空白 PPTX 文件 |
| `slidep upsert-dsl <file> --dsl-file <path> [--page-index N]` | 向 PPTX 插入或替换 DSL 页（替换时须指定 `--page-index`，省略则追加） |
| `slidep lint <file> --dsl-file <path>` | 校验 DSL 页内容（语法与溢出检测） |

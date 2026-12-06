# MyNote · 本地 + 云端双引擎 Hybrid RAG 个人笔记实验室

一个面向 **AI 应用开发初学者**、专为 **8G 内存 Mac** 调优的个人笔记整理与 **双引擎 Hybrid RAG（本地 Ollama vs 云端 Gemini）同屏对比实验室**。零重型向量数据库依赖，直接基于 SQLite + FastAPI + React 运行。

<p align="center">
  <img src="./docs/images/rag-compare.png" width="92%" alt="MyNote 双引擎 RAG 同屏对比与 6 步白盒执行记录" />
</p>

---

## 核心特性

### 1. 智能收件箱（Inbox）与长文无损入库
- **随手粘贴 / 富文本清洗**：粘贴网页富文本自动转 Markdown，保留完整链接与细节。
- **直接拖入 `.md` / `.txt` 文档**：支持单文件拖入预览、多文件批量拖入排队入库，以及 Finder `⌘+C / ⌘+V` 粘贴文件。
- **动态标签记忆注入（Context Injection）**：调用模型前自动注入已有高频标签，避免标签碎片化，并附带大小写归一化、分类白名单与 URL 防漏补回护栏。
- **长文无损模式（`> 1500` 字自动触发）**：长篇 `.md` 文档只由模型提取大类/标题/标签（几秒完成），正文 100% 保留原稿，彻底杜绝截断丢字。
- **流式空闲超时（Idle Timeout）**：只要模型还在持续吐字就不掐断；仅在首字超 90s 或吐字中途卡死 30s 无输出时自动中断。

### 2. 双引擎 Hybrid RAG 问答对比实验室
- **零重型依赖架构**：向量与切片直接存在 SQLite（`note_chunks`），按 `engine` 隔离本地与云端两套向量库，L2 归一化后余弦相似度直接退化为点积计算。
- **Hybrid 混合检索 + RRF 融合**：向量语义检索 + SQLite FTS5 全文检索 + RRF 倒数排名融合，同时兼顾错别字/近义词语义召回与精确技术名词匹配。
- **智能切块合并 & 动态同文限流**：
  - Markdown 标题感知切块 + 相邻短小节自动合并（`≤ 550` 字），避免长文被切得过碎；
  - 增量 SHA-256 指纹建索引（含切块器版本号），未改动笔记秒级跳过；
  - 高分结果集中在同一篇笔记时，同文切片上限自动从 `2` 放宽至 `4`。
- **结果持久化缓存 & 单侧重跑**：切换 Tab 或刷新页面保留问答结果；单侧失败可单独重跑并自动合并回「并排对比」视图。

### 3. 6 步白盒执行记录（Execution Trace）与日志落盘
- 每轮问答清晰拆解为 `1·embed` → `2·tool (vector_search)` → `3·tool (fts5_search)` → `4·fusion (RRF)` → `5·prompt` → `6·model (LLM)`，顶部汇总 **模型调用次数（Embed + LLM）**、**ToolCall 次数（区分流水线检索工具与 LLM 自主 ToolCall）** 以及 **Token 统计**。
- 每次 RAG 问答与收件箱整理自动以 JSONL 落盘到 `backend/data/logs/`（`rag_history.jsonl` / `inbox_history.jsonl`），并提供 `GET /api/logs/rag` 与 `GET /api/logs/inbox` 接口便于复盘。

---

## 技术栈

- **后端**：[FastAPI](https://github.com/fastapi/fastapi)、[Uvicorn](https://github.com/encode/uvicorn)、[HTTPX](https://github.com/encode/httpx)、SQLite（WAL 模式 + FTS5）
- **前端**：[React](https://github.com/facebook/react)、[TypeScript](https://github.com/microsoft/TypeScript)、[Vite](https://github.com/vitejs/vite)、[Tailwind CSS](https://github.com/tailwindlabs/tailwindcss)
- **本地模型引擎**：[Ollama](https://github.com/ollama/ollama)（默认回答 `qwen3.5:4b`，默认 Embedding [BAAI/bge-m3](https://huggingface.co/BAAI/bge-m3)）
- **云端模型引擎**：[Google Gemini API](https://ai.google.dev/gemini-api/docs)（默认回答 `gemini-3.5-flash-lite`，默认 Embedding `gemini-embedding-001` 768 维）

---

## 快速开始

### 1. 准备本地 Ollama 模型（推荐）
```bash
# 安装并启动 Ollama 后拉取模型
ollama pull qwen3.5:4b
ollama pull bge-m3
```
*(若 8G 内存吃紧，Embedding 模型可替换为更轻量的 `ollama pull shaw/dmeta-embedding-zh`。)*

### 2. 一键启动（含自动建 venv、构建前端与 `--reload` 热重载）
```bash
chmod +x start.sh
./start.sh
```
启动后访问：`http://localhost:8000`（同一 Wi-Fi 下支持手机通过局域网 IP 访问）。

### 3. 配置云端 Gemini（可选）
- 点击「RAG 问答对比」右上角的 **「配置 Gemini Key」**，填入你的 Google AI Studio API Key；
- 配置会自动持久化到本机 `backend/data/rag_config.json`（权限 `0600`，已在 `.gitignore` 中排除），刷新或重启不丢失；
- 也可通过环境变量 `GEMINI_API_KEY`、`GEMINI_MODEL`、`LOCAL_EMBED_MODEL` 传入。

---

## 目录结构与源码精读路线

```text
my_note/
├── start.sh                          # 一键启动脚本（Ollama 检测 + venv + 前端构建 + uvicorn --reload）
├── backend/
│   ├── requirements.txt
│   └── app/
│       ├── db.py                     # SQLite WAL + FTS5 触发器 + note_chunks 向量表
│       ├── ai.py                     # 收件箱流式排版、长文无损模式、空闲超时与代码护栏
│       ├── rag.py                    # 双引擎 Hybrid RAG（切块合并、L2 归一化、RRF、6 步白盒 Trace）
│       └── main.py                   # FastAPI 接口、后台串行队列、JSONL 日志落盘
├── frontend/
│   └── src/components/
│       ├── InboxView.tsx             # 收件箱（粘贴 + 拖拽/批量导入 .md）
│       ├── RagView.tsx               # 双引擎同屏对比、结果缓存与单侧重跑
│       ├── TracePanel.tsx            # 白盒执行记录面板（模型调用 / ToolCall / Token 汇总）
│       └── ModulesView.tsx           # 固定 6 大类 + 标签笔记库浏览
├── evals/                            # 自动化评测脚本与用例集
└── docs/
    ├── ai-tech-guide-for-beginners.md # 初学者 AI 核心概念与源码精读指南
    └── local-llm-agent-playbook.md    # 8G Mac 本地大模型与 Agent 工程调优手册
```

**推荐阅读顺序**：`docs/ai-tech-guide-for-beginners.md` → `backend/app/db.py` → `backend/app/ai.py` → `backend/app/rag.py`。

---

## 贡献者与 AI 协作

- **作者**：[@maoemao](https://github.com/maoemao)
- **AI 结对开发**：**Google Antigravity**（架构设计、代码实现、白盒 Trace 调优与文档编写）


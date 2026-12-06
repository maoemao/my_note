# 本地大模型与 Agent 应用开发调试实战手册

> 基于 `my_note`（8GB Apple Silicon Mac + Ollama `qwen3.5:4b` + FastAPI + React）真实开发与踩坑过程沉淀。  
> 目标：**下次遇到卡死、慢、乱分类、丢信息时，10 秒定位问题出在环境、推理参数、架构还是 Prompt，并立刻知道怎么修。**

---

## 一、环境与本地运行踩坑速查

### 1. `Error: ollama server not responding - could not find ollama app`
- **现象**：用 `brew install ollama` 装完后，直接执行 `ollama pull` 报错找不到服务。
- **原因**：Homebrew 命令行配方（formula）只装了 CLI 二进制，不会自动启动后台守护进程，也没有桌面 `.app`。
- **解决**：
  ```bash
  # 手动后台启动（关闭 debug 日志防止敏感内容落盘）
  OLLAMA_DEBUG=0 nohup ollama serve >/dev/null 2>&1 &
  # 或者设为开机自启
  brew services start ollama
  ```

### 2. `412: requires a newer version of Ollama` / 桌面端列表刷不到新模型
- **现象**：拉 `qwen3.5:4b` 报 412 版本过旧，或者 Ollama App 下拉框里只有 `qwen3:4b`。
- **原因**：Homebrew 镜像/配方经常滞后于 Ollama 官方最新发布，而桌面端下拉框只展示内置精选列表。
- **解决**：直接用官方安装脚本升级到最新版：
  ```bash
  curl -fsSL https://ollama.com/install.sh | sh
  ```

### 3. Mac 开着梯子/代理，Python 请求 `localhost:11434` 报错或超时
- **现象**：报错 `Using SOCKS proxy, but the 'socksio' package is not installed`，或者本地请求莫名卡住。
- **原因**：Mac 开启系统代理（Clash / Shadowrocket 等）后会注入 `ALL_PROXY` / `HTTP_PROXY` 环境变量，`httpx` 和 `curl` 默认读取这些环境变量，结果把发往本机 `localhost` 的流量也送进了代理。
- **解决**：
  - Python `httpx`：**必须显式加 `trust_env=False`**（`httpx.AsyncClient(timeout=..., trust_env=False)`）。
  - Shell `curl`：**加上 `--noproxy '*'`**（`curl -s --noproxy '*' http://localhost:11434/api/tags`）。

### 4. 重装 Python 后 `.venv/bin/pip: bad interpreter`
- **现象**：执行脚本提示 `bad interpreter: No such file or directory`，怀疑是不是要重启电脑。
- **原因**：**不需要重启电脑**。虚拟环境 `.venv/bin/python3` 是指向旧 Python 路径的软链接，重装 Python 后软链接断了。
- **解决**：删掉旧 `.venv` 重建，并用 `python3 -m pip` / `python3 -m uvicorn` 代替直接调脚本：
  ```bash
  rm -rf backend/.venv
  python3 -m venv backend/.venv
  backend/.venv/bin/python3 -m pip install -r backend/requirements.txt
  ```

---

## 二、性能与速度排查：为什么慢？为什么 2 分钟不出首字？

### 1. 先认清 8G Mac 的物理天花板
- 大模型生成文本是 **内存带宽受限（Memory Bandwidth Bound）**，不是 CPU 算力受限。
- 8G M 芯片 Mac 扣除系统和浏览器后，可用内存很紧。跑 `qwen3.5:4b`（权重约 2.7~3.4GB）实测稳定在 **10~16 tok/s**，这已经是硬件正常水平。
- **判断方法**：看「执行记录」里 `3 · model` 的 `tok/s`。如果稳定在 10~16 tok/s，就别指望靠调参数让 4B 变成 50 tok/s，**提速要靠“少让模型吐废话”或“换 2B 模型”**。

### 2. 坑 1：两分钟不出首字 —— 复杂嵌套 JSON Schema 触发 GBNF 编译卡死
- **现象**：状态一直停在 `正在等待首字输出...`，一两分钟没反应，但发一个简单测试请求 6 秒就回了。
- **原因**：Ollama 的 `format: <JSON Schema>` 会在底层 `llama.cpp` 里把 Schema 编译成 **GBNF 语法状态机**，每生成一个 token 都要做语法掩码过滤。当 Schema 有 5 层嵌套数组对象时，在 8G Mac + `qwen3.5:4b` 上极易卡死在首字之前。
- **解决**：**改用轻量原生 `"format": "json"` + 在 System Prompt 里直接写清楚 1 行 JSON 键模板**。
- **实测效果**：同一条 683 字命令行笔记，从「2 分钟无首字」降到 **7.8~9.8 秒**。

### 3. 坑 2：处理一条要 67 秒甚至 10 分钟卡死 —— 让 LLM 当昂贵的 `memcpy`（逐字搬运工）
- **现象**：308 字文本跑了 67.6 秒；683 字文本直接卡死 10 分钟。
- **原因（三个叠加）**：
  1. **重复生成全文**：旧 Schema 既要输出 `refined_markdown`，又要在 `notes.content_md` 再抄一遍全文，输出 token 翻倍（超过 500~1000 tokens，按 10 tok/s 光吐字就要 1~2 分钟）。
  2. **重复喂输入**：含 HTML 富文本时同时把 `raw_text` 和 `base_markdown` 两份都塞进了 Prompt，导致首字延迟（Prefill）翻倍。
  3. **没设输出上限和硬超时**：没设 `num_predict` 和 `repeat_penalty`，遇到大量 `# 注释 + 命令` 容易复读死循环；且服务重启时没清理遗留的 `processing` 状态。
- **解决（Agent 架构级提速）**：
  - **别让 LLM 抄原文**：默认「极速分类模式」只让模型吐路由 JSON（凭据/待办/笔记标题+标签/书签/待归类，总共只需 **30~100 tokens**，**4~10 秒**搞定）。
  - **排版用「0ms 规则 + 按需 AI 精排」**：保存瞬间用本地规则引擎自动识别标题、列表、bash 代码块；真需要深度润色时再单独点「✨ AI 精排」按钮（纯流式 Markdown，无 JSON 转义开销）。
  - **单份去重输入**：有规则清洗后的 Markdown 就只传这一份，不再把 `raw_text` 重复塞一遍。
  - **三重防卡死护栏**：`num_predict: 600` + `repeat_penalty: 1.15` + `asyncio.wait_for(..., timeout=95)` + 服务启动时自动重置残留的 `processing` 记录。

### 4. 8G Mac 推荐参数速查表

| 参数 | 推荐值 | 作用 |
| :--- | :--- | :--- |
| `num_ctx` | `2048`（够用就别开 `4096`） | KV Cache 减半，少占 300~500MB 显存，防止触发 Swap |
| `keep_alive` | `"15s"` | 整理完 15 秒自动卸载模型释放内存，待机零占用 |
| `think` | `false` | 关闭 Qwen3/3.5 思考模式，消除隐藏推理耗时 |
| `num_predict` | 分类 `600` / 精排 `1400` | 封死最大输出长度，防止模型复读死循环 |
| `repeat_penalty` | `1.12 ~ 1.15` | 抑制命令行/列表场景下的重复吐字 |
| `temperature` | `0.1` | 分类和结构化提取要稳定确定，不要高随机性 |
| Ollama 环境变量 | `OLLAMA_FLASH_ATTENTION=1` `OLLAMA_KV_CACHE_TYPE=q8_0` | 进一步省显存、提速 10%~20% |

---

## 三、小模型准确率调试：Prompt + 代码护栏（Guardrails）

4B 本地小模型的核心特点是：**理解大意还行，但容易偷懒、容易字面关键词误触发、边界感弱。**  
做好小模型应用的秘诀只有一句话：**模糊语义交给模型，确定性规则与防线交给代码。**

### 1. 模型偷懒把笔记压缩成一句话，丢了代码和命令
- **现象**：原稿里有 10 行 `git` 和 `scp` 命令，拆进「日常笔记」后只剩一句 `"Initialize git repository and transfer files via SCP."`。
- **原因**：4B 模型在一个 JSON 里连续写长文本时会偷懒概括。
- **解决**：从架构上就不让模型重写笔记正文——模型只负责输出 `title` 和 `tags`，正文由后端直接复用规则排版后的完整文本，**从根源做到零丢失**。

### 2. 信息凭空蒸发（不进 A 模块，也不进 B 模块）
- **现象**：告诉模型“不要把 `SERVER_HOST / SERVER_USER / SSH_PRIVATE_KEY` 放进凭据”，结果模型干脆把这三行彻底删掉了。
- **原因**：小模型容易过度泛化“忽略某类内容”，导致直接丢弃原文。
- **解决（信息守恒原则）**：
  - 增加 **「未知 / 待归类（`unclassified`）」** 模块：模型拿不准的内容全部放这里，前端提供一键转存到各模块的按钮，把最终决定权交给人。
  - 后端加 **智能行级守恒兜底**：检查原文有效行是否被任何模块覆盖，真漏掉的自动捞进 `unclassified`。

### 3. 关键词字面误触发（Keyword Bias）
- **现象**：命令行注释里写了 `常驻定时模式（默认每 60 分钟自动抓取）` 和 `--interval=30`，结果模型把它们识别成了「日程待办（`schedules`）」。
- **误区排查**：第一时间别瞎猜“上下文被切了”——先看执行记录里的 `prompt_tokens`（458 tok << `num_ctx=2048`），确认模型完整看到了上下文。
- **原因**：Prompt 只写了“提取待办日程”，小模型看到“定时”“分钟”就机械触发。
- **解决（正反例边界 / Negative Constraints）**：给小模型写分类规则，**必须同时写清“是什么”和“绝对不是什么”**：
  > 仅提取【人要做的个人待办、会议、日程提醒】（必须有人类行动 + 明确时间，如“明天下午 3 点开会”）。如果是代码注释、CLI 参数、程序定时说明（如“常驻定时模式”“--watch”“--interval=30”），`schedules` 必须返回 `[]`！

### 4. 模型与代码护栏的黄金分工（本项目的 4 条护栏）

| 风险 | 模型容易犯的错 | 代码层确定性护栏（`backend/app/ai.py`） |
| :--- | :--- | :--- |
| **密码/URL 幻觉** | 改写大小写、漏字符、编协议头 | **原文子串强校验**：`url`/`username`/`password` 必须一字不差出现在 `raw_text` 或 `raw_html`，否则标黄待人工核对 |
| **假凭据误判** | 把 `SSH_PRIVATE_KEY` 或 `root@192.x.x.x` 当密码 | **规则过滤**：既无账号又无密码、或密码匹配 `^[A-Z][A-Z0-9_]{2,}$` 纯环境变量名的直接丢弃 |
| **书签漏提/重复** | 混杂文本里漏掉独立链接，或把登录地址重复存进书签 | **正则兜底 + 去重**：自动扫出非凭据、非 `localhost` 的独立 `http/https` 链接补进书签；已在 `credentials.url` 的自动去重 |
| **正文丢信息** | 概括总结、静默删行 | **正文复用 + 行级守恒**：笔记正文直接复用完整文本；未覆盖行兜底进 `unclassified` |

---

## 四、科学调试 Agent 的两件法宝：Trace 与 Evals

### 1. 可观测性（Execution Trace）：把黑盒变成白盒
没有执行记录时，页面只转一个圈，你根本不知道是卡在网络、模型加载、Prompt 传错了，还是模型在瞎输出。  
本项目把一次完整处理拆成 6 步实时落盘并在前端暗色面板可折叠展示：
1. `1 · ingest`：原始字数、行数、是否含 HTML。
2. `2 · prompt`：真实发给 Ollama 的 `endpoint`、`options` 和完整 `messages`（包含 `system` 规则和 `user` 文档原文）。
3. `3 · model`：流式实时进度（`tok/s`、已输出 token 数、原始 JSON 流）。
4. `4 · verify`：防幻觉校验结果与兜底找回的行。
5. `5 · route`：写入各模块的数量统计。
6. `6 · done`：总耗时与最终状态。

**调试口诀**：模型结果不对 → 先展开 `2 · prompt` 看喂进去的东西对不对 → 再展开 `3 · model` 看模型原始吐了什么 JSON → 最后看 `4 · verify` 是模型错还是后处理错。

### 2. 黄金测试集与回归评测（Golden Dataset Evals）
调试 Prompt 最忌讳“改一句，随便贴一条看一眼觉得行了”，结果往往是**修好了新场景，把老场景弄坏了**。

本项目在 `evals/` 建立了最小可用评测闭环：
- **`evals/cases.json`**：把每次真实踩坑的文本沉淀成固定用例（含预期断言：各模块数量上下限、必含字段、防幻觉校验、信息守恒）。
- **`evals/run_eval.py`**：一键批量跑测并生成可读报告 `evals/last_report.md`。

```bash
# 全量回归评测（改完 Prompt 或后处理代码必跑）
./backend/.venv/bin/python evals/run_eval.py

# 单跑某一条快速调试
./backend/.venv/bin/python evals/run_eval.py --case case_02

# 横向对比不同模型（如 2B vs 4B）
./backend/.venv/bin/python evals/run_eval.py --model qwen3.5:2b
```

在本项目实战中，正是靠这套评测把 6 条用例从 **4/6 稳定迭代到 6/6**，同时把单条耗时从 67 秒压到 **4~10 秒**。

---

## 五、问题定位 10 秒速查表

| 遇到的现象 | 第一时间查哪里 | 最常见根因 & 对应解法 |
| :--- | :--- | :--- |
| 一直显示「等待首字输出」超过 30 秒 | 看 `2 · prompt` 的 `format` 与终端 `ollama ps` | 复杂 JSON Schema 编译卡死 → 改轻量 `format: "json"`；或 8G 内存 Swap → 降 `num_ctx=2048` / 换 `2b` |
| 吐字速度正常（10+ tok/s）但总耗时 1 分钟 | 看 `3 · model` 的 `output_tokens` | 输出 token 太多（在让模型抄全文）→ 精简输出字段，正文交给代码复用 |
| 请求本地 Ollama 报错 `socksio` / 连不上 | 检查终端代理变量 `env \| grep -i proxy` | 本地流量误走了系统代理 → `httpx` 加 `trust_env=False`，`curl` 加 `--noproxy '*'` |
| 某段内容被错分到别的模块（如命令变待办） | 展开 `2 · prompt` 和 `3 · model` | Prompt 缺少负例边界 → 明确写出“什么绝对不是该模块”，并加进 `evals/cases.json` |
| 原文里的某几行拆完不见了 | 看 `4 · verify` 和「未知 / 待归类」 | 小模型偷懒概括或静默丢行 → 不让模型重写正文 + 代码层行级守恒兜底 |
| 页面改动不生效 / 按钮没出现 | 浏览器开发者工具或检查 `frontend/dist` | 忘了 `npm run build` 或浏览器缓存旧 JS → 重新构建后 `Cmd + Shift + R` 强刷 |

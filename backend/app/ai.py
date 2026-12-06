"""
AI 核心引擎模块：负责把用户的随手粘贴整理为「固定大类 + 受控标签 + 漂亮 Markdown」。

核心技术亮点（推荐初学者精读）：
1. Context Injection（上下文记忆注入）：调用模型前先查数据库 Top 25 高频标签塞进 Prompt，避免标签碎片化；
2. 纯文本流式协议（CATEGORY / TITLE / TAGS / --- / Markdown）：绕开复杂 JSON Schema 的 GBNF 编译卡死，既快又稳；
3. 流式输出（stream=True）+ 实时 Execution Trace：每 0.5 秒上报一次吞吐 tok/s 与原始流，把黑盒变成白盒；
4. 代码护栏（Guardrails）：大小写标签归一化、大类白名单兜底、URL 下划线反斜杠还原、原文链接防漏补回。
"""

import asyncio
import json
import os
import re
import time
from typing import Any, Callable, Optional

import httpx

from .db import CATEGORIES, get_existing_tags, infer_category_by_rules

# 本地 Ollama 服务地址与默认模型（8G Apple Silicon Mac 首选 4B 量化模型）
OLLAMA_BASE_URL = os.environ.get("OLLAMA_BASE_URL", "http://localhost:11434")
DEFAULT_MODEL = os.environ.get("OLLAMA_MODEL", "qwen3.5:4b")

# 运行时可调推理参数（前端左下角可切换模型，针对 8G 内存做过专项防 Swap 调优）
AI_CONFIG: dict[str, Any] = {
    "model": DEFAULT_MODEL,
    "keep_alive": "15s",   # 处理完 15 秒自动释放显存，待机零占用
    "num_ctx": 2048,       # 锁定上下文窗口为 2048，避免 KV Cache 吃掉过多内存
    "think": False,        # 关闭 Qwen3/3.5 隐藏思考模式，大幅减少等待耗时
    "auto_process": True,  # 粘贴保存后自动入队后台整理
}


# 超过该字数的笔记（如直接拖入的长篇 .md 文档）自动启用「长文无损模式」：
# 仅让本地 4B 模型提取 CATEGORY / TITLE / TAGS，正文 100% 保留原稿，避免 num_ctx/num_predict 截断丢字。
LONG_DOC_THRESHOLD = 1500


def _build_long_doc_digest(text: str) -> str:
    """为长文档构造供分类打标用的精简摘要：开头 1000 字 + 全文各级 Markdown 标题提纲。"""
    head = text[:1000].strip()
    headings = [
        ln.strip()
        for ln in text.splitlines()
        if re.match(r"^#{1,3}\s+\S", ln.strip())
    ]
    outline = "\n".join(headings[:40])
    if outline:
        return f"【全文标题大纲】\n{outline}\n\n【开头正文摘录】\n{head}"
    return head


def build_meta_only_prompt(existing_tags: list[str]) -> str:
    """长文无损模式专用 System Prompt：只输出 3 行元信息头，不重写正文。"""
    cats_str = " / ".join(CATEGORIES)
    tags_hint = (
        f"【已有标签库（优先复用，语义相近时直接复用不要造同义新词）】：{', '.join(existing_tags)}\n"
        if existing_tags
        else ""
    )
    return (
        "你是专业的个人笔记分类助手。请根据用户提供的长文档大纲与开头摘录，完成两级分类、标题提炼和打标。\n"
        f"固定大类（只能从这 {len(CATEGORIES)} 个里严格选 1 个）：{cats_str}\n"
        f"{tags_hint}"
        "严格只输出以下 3 行（不要输出正文，不要加任何多余解释）：\n"
        "CATEGORY: <从固定大类中选 1 个>\n"
        "TITLE: <一句简短准确的中文标题，18字以内>\n"
        "TAGS: <1到3个与主题直接相关的简短标签，用英文逗号分隔；优先复用已有标签库；若无法判断则只输出：未分类>"
    )


def build_tag_and_format_prompt(existing_tags: list[str]) -> str:
    """
    动态构建 System Prompt（核心技巧：Context Injection 动态记忆注入）。

    为什么要动态拼接 existing_tags？
    - 如果不告诉模型库里已经有哪些标签，17 篇笔记就能造出 #git、#Git、#NodeJS、#Node.js 等几十个重复标签；
    - 把高频标签注入 Prompt 并要求“优先复用”，同时禁止在 Prompt 里写死具体业务示例词（防 Example Leakage 示例泄露）。
    """
    cats_str = " / ".join(CATEGORIES)
    tags_hint = (
        f"【已有标签库（优先复用，语义相近时直接复用不要造同义新词）】：{', '.join(existing_tags)}\n"
        if existing_tags
        else ""
    )
    return (
        "你是专业的个人笔记整理助手。请对用户粘贴的内容完成三件事：归入固定大类 + 打标分类 + 输出漂亮的 Markdown 排版。\n"
        f"固定大类（只能从这 {len(CATEGORIES)} 个里严格选 1 个）：{cats_str}\n"
        f"{tags_hint}"
        "严格按以下格式输出（不要加任何多余开场白或结束语）：\n"
        "CATEGORY: <从固定大类中选 1 个>\n"
        "TITLE: <一句简短准确的中文标题，15字以内>\n"
        "TAGS: <1到3个与原文主题直接相关的简短标签，用英文逗号分隔；优先复用已有标签库；若无法判断则只输出：未分类>\n"
        "---\n"
        "<这里开始直接输出排版漂亮的 Markdown 正文>\n\n"
        "排版铁律：\n"
        "1. 100% 保留原文的每一条信息、网址链接、提取码、账号、密码、命令、数字和细节，严禁删减、省略或篡改！\n"
        "2. 合理使用标题层级（## / ###）、无序/有序列表、表格和粗体强调关键词，让原本杂乱的文本变得清晰美观。\n"
        "3. 【指令格式必须统一】所有可执行终端命令（如 git、npm、scp、ssh、node、python、docker、curl、brew 等，哪怕只有短短几个字如 git init）一律统一使用围栏代码块（```bash ... ```）展示，严禁把命令写成行内反引号 `git init`！行内反引号只用于单个文件名、变量名或参数名。\n"
        "4. 网址链接必须保持原样完整，不要截断路径，也不要破坏下划线。\n"
        "5. TAGS 必须严格根据用户这段文本的实际主题提炼，严禁编造与原文无关的标签。"
    )


def _unescape_urls(text: str) -> str:
    """
    代码护栏 1：修复 Turndown 等 Markdown 转换器把 URL 里的下划线 `_` 转义成 `\\_` 的问题。
    例如把 `https://example.com/a\\_b` 还原为 `https://example.com/a_b`，防止点开 404。
    """
    if not text:
        return ""
    return re.sub(r"https?://[^\s)>\]\"'`]+", lambda m: m.group(0).replace("\\_", "_"), text)


def parse_tagged_markdown(
    model_output: str,
    raw_text: str,
    base_markdown: str,
    existing_tags: Optional[list[str]] = None,
) -> dict[str, Any]:
    """
    解析模型流式输出（CATEGORY / TITLE / TAGS / --- / Markdown 正文）并执行 4 层代码护栏：
    1. 容错解析：即使模型漏写 `---` 分隔线或外层套了 ```markdown 代码块，也能正常提取；
    2. 标签大小写归一化：库里已有 `Git`，模型输出 `git` 时自动复用 `Git`；
    3. 大类白名单兜底：模型输出的分类不在固定 6 大类里时，用规则推断兜底；
    4. URL 完整性审计：逐条核对原文里的 http/https 链接，万一模型漏掉则自动补回文末。
    """
    text = (model_output or "").strip()
    # 护栏：剥离模型偶尔在外层多套的 ```markdown ... ``` 包裹
    if text.startswith("```"):
        text = re.sub(r"^```(?:markdown|md)?\s*\n?", "", text)
        text = re.sub(r"\n?```\s*$", "", text).strip()

    category = ""
    title = ""
    tags: list[str] = []
    body = text

    def parse_header_lines(header_lines: list[str]) -> list[str]:
        nonlocal category, title, tags
        leftovers = []
        for ln in header_lines:
            s = ln.strip()
            if re.match(r"^CATEGORY\s*[:：]", s, re.I):
                category = re.sub(r"^CATEGORY\s*[:：]\s*", "", s, flags=re.I).strip(" #*\"'[]<>")
            elif re.match(r"^TITLE\s*[:：]", s, re.I):
                title = re.sub(r"^TITLE\s*[:：]\s*", "", s, flags=re.I).strip(" #*\"'《》")
            elif re.match(r"^TAGS?\s*[:：]", s, re.I):
                raw_tags = re.sub(r"^TAGS?\s*[:：]\s*", "", s, flags=re.I).strip()
                # 兼容中英文逗号、顿号、竖线、斜杠分隔
                tags = [
                    t.strip(" #[]\"'，,、")
                    for t in re.split(r"[,，、|/]+", raw_tags)
                    if t.strip(" #[]\"'，,、")
                ]
            else:
                leftovers.append(ln)
        return leftovers

    # 优先按标准 `---` 分隔线切分元信息头和 Markdown 正文
    if "---" in text:
        head, rest = text.split("---", 1)
        parse_header_lines(head.splitlines())
        body = rest.strip()
    else:
        # 兜底：若模型忘了写 `---`，只扫描前 6 行提取元信息，其余全归正文
        lines = text.splitlines()
        body_lines = parse_header_lines(lines[:6]) + lines[6:]
        body = "\n".join(body_lines).strip()

    body = _unescape_urls(body)
    if not body:
        body = _unescape_urls(base_markdown.strip() or raw_text.strip())

    # 标题兜底：模型未输出标题时截取原文第一行非空文本
    if not title:
        first_line = next((ln.strip(" #-*") for ln in raw_text.splitlines() if ln.strip()), "随手笔记")
        title = first_line[:24]

    # 标签大小写归一化 + 去重（最多保留 4 个）
    canonical_map = {t.lower(): t for t in (existing_tags or [])}
    dedup_tags: list[str] = []
    seen_lower: set[str] = set()
    for t in tags:
        clean_t = t[:16]
        low = clean_t.lower()
        if clean_t and low not in seen_lower:
            seen_lower.add(low)
            dedup_tags.append(canonical_map.get(low, clean_t))
    if not dedup_tags:
        dedup_tags = ["未分类"]
    dedup_tags = dedup_tags[:4]

    # 大类白名单校验：只允许 6 个固定大类，否则用本地关键词规则兜底
    if category not in CATEGORIES:
        category = infer_category_by_rules(title, raw_text, dedup_tags)

    # URL 防漏护栏：确保原文中的每条外网链接都没有被模型省略或截断
    rescued_urls: list[str] = []
    for m in re.finditer(r"https?://[^\s\)\]）>，,；;\"'<>]+", raw_text):
        u = m.group(0).rstrip(".,;:!?")
        if u not in body:
            rescued_urls.append(u)
    if rescued_urls:
        body = body.rstrip() + "\n\n### 原文链接补充\n" + "\n".join(f"- {u}" for u in rescued_urls)

    return {
        "category": category,
        "title": title,
        "tags": dedup_tags,
        "markdown_content": body,
        "rescued_urls": rescued_urls,
    }


async def get_ollama_status() -> dict[str, Any]:
    """探测本机 Ollama 服务是否在线以及已安装模型列表（trust_env=False 强制绕过系统代理）。"""
    try:
        async with httpx.AsyncClient(timeout=3.0, trust_env=False) as client:
            resp = await client.get(f"{OLLAMA_BASE_URL}/api/tags")
            resp.raise_for_status()
            payload = resp.json()
            models = [m.get("name", "") for m in payload.get("models", []) if m.get("name")]
            current_model = AI_CONFIG["model"]
            model_available = any(
                m == current_model or m.startswith(f"{current_model}:") for m in models
            )
            return {
                "connected": True,
                "base_url": OLLAMA_BASE_URL,
                "models": models,
                "current_model": current_model,
                "model_available": model_available,
                "config": dict(AI_CONFIG),
            }
    except Exception as e:
        return {
            "connected": False,
            "base_url": OLLAMA_BASE_URL,
            "models": [],
            "current_model": AI_CONFIG["model"],
            "model_available": False,
            "config": dict(AI_CONFIG),
            "error": str(e),
        }


async def format_and_tag_with_ollama(
    raw_text: str,
    raw_html: str,
    base_markdown: str,
    on_trace: Optional[Callable[[list[dict[str, Any]]], None]] = None,
) -> tuple[dict[str, Any], int, str, list[dict[str, Any]]]:
    """
    主执行流水线：读取原文 -> 注入已有标签记忆 -> 流式调用 Ollama -> 解析并执行护栏校验。
    通过 on_trace 回调把每一步状态实时写入 SQLite，供前端暗色「执行记录」面板展示。
    """
    model = AI_CONFIG["model"]
    trace: list[dict[str, Any]] = []

    def emit():
        if on_trace:
            on_trace(list(trace))

    # ===== Step 1: ingest + Context Injection =====
    # 若粘贴带 HTML 富文本，则优先使用前端 Turndown 清洗过的 base_markdown（去重只传一份，减少 Prefill 耗时）
    clean_input = _unescape_urls(base_markdown.strip()) if (raw_html and base_markdown.strip()) else raw_text.strip()
    is_long_doc = len(clean_input) > LONG_DOC_THRESHOLD
    model_input = _build_long_doc_digest(clean_input) if is_long_doc else clean_input
    existing_tags = get_existing_tags(limit=25)
    trace.append(
        {
            "step": 1,
            "stage": "ingest",
            "title": (
                "读取长文档 & 启用无损分类模式 (Context Injection)"
                if is_long_doc
                else "读取原文 & 注入已有标签记忆 (Context Injection)"
            ),
            "status": "done",
            "duration_ms": 1,
            "summary": (
                f"原文 {len(clean_input)} 字 > {LONG_DOC_THRESHOLD} 字 · 正文 100% 原样保留，仅提取大类/标题/标签"
                if is_long_doc
                else f"原文 {len(raw_text)} 字 · 注入 {len(existing_tags)} 个已有高频标签"
            ),
            "detail": {
                "raw_text_chars": len(raw_text),
                "clean_input_chars": len(clean_input),
                "long_doc_lossless_mode": is_long_doc,
                "has_html": bool(raw_html),
                "categories": CATEGORIES,
                "injected_existing_tags": existing_tags,
            },
        }
    )
    emit()

    # ===== Step 2: 组装发给 Ollama 的完整请求体 =====
    system_prompt = (
        build_meta_only_prompt(existing_tags)
        if is_long_doc
        else build_tag_and_format_prompt(existing_tags)
    )
    options = {
        "num_ctx": int(AI_CONFIG["num_ctx"]),
        "num_predict": 160 if is_long_doc else 1600,  # 长文模式只输出 3 行元信息，几秒完成且零截断
        "repeat_penalty": 1.12,  # 轻度重复惩罚，避免命令行列表复读
        "temperature": 0.15,     # 低温保证分类与排版稳定
    }
    payload: dict[str, Any] = {
        "model": model,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": model_input},
        ],
        "stream": True,  # 开启流式输出，实时展示吐字进度和 tok/s
        "think": bool(AI_CONFIG["think"]),
        "keep_alive": AI_CONFIG["keep_alive"],
        "options": options,
    }

    trace.append(
        {
            "step": 2,
            "stage": "prompt",
            "title": (
                "组装精简元信息请求体 (大纲 + 开头摘录)"
                if is_long_doc
                else "组装发给大模型的请求体 (system + user 文档)"
            ),
            "status": "done",
            "duration_ms": 1,
            "summary": f"送入模型 {len(model_input)} 字 · num_ctx={options['num_ctx']} · num_predict={options['num_predict']}",
            "detail": {
                "endpoint": f"POST {OLLAMA_BASE_URL}/api/chat",
                "model": model,
                "long_doc_lossless_mode": is_long_doc,
                "keep_alive": AI_CONFIG["keep_alive"],
                "options": options,
                "messages": payload["messages"],
            },
        }
    )
    emit()

    # ===== Step 3: 流式调用本地模型（NDJSON 逐行读取） =====
    model_step: dict[str, Any] = {
        "step": 3,
        "stage": "model",
        "title": (
            f"大模型提取大类/标题/标签 ({model})"
            if is_long_doc
            else f"大模型两级分类 & 流式 Markdown 排版 ({model})"
        ),
        "status": "running",
        "duration_ms": 0,
        "summary": "已发送 POST /api/chat，等待首字输出...",
        "detail": {"raw_stream": ""},
    }
    trace.append(model_step)
    emit()

    t0 = time.perf_counter()
    chunks: list[str] = []
    chunk_count = 0
    last_emit_ts = t0
    prompt_tokens = 0
    eval_tokens = 0
    eval_duration_ns = 0

    # trust_env=False 非常关键：防止 Mac 开梯子/SOCKS 代理时拦截本机 localhost 请求
    # 超时策略：只要模型还在持续吐字就不掐断，仅拦截“等待首字超 90s”或“吐字中途卡死 30s 无输出”
    FIRST_TOKEN_TIMEOUT = 90.0
    STREAM_IDLE_TIMEOUT = 30.0
    timeout = httpx.Timeout(connect=10.0, read=FIRST_TOKEN_TIMEOUT + 5.0, write=10.0, pool=10.0)
    async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
        async with client.stream("POST", f"{OLLAMA_BASE_URL}/api/chat", json=payload) as resp:
            if resp.status_code >= 400:
                body = (await resp.aread()).decode("utf-8", errors="ignore")
                model_step["status"] = "error"
                model_step["summary"] = f"HTTP {resp.status_code}"
                model_step["detail"] = {"error": body[:500]}
                emit()
                raise RuntimeError(f"Ollama 错误 ({resp.status_code}): {body[:300]}")

            # Ollama 流式接口每行返回一个 JSON 对象，最后一行的 done=true 附带精确 token 统计
            line_iter = resp.aiter_lines().__aiter__()
            while True:
                wait_limit = FIRST_TOKEN_TIMEOUT if chunk_count == 0 else STREAM_IDLE_TIMEOUT
                try:
                    line = await asyncio.wait_for(line_iter.__anext__(), timeout=wait_limit)
                except StopAsyncIteration:
                    break
                except asyncio.TimeoutError:
                    elapsed_ms = int((time.perf_counter() - t0) * 1000)
                    reason = (
                        f"等待首字输出超过 {int(FIRST_TOKEN_TIMEOUT)} 秒无响应（模型冷加载或 Prefill 卡住）"
                        if chunk_count == 0
                        else f"吐字中断：已生成 {chunk_count} tokens 后连续 {int(STREAM_IDLE_TIMEOUT)} 秒无新字输出"
                    )
                    model_step["status"] = "error"
                    model_step["duration_ms"] = elapsed_ms
                    model_step["summary"] = reason
                    model_step["detail"] = {
                        "error": reason,
                        "stream_tokens": chunk_count,
                        "raw_stream": "".join(chunks)[-1800:],
                    }
                    emit()
                    raise RuntimeError(reason)

                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                delta = obj.get("message", {}).get("content", "")
                if delta:
                    chunks.append(delta)
                    chunk_count += 1
                if obj.get("done"):
                    prompt_tokens = int(obj.get("prompt_eval_count") or 0)
                    eval_tokens = int(obj.get("eval_count") or chunk_count)
                    eval_duration_ns = int(obj.get("eval_duration") or 0)

                # 节流：每 0.5 秒更新一次数据库里的 Trace，既能让前端看到实时进度又不会打爆 SQLite
                now = time.perf_counter()
                if now - last_emit_ts >= 0.5:
                    elapsed = now - t0
                    speed = chunk_count / elapsed if elapsed > 0 else 0
                    model_step["duration_ms"] = int(elapsed * 1000)
                    model_step["summary"] = f"流式吐字中 · {chunk_count} tokens · {speed:.1f} tok/s"
                    model_step["detail"] = {
                        "stream_tokens": chunk_count,
                        "raw_stream": "".join(chunks)[-1800:],
                    }
                    emit()
                    last_emit_ts = now

    elapsed_ms = int((time.perf_counter() - t0) * 1000)
    content = "".join(chunks).strip()
    # 优先使用 Ollama 返回的纯推理耗时 eval_duration_ns 计算精准吞吐（不含模型冷加载时间）
    tok_per_sec = (
        (eval_tokens / (eval_duration_ns / 1e9))
        if eval_duration_ns > 0 and eval_tokens > 0
        else (chunk_count / max(elapsed_ms / 1000.0, 0.01))
    )

    if not content:
        model_step["status"] = "error"
        model_step["duration_ms"] = elapsed_ms
        model_step["summary"] = "模型返回内容为空"
        emit()
        raise RuntimeError("Ollama 返回内容为空")

    model_step["status"] = "done"
    model_step["duration_ms"] = elapsed_ms
    model_step["summary"] = (
        f"输入 {prompt_tokens} tok → 输出 {eval_tokens or chunk_count} tok · {tok_per_sec:.1f} tok/s"
    )
    model_step["detail"] = {
        "prompt_tokens": prompt_tokens,
        "output_tokens": eval_tokens or chunk_count,
        "tok_per_sec": round(tok_per_sec, 1),
        "raw_output": content[:3000],
    }
    emit()

    # ===== Step 4: 解析结构化头部并运行代码护栏 =====
    t_ver = time.perf_counter()
    parsed = parse_tagged_markdown(content, raw_text, base_markdown, existing_tags=existing_tags)
    if is_long_doc:
        # 长文无损模式：强制保留完整原始 Markdown，杜绝任何截断或漏字
        parsed["markdown_content"] = clean_input
        parsed["rescued_urls"] = []
    ver_ms = int((time.perf_counter() - t_ver) * 1000)
    rescued = parsed["rescued_urls"]

    trace.append(
        {
            "step": 4,
            "stage": "verify",
            "title": "解析大类/标签 & 大小写归一化校验",
            "status": "warn" if rescued else "done",
            "duration_ms": ver_ms,
            "summary": (
                f"[{parsed['category']}] · {', '.join(parsed['tags'])}"
                + (f" · 补回 {len(rescued)} 条链接" if rescued else "")
            ),
            "detail": {
                "category": parsed["category"],
                "title": parsed["title"],
                "tags": parsed["tags"],
                "rescued_urls": rescued,
            },
        }
    )
    emit()

    return parsed, elapsed_ms, model, trace

"""
双引擎 Hybrid RAG（混合检索增强生成）对比实验室
移植并扩展自 blog_backend/app/agent/rag.py，零重型向量数据库依赖，直接基于 SQLite 运行。

初学者推荐精读顺序：
1. 数学基础：normalize_vector（L2 归一化） -> cosine_similarity（余弦相似度）
2. 切块器：chunk_markdown（标题感知，跳过代码块内 # 注释） -> _split_long_block（段落聚合 + 滑窗重叠）
3. 向量化：embed_local_ollama（本地） vs embed_cloud_gemini（云端 768 维）
4. 离线建索引：reindex_notes（SHA-256 指纹增量跳过 + Contextual Chunking）
5. 在线混合召回：_hybrid_retrieve（向量相似度 + SQLite FTS5 + RRF 倒数排名融合）
6. 增强生成：ask_rag（拼接参考切片 Prompt -> 生成带 [#ID] 引用的回答 + 完整执行轨迹）
"""

import hashlib
import json
import math
import os
from pathlib import Path
import re
import time
from typing import Any

import httpx

from .ai import AI_CONFIG, OLLAMA_BASE_URL
from .db import get_conn, row_to_dict, search_all

# 单个切片目标最大字符数：太短丢上下文，太长会把多个话题混在一起稀释语义
CHUNK_SIZE = 550
# 相邻切片重叠字符数（Overlap）：下一块开头复用上一块末尾 80 字，防止关键句子被拦腰截断
CHUNK_OVERLAP = 80

RAG_CONFIG_PATH = Path(__file__).resolve().parent.parent / "data" / "rag_config.json"
_PERSIST_KEYS = ("local_embed_model", "cloud_embed_model", "cloud_chat_model", "gemini_api_key")

# 双引擎配置（可在前端「RAG 问答对比 -> 配置 Gemini Key」实时修改，自动持久化到 backend/data/rag_config.json）
RAG_CONFIG: dict[str, Any] = {
    "local_embed_model": os.environ.get("LOCAL_EMBED_MODEL", "bge-m3"),
    "cloud_embed_model": os.environ.get("GEMINI_EMBEDDING_MODEL", "gemini-embedding-001"),
    "cloud_embed_dim": 768,  # 768 维在召回精度与 SQLite 存储体积之间最均衡
    "cloud_chat_model": os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite"),
    "gemini_api_key": os.environ.get("GEMINI_API_KEY", "").strip(),
}


def load_rag_config() -> None:
    """启动或重载时从本机 backend/data/rag_config.json 恢复用户上次保存的模型与 API Key。"""
    if not RAG_CONFIG_PATH.exists():
        return
    try:
        saved = json.loads(RAG_CONFIG_PATH.read_text(encoding="utf-8"))
        if isinstance(saved, dict):
            for k in _PERSIST_KEYS:
                val = saved.get(k)
                if isinstance(val, str) and (val.strip() or k == "gemini_api_key"):
                    RAG_CONFIG[k] = val.strip()
    except Exception:
        pass


def save_rag_config() -> None:
    """把当前 RAG 模型与 API Key 持久化到本机 backend/data/rag_config.json（仅本机用户可读 0600）。"""
    RAG_CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = {k: RAG_CONFIG.get(k, "") for k in _PERSIST_KEYS}
    RAG_CONFIG_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        os.chmod(RAG_CONFIG_PATH, 0o600)
    except OSError:
        pass


load_rag_config()

GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta"


CHUNKER_VERSION = "v2-merge"


def _content_hash(category: str, title: str, content: str) -> str:
    """计算笔记内容的 SHA-256 指纹（含切块器版本），用于增量建索引时跳过未改动的笔记，省时省额度。"""
    payload = f"{CHUNKER_VERSION}\n{category}\n{(title or '').strip()}\n{(content or '').strip()}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def normalize_vector(vec: list[float]) -> list[float]:
    """
    L2 归一化：把向量缩放到模长为 1 的单位向量。
    好处：
    1. gemini-embedding-001 降维到 768 维时，官方要求必须手动归一化；
    2. 归一化后，余弦相似度 cos(A, B) 直接等价于点积 sum(a*b)，检索时无需重复开平方。
    """
    norm = math.sqrt(sum(float(x) * float(x) for x in vec))
    if norm <= 1e-12:
        return [0.0 for _ in vec]
    # 保留 6 位小数即可满足检索精度，同时显著减小 SQLite 里 JSON 字符串的体积
    return [round(float(x) / norm, 6) for x in vec]


def cosine_similarity(a: list[float], b: list[float]) -> float:
    """计算两个单位向量的余弦相似度（范围 [-1, 1]，越接近 1 表示两段话语义越相近）。"""
    if not a or not b or len(a) != len(b):
        return 0.0
    return sum(x * y for x, y in zip(a, b))


def _split_long_block(text: str, chunk_size: int = CHUNK_SIZE, overlap: int = CHUNK_OVERLAP) -> list[str]:
    """
    对超长章节做二级切分：
    - 优先按空行（自然段落）聚合，尽量不把一段完整的话切碎；
    - 如果单个段落本身就超长（例如大段代码或长表格），再按步长滑窗切分并保留 overlap 重叠尾部。
    """
    clean = (text or "").strip()
    if not clean:
        return []
    if len(clean) <= chunk_size:
        return [clean]

    paragraphs = [p.strip() for p in re.split(r"\n{2,}", clean) if p.strip()]
    chunks: list[str] = []
    buf = ""

    for para in paragraphs:
        # 情况 A：单段超过上限 -> 滑窗硬切
        if len(para) > chunk_size:
            if buf:
                chunks.append(buf)
                buf = ""
            step = max(100, chunk_size - overlap)
            for start in range(0, len(para), step):
                part = para[start : start + chunk_size].strip()
                if part:
                    chunks.append(part)
                if start + chunk_size >= len(para):
                    break
            continue

        # 情况 B：把短段落合并进当前缓冲区，直到接近 chunk_size
        candidate = f"{buf}\n\n{para}" if buf else para
        if len(candidate) <= chunk_size:
            buf = candidate
        else:
            if buf:
                chunks.append(buf)
            # 截取上一块末尾 overlap 个字符作为新块的上下文衔接
            tail = buf[-overlap:].strip() if (buf and overlap > 0) else ""
            buf = f"{tail}\n\n{para}".strip() if (tail and len(tail) + len(para) + 2 <= chunk_size) else para

    if buf:
        chunks.append(buf)
    return chunks


def chunk_markdown(title: str, content: str) -> list[dict[str, str]]:
    """
    Markdown 标题感知切块器（带相邻短小节自动合并，避免把游记/列表切得过碎）：
    1. 维护 in_code_block 标志，防止把 ```bash 代码块里的 `# 注释` 误当成章节标题；
    2. 遇到 1~3 级标题（# / ## / ###）时切出独立小节，并保留小节标题；
    3. 每个小节经由 _split_long_block 控制单块上限；
    4. 相邻短切片若合并后总字数 <= CHUNK_SIZE，自动合并成同一语义块，减少碎片化。
    """
    text = (content or "").replace("\r\n", "\n").strip()
    if not text:
        return [{"heading": title or "", "content": title or ""}] if title else []

    sections: list[tuple[str, str, list[str]]] = []
    cur_heading = (title or "").strip()
    cur_heading_line = ""
    cur_lines: list[str] = []
    in_code_block = False

    for line in text.split("\n"):
        stripped = line.strip()
        if stripped.startswith("```"):
            in_code_block = not in_code_block
            cur_lines.append(line)
            continue
        if not in_code_block:
            hm = re.match(r"^(#{1,3})\s+(.+?)\s*$", stripped)
            if hm:
                if cur_lines and "\n".join(cur_lines).strip():
                    sections.append((cur_heading, cur_heading_line, cur_lines))
                cur_heading = hm.group(2).strip()[:180]
                cur_heading_line = stripped
                cur_lines = []
                continue
        cur_lines.append(line)

    if cur_lines and "\n".join(cur_lines).strip():
        sections.append((cur_heading, cur_heading_line, cur_lines))

    raw_chunks: list[dict[str, str]] = []
    for heading, heading_line, lines in sections:
        body = "\n".join(lines).strip()
        block = f"{heading_line}\n{body}".strip() if heading_line else body
        for part in _split_long_block(block):
            raw_chunks.append({"heading": heading, "content": part})

    # 合并相邻短小节：只要总字数未超过 CHUNK_SIZE 就合并为一个完整块
    merged: list[dict[str, str]] = []
    for ch in raw_chunks:
        if (
            merged
            and len(merged[-1]["content"]) + len(ch["content"]) + 2 <= CHUNK_SIZE
        ):
            merged[-1]["content"] = f"{merged[-1]['content']}\n\n{ch['content']}"
            prev_h = merged[-1]["heading"]
            cur_h = ch["heading"]
            if cur_h and cur_h not in prev_h:
                merged[-1]["heading"] = f"{prev_h} / {cur_h}"[:180]
        else:
            merged.append(dict(ch))

    if not merged and title:
        merged.append({"heading": title, "content": title})
    return merged


# ==================== 1. 向量化（Embedding）双引擎 ====================


async def embed_local_ollama(texts: list[str]) -> list[list[float]]:
    """调用本地 Ollama /api/embed 生成向量（完全离线，trust_env=False 绕过系统代理）。"""
    if not texts:
        return []
    model = RAG_CONFIG["local_embed_model"]
    async with httpx.AsyncClient(timeout=60.0, trust_env=False) as client:
        resp = await client.post(
            f"{OLLAMA_BASE_URL}/api/embed",
            json={"model": model, "input": texts, "keep_alive": "15s"},
        )
        if resp.status_code >= 400:
            raise RuntimeError(
                f"本地 Embedding 失败 ({resp.status_code})，请确认已拉取模型 `ollama pull {model}`: {resp.text[:220]}"
            )
        data = resp.json()
        embeddings = data.get("embeddings") or []
        if len(embeddings) != len(texts):
            raise RuntimeError(f"Ollama Embedding 返回数量不匹配: 期望 {len(texts)} 实际 {len(embeddings)}")
        return [normalize_vector(v) for v in embeddings]


async def embed_cloud_gemini(texts: list[str], task_type: str = "RETRIEVAL_DOCUMENT") -> list[list[float]]:
    """
    调用 Google Gemini REST batchEmbedContents 批量生成 768 维向量。
    关键细节：
    - 非对称检索区分 taskType：建文档索引用 RETRIEVAL_DOCUMENT，用户提问用 RETRIEVAL_QUERY，能提升召回准确度；
    - 外网请求优先走系统代理（trust_env=True），若环境未装 socksio 则自动降级直连。
    """
    if not texts:
        return []
    api_key = (RAG_CONFIG.get("gemini_api_key") or "").strip()
    if not api_key:
        raise RuntimeError("未配置 GEMINI_API_KEY，请先在右上角点击「配置 Gemini Key」")

    model = RAG_CONFIG["cloud_embed_model"]
    dim = int(RAG_CONFIG["cloud_embed_dim"])
    url = f"{GEMINI_API_BASE}/models/{model}:batchEmbedContents"
    headers = {"Content-Type": "application/json", "x-goog-api-key": api_key}

    all_vecs: list[list[float]] = []
    batch_size = 32
    for start in range(0, len(texts), batch_size):
        batch = texts[start : start + batch_size]
        reqs = []
        for t in batch:
            item: dict[str, Any] = {
                "model": f"models/{model}",
                "content": {"parts": [{"text": t[:6000]}]},
                "outputDimensionality": dim,
            }
            if task_type and not model.startswith("gemini-embedding-2"):
                item["taskType"] = task_type
            reqs.append(item)

        try:
            async with httpx.AsyncClient(timeout=30.0, trust_env=True) as client:
                resp = await client.post(url, headers=headers, json={"requests": reqs})
        except ImportError:
            async with httpx.AsyncClient(timeout=30.0, trust_env=False) as client:
                resp = await client.post(url, headers=headers, json={"requests": reqs})

        if resp.status_code >= 400:
            raise RuntimeError(f"Gemini Embedding 错误 ({resp.status_code}): {resp.text[:260]}")
        data = resp.json()
        embeddings = data.get("embeddings") or []
        if len(embeddings) != len(batch):
            raise RuntimeError(f"Gemini Embedding 返回数量不匹配: {len(embeddings)} != {len(batch)}")
        for emb in embeddings:
            all_vecs.append(normalize_vector(emb.get("values") or []))
    return all_vecs


# ==================== 2. 离线增量索引（Indexing） ====================


async def reindex_notes(engine: str, force: bool = False) -> dict[str, Any]:
    """
    为指定引擎（local 或 cloud）增量构建向量索引：
    1. 对比 SHA-256 内容指纹，未改动的笔记直接跳过；
    2. 切块后采用 Contextual Chunking（拼接 分类+标题+章节+正文）送去算向量；
    3. 按 (engine, note_id) 隔离存储，让本地与云端两套向量库互不干扰、随时对比。
    """
    if engine not in ("local", "cloud"):
        raise ValueError("engine 必须是 local 或 cloud")

    embed_model = RAG_CONFIG["local_embed_model"] if engine == "local" else RAG_CONFIG["cloud_embed_model"]
    conn = get_conn()
    try:
        rows = conn.execute("SELECT id, category, title, content_md, tags FROM notes ORDER BY id ASC").fetchall()
        notes = [row_to_dict(r) for r in rows]
    finally:
        conn.close()

    indexed = 0
    skipped = 0
    total_chunks = 0
    errors: list[dict[str, Any]] = []
    t0 = time.perf_counter()

    for note in notes:
        nid = note["id"]
        cat = note.get("category") or "其他"
        title = note.get("title") or ""
        content = note.get("content_md") or ""
        chash = _content_hash(cat, title, content)

        # 增量检查：内容和模型都没变则跳过
        conn = get_conn()
        try:
            existing = conn.execute(
                "SELECT content_hash, embedding_model, COUNT(*) as cnt FROM note_chunks WHERE engine = ? AND note_id = ?",
                (engine, nid),
            ).fetchone()
            if (
                not force
                and existing
                and existing["cnt"] > 0
                and existing["content_hash"] == chash
                and existing["embedding_model"] == embed_model
            ):
                skipped += 1
                total_chunks += int(existing["cnt"])
                continue
        finally:
            conn.close()

        chunks = chunk_markdown(title, content)
        if not chunks:
            continue
        # Contextual Chunking：给每个切片补上大类、标题、章节名，避免孤立片段丢失语境
        embed_inputs = [
            f"分类：{cat}\n标题：{title}\n章节：{c['heading']}\n内容：{c['content']}" for c in chunks
        ]
        try:
            if engine == "local":
                vecs = await embed_local_ollama(embed_inputs)
            else:
                vecs = await embed_cloud_gemini(embed_inputs, task_type="RETRIEVAL_DOCUMENT")

            conn = get_conn()
            try:
                conn.execute("DELETE FROM note_chunks WHERE engine = ? AND note_id = ?", (engine, nid))
                for idx, (ch, vec) in enumerate(zip(chunks, vecs)):
                    conn.execute(
                        """
                        INSERT INTO note_chunks
                        (note_id, engine, chunk_index, heading, content, content_hash, embedding_model, embedding_json)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (nid, engine, idx, ch["heading"][:200], ch["content"], chash, embed_model, json.dumps(vec)),
                    )
                conn.commit()
                indexed += 1
                total_chunks += len(chunks)
            finally:
                conn.close()
        except Exception as e:
            errors.append({"note_id": nid, "title": title, "error": str(e)[:220]})
            if "GEMINI_API_KEY" in str(e) or "not found" in str(e).lower():
                break

    return {
        "engine": engine,
        "embed_model": embed_model,
        "total_notes": len(notes),
        "indexed": indexed,
        "skipped": skipped,
        "total_chunks": total_chunks,
        "elapsed_ms": int((time.perf_counter() - t0) * 1000),
        "errors": errors[:5],
    }


def get_rag_status() -> dict[str, Any]:
    """查询本地与云端两套向量库的索引覆盖率（供前端状态卡片展示）。"""
    conn = get_conn()
    try:
        total_notes = conn.execute("SELECT COUNT(*) FROM notes").fetchone()[0]

        def stats_for(eng: str) -> dict[str, Any]:
            chunks = conn.execute("SELECT COUNT(*) FROM note_chunks WHERE engine = ?", (eng,)).fetchone()[0]
            indexed_notes = conn.execute(
                "SELECT COUNT(DISTINCT note_id) FROM note_chunks WHERE engine = ?", (eng,)
            ).fetchone()[0]
            return {
                "engine": eng,
                "embed_model": RAG_CONFIG["local_embed_model"] if eng == "local" else RAG_CONFIG["cloud_embed_model"],
                "chat_model": AI_CONFIG["model"] if eng == "local" else RAG_CONFIG["cloud_chat_model"],
                "total_notes": total_notes,
                "indexed_notes": indexed_notes,
                "total_chunks": chunks,
                "ready": chunks > 0,
            }

        return {
            "local": stats_for("local"),
            "cloud": {
                **stats_for("cloud"),
                "has_api_key": bool((RAG_CONFIG.get("gemini_api_key") or "").strip()),
            },
        }
    finally:
        conn.close()


# ==================== 3. 在线混合召回（Hybrid Retrieval + RRF） ====================


async def _hybrid_retrieve(engine: str, query: str, top_k: int = 5) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """
    Hybrid 混合召回 = Query 向量化(Embedding 模型调用) + 向量相似度检索(Tool 1) + SQLite FTS5 全文检索(Tool 2) -> RRF 融合：
    - 向量检索擅长同义词与口语提问（如问“水费花了多少”命中“应缴水费”）；
    - FTS5 擅长精确专有名词（如搜 `ESP32`、`fetch-hot-gua.mjs`）；
    - RRF 公式：score = 1/(60 + vector_rank) + 1/(60 + fts_rank)，双路命中的结果排最前；
    - 同文限流：同一篇笔记最多占 2 个切片名额，防止一篇长文霸占所有上下文窗口。
    """
    t0 = time.perf_counter()
    embed_model = RAG_CONFIG["local_embed_model"] if engine == "local" else RAG_CONFIG["cloud_embed_model"]
    embed_endpoint = (
        f"POST {OLLAMA_BASE_URL}/api/embed"
        if engine == "local"
        else f"POST {GEMINI_API_BASE}/models/{embed_model}:batchEmbedContents"
    )

    conn = get_conn()
    try:
        rows = conn.execute(
            """
            SELECT c.*, n.title as note_title, n.category as note_category, n.tags as note_tags
            FROM note_chunks c
            JOIN notes n ON c.note_id = n.id
            WHERE c.engine = ?
            """,
            (engine,),
        ).fetchall()
    finally:
        conn.close()

    # 路径 A1：Embedding 模型调用（把用户问题转为向量）
    q_vec: list[float] = []
    embed_ms = 0
    embed_error = ""
    embed_called = False
    if rows:
        embed_called = True
        t_emb = time.perf_counter()
        try:
            q_vecs = (
                await embed_local_ollama([query])
                if engine == "local"
                else await embed_cloud_gemini([query], task_type="RETRIEVAL_QUERY")
            )
            q_vec = q_vecs[0] if q_vecs else []
        except Exception as e:
            embed_error = str(e)
        embed_ms = int((time.perf_counter() - t_emb) * 1000)
    else:
        embed_error = "当前引擎向量库为空，尚未构建索引"

    # 路径 A2：工具调用 #1 —— 向量余弦相似度检索
    t_vec = time.perf_counter()
    vector_hits: list[dict[str, Any]] = []
    min_sim = 0.22
    if rows and q_vec:
        scored = []
        for r in rows:
            vec = json.loads(r["embedding_json"])
            sim = cosine_similarity(q_vec, vec)
            scored.append((sim, r))
        scored.sort(key=lambda x: x[0], reverse=True)
        for sim, r in scored[: top_k * 3]:
            if sim < min_sim:  # 过滤低相关噪声
                continue
            vector_hits.append(
                {
                    "note_id": r["note_id"],
                    "note_title": r["note_title"],
                    "category": r["note_category"],
                    "heading": r["heading"],
                    "content": r["content"],
                    "vector_score": round(sim, 4),
                    "source": "vector",
                }
            )
    vector_search_ms = int((time.perf_counter() - t_vec) * 1000)

    # 路径 B：工具调用 #2 —— SQLite FTS5 关键词全文检索
    t_fts = time.perf_counter()
    fts_notes = search_all(query, limit=top_k).get("notes") or []
    fts_by_note = {n["id"]: n for n in fts_notes}
    fts_search_ms = int((time.perf_counter() - t_fts) * 1000)

    # 路径 C：RRF（Reciprocal Rank Fusion，常数 k=60）融合两路排名
    t_rrf = time.perf_counter()
    rrf_scores: dict[tuple[int, str], float] = {}
    items_map: dict[tuple[int, str], dict[str, Any]] = {}

    for rank, h in enumerate(vector_hits, 1):
        key = (h["note_id"], h["content"][:80])
        rrf_scores[key] = rrf_scores.get(key, 0.0) + 1.0 / (60 + rank)
        items_map[key] = h

    for rank, n in enumerate(fts_notes, 1):
        snippet = (n.get("content_md") or "")[:550]
        existing_keys = [k for k in items_map if k[0] == n["id"]]
        if existing_keys:
            # 该笔记在向量和 FTS5 双路均命中 -> 叠加 RRF 分数并标记为 hybrid
            k0 = existing_keys[0]
            rrf_scores[k0] = rrf_scores.get(k0, 0.0) + 1.0 / (60 + rank)
            items_map[k0]["source"] = "hybrid"
        else:
            key = (n["id"], snippet[:80])
            rrf_scores[key] = rrf_scores.get(key, 0.0) + 1.0 / (60 + rank)
            items_map[key] = {
                "note_id": n["id"],
                "note_title": n.get("title") or "",
                "category": n.get("category") or "其他",
                "heading": n.get("title") or "",
                "content": snippet,
                "vector_score": 0.0,
                "source": "fts5",
            }

    # 按 RRF 总分降序截断 Top-K，支持动态放宽同文限流：
    # - 默认每篇笔记最多占 2 个名额（保证多篇笔记的多样性）
    # - 若高分候选结果高度集中在同一篇笔记（例如 Top 3 中至少 2 条属于同一篇笔记），
    #   说明用户在针对该篇笔记追问/总结，自动将该篇的切片上限放宽至 4，避免漏答！
    ranked_keys = sorted(rrf_scores.keys(), key=lambda k: rrf_scores[k], reverse=True)
    dominant_note_id: int | None = None
    max_per_note = 2
    relax_reason = "默认同文上限 2（保证多篇笔记多样性）"
    if ranked_keys:
        top3_nids = [items_map[k]["note_id"] for k in ranked_keys[:3]]
        top1_nid = top3_nids[0]
        if top3_nids.count(top1_nid) >= 2:
            dominant_note_id = top1_nid
            max_per_note = 4
            relax_reason = f"高分结果集中于笔记 #{top1_nid}（Top3 占 {top3_nids.count(top1_nid)} 条），同文上限动态放宽至 4"

    final_hits: list[dict[str, Any]] = []
    per_note: dict[int, int] = {}
    for k in ranked_keys:
        it = items_map[k]
        nid = it["note_id"]
        limit_for_note = max_per_note if (dominant_note_id is not None and nid == dominant_note_id) else 2
        if per_note.get(nid, 0) >= limit_for_note:
            continue
        per_note[nid] = per_note.get(nid, 0) + 1
        it["rrf_score"] = round(rrf_scores[k], 4)
        final_hits.append(it)
        if len(final_hits) >= top_k:
            break
    rrf_ms = int((time.perf_counter() - t_rrf) * 1000)

    meta = {
        "retrieve_ms": int((time.perf_counter() - t0) * 1000),
        "total_chunks_scanned": len(rows),
        "vector_hits": len(vector_hits),
        "fts_hits": len(fts_by_note),
        "embed_error": embed_error,
        "embed_called": embed_called,
        "embed_model": embed_model,
        "embed_endpoint": embed_endpoint,
        "embed_ms": embed_ms,
        "embed_dim": len(q_vec),
        "embed_preview": q_vec[:6],
        "vector_search_ms": vector_search_ms,
        "min_similarity": min_sim,
        "vector_top_hits": [
            {
                "note_id": h["note_id"],
                "title": h["note_title"],
                "heading": h["heading"],
                "vector_score": h["vector_score"],
            }
            for h in vector_hits[:top_k]
        ],
        "fts_search_ms": fts_search_ms,
        "fts_top_hits": [
            {"note_id": n["id"], "title": n.get("title") or ""}
            for n in fts_notes[:top_k]
        ],
        "rrf_ms": rrf_ms,
        "max_per_note": max_per_note,
        "dominant_note_id": dominant_note_id,
        "relax_reason": relax_reason,
    }
    return final_hits, meta


# ==================== 4. 增强生成（Generation）双引擎 ====================


async def _generate_answer_local(system_prompt: str, user_prompt: str) -> tuple[str, int, str, dict[str, Any]]:
    """调用本地 Ollama 生成 RAG 回答（num_ctx=3072 以容纳多段召回切片）。"""
    model = AI_CONFIG["model"]
    endpoint = f"POST {OLLAMA_BASE_URL}/api/chat"
    options = {"num_ctx": 3072, "num_predict": 800, "temperature": 0.0}
    t0 = time.perf_counter()
    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "stream": False,
        "think": False,
        "keep_alive": "15s",
        "options": options,
    }
    async with httpx.AsyncClient(timeout=90.0, trust_env=False) as client:
        resp = await client.post(f"{OLLAMA_BASE_URL}/api/chat", json=payload)
        if resp.status_code >= 400:
            raise RuntimeError(f"Ollama 回答失败 ({resp.status_code}): {resp.text[:240]}")
        data = resp.json()
    elapsed_ms = int((time.perf_counter() - t0) * 1000)
    msg = data.get("message") or {}
    ans = (msg.get("content") or "").strip()
    prompt_tokens = int(data.get("prompt_eval_count") or 0)
    completion_tokens = int(data.get("eval_count") or 0)
    eval_duration_ns = int(data.get("eval_duration") or 0)
    tok_per_sec = round(completion_tokens / (eval_duration_ns / 1e9), 1) if (eval_duration_ns > 0 and completion_tokens > 0) else 0.0
    tool_calls = msg.get("tool_calls") or []
    gen_meta = {
        "provider": "ollama",
        "endpoint": endpoint,
        "params": options,
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
            "tok_per_sec": tok_per_sec,
        },
        "finish_reason": data.get("done_reason") or "stop",
        "llm_tool_calls": tool_calls,
        "llm_tool_calls_count": len(tool_calls),
    }
    return ans, elapsed_ms, model, gen_meta


async def _generate_answer_gemini(system_prompt: str, user_prompt: str) -> tuple[str, int, str, dict[str, Any]]:
    """调用云端 Gemini REST generateContent 生成 RAG 回答。"""
    api_key = (RAG_CONFIG.get("gemini_api_key") or "").strip()
    if not api_key:
        raise RuntimeError("未配置 GEMINI_API_KEY，请先点击右上角「配置 Gemini Key」")
    model = RAG_CONFIG["cloud_chat_model"]
    url = f"{GEMINI_API_BASE}/models/{model}:generateContent"
    headers = {"Content-Type": "application/json", "x-goog-api-key": api_key}
    gen_cfg = {"temperature": 0.2, "maxOutputTokens": 1200}
    body = {
        "systemInstruction": {"parts": [{"text": system_prompt}]},
        "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
        "generationConfig": gen_cfg,
    }
    t0 = time.perf_counter()
    try:
        async with httpx.AsyncClient(timeout=45.0, trust_env=True) as client:
            resp = await client.post(url, headers=headers, json=body)
    except ImportError:
        async with httpx.AsyncClient(timeout=45.0, trust_env=False) as client:
            resp = await client.post(url, headers=headers, json=body)

    if resp.status_code >= 400:
        raise RuntimeError(f"Gemini 生成失败 ({resp.status_code}): {resp.text[:260]}")
    elapsed_ms = int((time.perf_counter() - t0) * 1000)
    data = resp.json()
    cands = data.get("candidates") or []
    first_cand = cands[0] if cands else {}
    parts = first_cand.get("content", {}).get("parts") or []
    ans = "".join(p.get("text", "") for p in parts if isinstance(p, dict) and "text" in p).strip()
    tool_calls = [p["functionCall"] for p in parts if isinstance(p, dict) and "functionCall" in p]
    usage_raw = data.get("usageMetadata") or {}
    prompt_tokens = int(usage_raw.get("promptTokenCount") or 0)
    completion_tokens = int(usage_raw.get("candidatesTokenCount") or 0)
    total_tokens = int(usage_raw.get("totalTokenCount") or (prompt_tokens + completion_tokens))
    gen_meta = {
        "provider": "gemini",
        "endpoint": f"POST {url}",
        "params": gen_cfg,
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": total_tokens,
        },
        "finish_reason": first_cand.get("finishReason") or "STOP",
        "llm_tool_calls": tool_calls,
        "llm_tool_calls_count": len(tool_calls),
    }
    return ans, elapsed_ms, model, gen_meta


async def ask_rag(engine: str, query: str, top_k: int = 5) -> dict[str, Any]:
    """
    完整 RAG 问答入口（白盒 6 步 Execution Trace，明确拆解每次模型调用与工具调用）：
    Step 1: [模型调用 #1] Embedding 模型把 Query 转为向量
    Step 2: [工具调用 #1] 向量余弦相似度检索 (vector_search)
    Step 3: [工具调用 #2] SQLite FTS5 全文关键词检索 (fts5_search)
    Step 4: [流水线计算] RRF 倒数排名融合 & 同文限流
    Step 5: [Prompt 组装] 拼接 system + 带 [#ID] 引用片段的 user Prompt
    Step 6: [模型调用 #2] LLM 生成最终回答（含 Token 统计与 LLM 自主 Tool Call 记录）
    """
    trace: list[dict[str, Any]] = []
    t_all = time.perf_counter()

    hits, meta = await _hybrid_retrieve(engine, query, top_k=top_k)

    # Step 1: Embedding 模型调用
    embed_ok = meta["embed_called"] and not meta["embed_error"] and meta["embed_dim"] > 0
    trace.append(
        {
            "step": 1,
            "stage": "embed",
            "kind": "model_embed",
            "title": f"Embedding 模型调用 ({meta['embed_model']})",
            "status": "done" if embed_ok else ("error" if meta["embed_called"] else "warn"),
            "duration_ms": meta["embed_ms"],
            "summary": (
                f"输出 {meta['embed_dim']} 维向量 · {meta['embed_ms']}ms"
                if embed_ok
                else f"失败/跳过 · {meta['embed_error'][:90]}"
            ),
            "detail": {
                "call_type": "model_call (embedding)",
                "provider": "ollama" if engine == "local" else "gemini",
                "endpoint": meta["embed_endpoint"],
                "model": meta["embed_model"],
                "input_query": query,
                "output_dim": meta["embed_dim"],
                "vector_preview_first_6": meta["embed_preview"],
                **({"error": meta["embed_error"]} if meta["embed_error"] else {}),
            },
        }
    )

    # Step 2: 工具调用 #1 — 向量相似度检索
    trace.append(
        {
            "step": 2,
            "stage": "tool",
            "kind": "tool_call",
            "title": "工具调用 · 向量相似度检索 (vector_search)",
            "status": "warn" if meta["embed_error"] else "done",
            "duration_ms": meta["vector_search_ms"],
            "summary": (
                f"扫描 {meta['total_chunks_scanned']} 切片 → 命中 {meta['vector_hits']} 条 · {meta['vector_search_ms']}ms"
                if not meta["embed_error"]
                else "因 Embedding 未就绪跳过向量检索"
            ),
            "detail": {
                "call_type": "tool_call (pipeline_retriever)",
                "tool_name": "vector_search",
                "args": {
                    "engine": engine,
                    "top_k": top_k * 3,
                    "min_similarity": meta["min_similarity"],
                },
                "scanned_chunks": meta["total_chunks_scanned"],
                "hits_count": meta["vector_hits"],
                "top_hits": meta["vector_top_hits"],
            },
        }
    )

    # Step 3: 工具调用 #2 — SQLite FTS5 全文检索
    trace.append(
        {
            "step": 3,
            "stage": "tool",
            "kind": "tool_call",
            "title": "工具调用 · SQLite FTS5 关键词检索 (fts5_search)",
            "status": "done",
            "duration_ms": meta["fts_search_ms"],
            "summary": f"命中 {meta['fts_hits']} 篇笔记 · {meta['fts_search_ms']}ms",
            "detail": {
                "call_type": "tool_call (pipeline_retriever)",
                "tool_name": "fts5_search",
                "args": {"query": query, "limit": top_k},
                "hits_count": meta["fts_hits"],
                "top_hits": meta["fts_top_hits"],
            },
        }
    )

    # Step 4: RRF 倒数排名融合
    hybrid_cnt = sum(1 for h in hits if h.get("source") == "hybrid")
    trace.append(
        {
            "step": 4,
            "stage": "fusion",
            "kind": "pipeline",
            "title": "RRF 倒数排名融合 & 同文限流",
            "status": "done",
            "duration_ms": meta["rrf_ms"],
            "summary": (
                f"融合 Top {len(hits)} 条（双路 {hybrid_cnt} 条"
                + (f" · 同文放宽至 {meta['max_per_note']}" if meta["max_per_note"] > 2 else "")
                + f"）· {meta['rrf_ms']}ms"
            ),
            "detail": {
                "formula": "score = 1/(60 + vector_rank) + 1/(60 + fts_rank)",
                "max_chunks_per_note": meta["max_per_note"],
                "dominant_note_id": meta["dominant_note_id"],
                "relax_reason": meta["relax_reason"],
                "final_hits": [
                    {
                        "rank": i,
                        "note_id": h["note_id"],
                        "title": h["note_title"],
                        "source": h["source"],
                        "vector_score": h["vector_score"],
                        "rrf_score": h["rrf_score"],
                    }
                    for i, h in enumerate(hits, 1)
                ],
            },
        }
    )

    system_prompt = (
        "你是用户的个人笔记知识库问答助手。请严格基于下方检索到的【笔记参考片段】回答用户问题。\n"
        "严格遵循以下事实核验规则：\n"
        "1. 先核对参考片段是否【直接包含】用户所问具体问题的答案。如果片段只提到了相关背景、同一项目的其他故障或泛泛约束，而没有直接回答当前具体问题，必须明确回答：「笔记库中未找到关于该具体问题的记录」（可顺带用一句话说明片段里实际记录了什么）。\n"
        "2. 严禁张冠李戴、移花接木或脑补因果关系（例如不能把「扫库慢」的排查步骤硬说成「CPU 占满」的解决办法），严禁编造片段中不存在的数字、命令或结论。\n"
        "3. 确认片段直接命中后，再给出准确、简洁、结构清晰的回答（可用 Markdown 列表/代码块），并在关键事实后标注来源笔记编号，例如 `[#12]`。"
    )
    if hits:
        ctx_blocks = [
            f"[#{h['note_id']} 《{h['note_title']}》 / 分类:{h['category']} / 相似度:{h['vector_score']}]\n{h['content']}"
            for h in hits
        ]
        user_prompt = f"【用户问题】\n{query}\n\n【笔记参考片段】\n" + "\n\n---\n\n".join(ctx_blocks)
    else:
        user_prompt = f"【用户问题】\n{query}\n\n【笔记参考片段】\n（未检索到任何匹配片段）"

    # Step 5: 组装 Prompt
    trace.append(
        {
            "step": 5,
            "stage": "prompt",
            "kind": "pipeline",
            "title": "组装 RAG 上下文 Prompt",
            "status": "done",
            "duration_ms": 1,
            "summary": f"system {len(system_prompt)} 字 + user {len(user_prompt)} 字（注入 {len(hits)} 段切片）",
            "detail": {
                "injected_chunks": len(hits),
                "system_chars": len(system_prompt),
                "user_chars": len(user_prompt),
                "system_prompt": system_prompt,
                "user_prompt": user_prompt[:3000],
            },
        }
    )

    # Step 6: LLM 生成回答
    try:
        if engine == "local":
            answer, gen_ms, model_used, gen_meta = await _generate_answer_local(system_prompt, user_prompt)
        else:
            answer, gen_ms, model_used, gen_meta = await _generate_answer_gemini(system_prompt, user_prompt)
        usage = gen_meta.get("usage") or {}
        p_tok = usage.get("prompt_tokens") or 0
        c_tok = usage.get("completion_tokens") or 0
        tps = usage.get("tok_per_sec") or 0
        tok_part = f"输入 {p_tok} → 输出 {c_tok} tok" if (p_tok or c_tok) else f"输出 {len(answer)} 字"
        tps_part = f" · {tps} tok/s" if tps else ""
        trace.append(
            {
                "step": 6,
                "stage": "model",
                "kind": "model_llm",
                "title": f"LLM 生成回答 ({model_used})",
                "status": "done",
                "duration_ms": gen_ms,
                "summary": f"{tok_part}{tps_part} · {(gen_ms / 1000):.1f}s",
                "detail": {
                    "call_type": "model_call (llm_generation)",
                    "model": model_used,
                    **gen_meta,
                    "answer_chars": len(answer),
                },
            }
        )
        return {
            "engine": engine,
            "ok": True,
            "model": model_used,
            "answer": answer,
            "hits": hits,
            "retrieve_ms": meta["retrieve_ms"],
            "generate_ms": gen_ms,
            "total_ms": int((time.perf_counter() - t_all) * 1000),
            "trace": trace,
        }
    except Exception as e:
        failed_model = AI_CONFIG["model"] if engine == "local" else RAG_CONFIG["cloud_chat_model"]
        trace.append(
            {
                "step": 6,
                "stage": "error",
                "kind": "model_llm",
                "title": f"LLM 生成失败 ({failed_model})",
                "status": "error",
                "duration_ms": 0,
                "summary": str(e)[:180],
                "detail": {
                    "call_type": "model_call (llm_generation)",
                    "model": failed_model,
                    "error": str(e),
                },
            }
        )
        return {
            "engine": engine,
            "ok": False,
            "model": failed_model,
            "answer": "",
            "error": str(e),
            "hits": hits,
            "retrieve_ms": meta["retrieve_ms"],
            "generate_ms": 0,
            "total_ms": int((time.perf_counter() - t_all) * 1000),
            "trace": trace,
        }

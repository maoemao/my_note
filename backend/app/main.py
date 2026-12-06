"""
FastAPI 主服务入口：连接前端 React 界面、后台异步 AI 队列与双引擎 RAG 实验室。

核心工程设计（推荐结合 ai.py / rag.py 一起阅读）：
1. 后台异步队列（asyncio.Queue）：粘贴保存瞬间落盘返回，不卡界面；后台串行消费避免 8G Mac 并发推理 OOM；
2. 生命周期自愈（lifespan）：服务重启时自动把上次中断残留的 `processing` 状态恢复为可重试，避免永久卡死；
3. 双引擎并发对比（asyncio.gather）：RAG 对比模式下同时并发请求本地 Ollama 与云端 Gemini，总耗时取决于较慢的一方而非相加。
"""

import asyncio
from datetime import datetime
import json
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .ai import AI_CONFIG, format_and_tag_with_ollama, get_ollama_status
from .db import (
    CATEGORIES,
    get_conn,
    infer_category_by_rules,
    init_db,
    row_to_dict,
    search_all,
)
from .rag import RAG_CONFIG, ask_rag, get_rag_status, reindex_notes, save_rag_config

# 内存异步队列：串行调度本地 4B 模型，防止多个粘贴同时推理把 8G Mac 内存打爆
process_queue: asyncio.Queue[int] = asyncio.Queue()
worker_task: Optional[asyncio.Task] = None

# 执行日志落盘目录（JSONL 格式，每行一条完整 JSON，方便排查与复盘学习）
LOGS_DIR = Path(__file__).resolve().parent.parent / "data" / "logs"


def _append_log(filename: str, record: dict[str, Any]) -> None:
    """将单条执行记录追加写入 backend/data/logs/<filename>（失败静默跳过，不影响主流程）。"""
    try:
        LOGS_DIR.mkdir(parents=True, exist_ok=True)
        entry = {"ts": datetime.now().strftime("%Y-%m-%d %H:%M:%S"), **record}
        with (LOGS_DIR / filename).open("a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except Exception:
        pass


def _read_recent_logs(filename: str, limit: int = 20) -> list[dict[str, Any]]:
    path = LOGS_DIR / filename
    if not path.exists():
        return []
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
        items: list[dict[str, Any]] = []
        for line in reversed(lines[-max(1, limit):]):
            if line.strip():
                items.append(json.loads(line))
        return items
    except Exception:
        return []


def _auto_categorize_legacy_notes() -> None:
    """服务启动时自动为尚未归大类的老笔记用关键词规则补齐大类。"""
    conn = get_conn()
    try:
        rows = conn.execute("SELECT id, category, title, content_md, tags FROM notes").fetchall()
        for r in rows:
            cat = r["category"] or "其他"
            try:
                tags = json.loads(r["tags"] or "[]")
            except Exception:
                tags = []
            if cat == "其他" or cat not in CATEGORIES:
                inferred = infer_category_by_rules(r["title"] or "", r["content_md"] or "", tags)
                if inferred != cat:
                    conn.execute("UPDATE notes SET category = ? WHERE id = ?", (inferred, r["id"]))
        conn.commit()
    finally:
        conn.close()


async def run_item_extraction(inbox_id: int) -> None:
    """
    后台消费者执行单条笔记整理：
    1. 标记为 processing 并清空旧执行轨迹；
    2. 调用 format_and_tag_with_ollama（流式空闲卡死超时 + 600s 总时长兜底 + 实时 save_trace 回调）；
    3. 成功则写入 notes 表并更新 inbox_items，失败则把错误写入 trace 便于排查。
    """
    conn = get_conn()
    try:
        row = conn.execute("SELECT * FROM inbox_items WHERE id = ?", (inbox_id,)).fetchone()
        if not row:
            return
        raw_text = row["raw_text"]
        raw_html = row["raw_html"] or ""
        base_markdown = row["base_markdown"] or ""
        conn.execute(
            "UPDATE inbox_items SET status = 'processing', ai_error = '', trace_json = '[]', updated_at = datetime('now', 'localtime') WHERE id = ?",
            (inbox_id,),
        )
        conn.commit()
    finally:
        conn.close()

    latest_trace: list[dict[str, Any]] = []

    def save_trace(steps: list[dict[str, Any]]) -> None:
        """实时回调：把每一步 Agent 执行进度落盘到 SQLite，前端轮询即可看到流式进度。"""
        nonlocal latest_trace
        latest_trace = steps
        c_trace = get_conn()
        try:
            c_trace.execute(
                "UPDATE inbox_items SET trace_json = ?, updated_at = datetime('now', 'localtime') WHERE id = ?",
                (json.dumps(steps, ensure_ascii=False), inbox_id),
            )
            c_trace.commit()
        finally:
            c_trace.close()

    try:
        result, elapsed_ms, model_used, trace = await asyncio.wait_for(
            format_and_tag_with_ollama(raw_text, raw_html, base_markdown, on_trace=save_trace),
            timeout=600.0,
        )
        conn = get_conn()
        try:
            # 重新排版时先清旧再插新，保证 1 篇原稿只对应 1 篇最新笔记
            conn.execute("DELETE FROM notes WHERE source_id = ?", (inbox_id,))
            conn.execute(
                "INSERT INTO notes (source_id, category, title, content_md, tags) VALUES (?, ?, ?, ?, ?)",
                (
                    inbox_id,
                    result["category"],
                    result["title"],
                    result["markdown_content"],
                    json.dumps(result["tags"], ensure_ascii=False),
                ),
            )

            trace.append(
                {
                    "step": len(trace) + 1,
                    "stage": "route",
                    "title": "写入两级分类笔记库 & 更新 FTS5 索引",
                    "status": "done",
                    "duration_ms": 2,
                    "summary": f"[{result['category']}] 《{result['title']}》 · #{ ' #'.join(result['tags']) }",
                    "detail": {
                        "category": result["category"],
                        "title": result["title"],
                        "tags": result["tags"],
                    },
                }
            )
            trace.append(
                {
                    "step": len(trace) + 1,
                    "stage": "done",
                    "title": "整理完成",
                    "status": "done",
                    "duration_ms": elapsed_ms,
                    "summary": f"总耗时 {(elapsed_ms / 1000):.1f}s",
                    "detail": {"model": model_used, "total_ms": elapsed_ms},
                }
            )

            conn.execute(
                """
                UPDATE inbox_items
                SET markdown_content = ?, status = 'done', ai_error = '',
                    processing_ms = ?, model_used = ?, trace_json = ?,
                    updated_at = datetime('now', 'localtime')
                WHERE id = ?
                """,
                (
                    result["markdown_content"],
                    elapsed_ms,
                    model_used,
                    json.dumps(trace, ensure_ascii=False),
                    inbox_id,
                ),
            )
            conn.commit()
        finally:
            conn.close()
        _append_log(
            "inbox_history.jsonl",
            {
                "inbox_id": inbox_id,
                "status": "done",
                "model_used": model_used,
                "processing_ms": elapsed_ms,
                "category": result["category"],
                "title": result["title"],
                "tags": result["tags"],
                "raw_chars": len(raw_text),
                "trace": trace,
            },
        )
    except Exception as e:
        err_msg = (
            "任务总耗时超过 10 分钟安全上限已中断，请重试或切换更轻量的模型"
            if isinstance(e, asyncio.TimeoutError)
            else str(e)
        )
        latest_trace.append(
            {
                "step": len(latest_trace) + 1,
                "stage": "error",
                "title": "执行中断",
                "status": "error",
                "duration_ms": 0,
                "summary": err_msg,
                "detail": {"error": err_msg},
            }
        )
        conn = get_conn()
        try:
            conn.execute(
                """
                UPDATE inbox_items
                SET status = 'error', ai_error = ?, trace_json = ?, updated_at = datetime('now', 'localtime')
                WHERE id = ?
                """,
                (err_msg, json.dumps(latest_trace, ensure_ascii=False), inbox_id),
            )
            conn.commit()
        finally:
            conn.close()
        _append_log(
            "inbox_history.jsonl",
            {
                "inbox_id": inbox_id,
                "status": "error",
                "error": err_msg,
                "raw_chars": len(raw_text),
                "trace": latest_trace,
            },
        )


async def queue_worker() -> None:
    """常驻后台协程：按 FIFO 顺序逐条消费收件箱整理任务。"""
    while True:
        inbox_id = await process_queue.get()
        try:
            await run_item_extraction(inbox_id)
        finally:
            process_queue.task_done()


@asynccontextmanager
async def lifespan(app: FastAPI):
    """FastAPI 生命周期钩子：启动时建表、归档旧笔记、清理上次残留的卡死任务并拉起队列协程。"""
    global worker_task
    init_db()
    _auto_categorize_legacy_notes()
    conn = get_conn()
    try:
        conn.execute(
            """
            UPDATE inbox_items
            SET status = 'error', ai_error = '上次处理超时或服务重启中断，请点击重新整理'
            WHERE status = 'processing'
            """
        )
        conn.commit()
    finally:
        conn.close()
    worker_task = asyncio.create_task(queue_worker())
    yield
    if worker_task:
        worker_task.cancel()


app = FastAPI(title="MyNote — 本地 AI 两级分类笔记 & 双引擎 RAG 实验室", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ==================== 请求体模型（Pydantic 校验） ====================


class InboxCreate(BaseModel):
    raw_text: str = Field(..., min_length=1)
    raw_html: str = ""
    base_markdown: str = ""
    auto_process: Optional[bool] = None


class NoteUpdate(BaseModel):
    category: Optional[str] = None
    title: Optional[str] = None
    tags: Optional[list[str]] = None
    content_md: Optional[str] = None


class AIConfigUpdate(BaseModel):
    model: Optional[str] = None
    keep_alive: Optional[str] = None
    num_ctx: Optional[int] = None
    think: Optional[bool] = None
    auto_process: Optional[bool] = None


class RagConfigUpdate(BaseModel):
    gemini_api_key: Optional[str] = None
    cloud_chat_model: Optional[str] = None
    local_embed_model: Optional[str] = None
    cloud_embed_model: Optional[str] = None


class RagReindexRequest(BaseModel):
    engine: Literal["local", "cloud"]
    force: bool = False


class RagAskRequest(BaseModel):
    query: str = Field(..., min_length=1)
    mode: Literal["compare", "local", "cloud"] = "compare"
    top_k: int = 5


def _attach_note(conn, item: dict[str, Any]) -> dict[str, Any]:
    sid = item["id"]
    rows = conn.execute("SELECT * FROM notes WHERE source_id = ? ORDER BY id", (sid,)).fetchall()
    item["notes"] = [row_to_dict(r) for r in rows]
    return item


# ==================== 基础状态与收件箱接口 ====================


@app.get("/api/categories")
def list_categories():
    return CATEGORIES


@app.get("/api/stats")
def get_stats():
    conn = get_conn()
    try:
        notes_rows = conn.execute("SELECT tags FROM notes").fetchall()
        tag_counts: dict[str, int] = {}
        for r in notes_rows:
            try:
                tags = json.loads(r["tags"] or "[]")
            except Exception:
                tags = []
            for t in tags:
                tag_counts[t] = tag_counts.get(t, 0) + 1
        return {
            "inbox": conn.execute("SELECT COUNT(*) FROM inbox_items").fetchone()[0],
            "inbox_pending": conn.execute(
                "SELECT COUNT(*) FROM inbox_items WHERE status IN ('pending', 'processing')"
            ).fetchone()[0],
            "notes": conn.execute("SELECT COUNT(*) FROM notes").fetchone()[0],
            "tags_count": len(tag_counts),
        }
    finally:
        conn.close()


@app.get("/api/ollama/status")
async def ollama_status():
    return await get_ollama_status()


@app.patch("/api/ollama/config")
async def update_ai_config(payload: AIConfigUpdate):
    if payload.model is not None:
        AI_CONFIG["model"] = payload.model.strip()
    if payload.keep_alive is not None:
        AI_CONFIG["keep_alive"] = payload.keep_alive.strip()
    if payload.num_ctx is not None:
        AI_CONFIG["num_ctx"] = max(1024, min(16384, payload.num_ctx))
    if payload.think is not None:
        AI_CONFIG["think"] = payload.think
    if payload.auto_process is not None:
        AI_CONFIG["auto_process"] = payload.auto_process
    return await get_ollama_status()


@app.get("/api/inbox")
def list_inbox():
    conn = get_conn()
    try:
        rows = conn.execute("SELECT * FROM inbox_items ORDER BY id DESC").fetchall()
        return [_attach_note(conn, row_to_dict(r)) for r in rows]
    finally:
        conn.close()


@app.post("/api/inbox")
async def create_inbox_item(payload: InboxCreate):
    """粘贴即存：0ms 写入 SQLite 并立刻返回，再异步放进 process_queue 让模型后台处理。"""
    base_md = payload.base_markdown.strip() or payload.raw_text.strip()
    conn = get_conn()
    try:
        cur = conn.execute(
            """
            INSERT INTO inbox_items (raw_html, raw_text, base_markdown, markdown_content, status)
            VALUES (?, ?, ?, ?, 'pending')
            """,
            (payload.raw_html, payload.raw_text, base_md, base_md),
        )
        inbox_id = cur.lastrowid
        conn.commit()
        row = conn.execute("SELECT * FROM inbox_items WHERE id = ?", (inbox_id,)).fetchone()
        item = _attach_note(conn, row_to_dict(row))
    finally:
        conn.close()

    should_process = (
        payload.auto_process if payload.auto_process is not None else AI_CONFIG["auto_process"]
    )
    if should_process:
        await process_queue.put(inbox_id)
    return item


@app.post("/api/inbox/{inbox_id}/process")
async def reprocess_inbox_item(inbox_id: int):
    conn = get_conn()
    try:
        row = conn.execute("SELECT id FROM inbox_items WHERE id = ?", (inbox_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="条目不存在")
        conn.execute(
            "UPDATE inbox_items SET status = 'pending', ai_error = '' WHERE id = ?",
            (inbox_id,),
        )
        conn.commit()
    finally:
        conn.close()
    await process_queue.put(inbox_id)
    return {"queued": True, "id": inbox_id}


@app.post("/api/inbox/process-all")
async def process_all_pending():
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id FROM inbox_items WHERE status IN ('pending', 'error') ORDER BY id ASC"
        ).fetchall()
        ids = [r["id"] for r in rows]
    finally:
        conn.close()
    for i in ids:
        await process_queue.put(i)
    return {"queued_count": len(ids), "ids": ids}


@app.delete("/api/inbox/{inbox_id}")
def delete_inbox_item(inbox_id: int):
    conn = get_conn()
    try:
        conn.execute("DELETE FROM inbox_items WHERE id = ?", (inbox_id,))
        conn.commit()
        return {"deleted": True}
    finally:
        conn.close()


# ==================== 两级分类笔记库接口 ====================


@app.get("/api/notes")
def list_notes(
    category: str = Query(default=""),
    tag: str = Query(default=""),
    q: str = Query(default=""),
):
    conn = get_conn()
    try:
        rows = conn.execute(
            """
            SELECT n.*, i.raw_text, i.model_used, i.processing_ms, i.trace_json
            FROM notes n
            LEFT JOIN inbox_items i ON n.source_id = i.id
            ORDER BY n.id DESC
            """
        ).fetchall()
        items = [row_to_dict(r) for r in rows]
        if category.strip():
            items = [n for n in items if (n.get("category") or "其他") == category.strip()]
        if tag.strip():
            items = [n for n in items if tag.strip() in (n.get("tags") or [])]
        if q.strip():
            ql = q.strip().lower()
            items = [
                n
                for n in items
                if ql in (n.get("title") or "").lower()
                or ql in (n.get("category") or "").lower()
                or ql in (n.get("content_md") or "").lower()
                or ql in (n.get("raw_text") or "").lower()
                or any(ql in t.lower() for t in (n.get("tags") or []))
            ]
        return items
    finally:
        conn.close()


@app.patch("/api/notes/{note_id}")
def update_note(note_id: int, payload: NoteUpdate):
    conn = get_conn()
    try:
        row = conn.execute("SELECT * FROM notes WHERE id = ?", (note_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="笔记不存在")
        fields = []
        values = []
        if payload.category is not None and payload.category.strip() in CATEGORIES:
            fields.append("category = ?")
            values.append(payload.category.strip())
        if payload.title is not None:
            fields.append("title = ?")
            values.append(payload.title.strip())
        if payload.tags is not None:
            clean_tags = [t.strip() for t in payload.tags if t.strip()]
            fields.append("tags = ?")
            values.append(json.dumps(clean_tags, ensure_ascii=False))
        if payload.content_md is not None:
            fields.append("content_md = ?")
            values.append(payload.content_md)
        if fields:
            values.append(note_id)
            conn.execute(f"UPDATE notes SET {', '.join(fields)} WHERE id = ?", values)
            conn.commit()
        updated = conn.execute(
            """
            SELECT n.*, i.raw_text, i.model_used, i.processing_ms, i.trace_json
            FROM notes n
            LEFT JOIN inbox_items i ON n.source_id = i.id
            WHERE n.id = ?
            """,
            (note_id,),
        ).fetchone()
        return row_to_dict(updated)
    finally:
        conn.close()


@app.delete("/api/notes/{note_id}")
def delete_note(note_id: int):
    conn = get_conn()
    try:
        conn.execute("DELETE FROM notes WHERE id = ?", (note_id,))
        conn.commit()
        return {"deleted": True}
    finally:
        conn.close()


@app.get("/api/search")
def global_search(q: str = Query(default="")):
    return search_all(q, limit=25)


# ==================== 双引擎 RAG 问答对比接口 ====================


@app.get("/api/rag/status")
def rag_status():
    return get_rag_status()


@app.patch("/api/rag/config")
def rag_update_config(payload: RagConfigUpdate):
    if payload.gemini_api_key is not None:
        RAG_CONFIG["gemini_api_key"] = payload.gemini_api_key.strip()
    if payload.cloud_chat_model is not None and payload.cloud_chat_model.strip():
        RAG_CONFIG["cloud_chat_model"] = payload.cloud_chat_model.strip()
    if payload.local_embed_model is not None and payload.local_embed_model.strip():
        RAG_CONFIG["local_embed_model"] = payload.local_embed_model.strip()
    if payload.cloud_embed_model is not None and payload.cloud_embed_model.strip():
        RAG_CONFIG["cloud_embed_model"] = payload.cloud_embed_model.strip()
    save_rag_config()
    return get_rag_status()


@app.post("/api/rag/reindex")
async def rag_reindex(payload: RagReindexRequest):
    return await reindex_notes(engine=payload.engine, force=payload.force)


@app.post("/api/rag/ask")
async def rag_ask(payload: RagAskRequest):
    """支持单引擎问答或 compare 模式并发对比（asyncio.gather 同时跑本地 Ollama 和云端 Gemini），并自动落盘日志。"""
    q = payload.query.strip()
    top_k = max(1, min(10, payload.top_k))
    if payload.mode == "compare":
        local_res, cloud_res = await asyncio.gather(
            ask_rag("local", q, top_k=top_k),
            ask_rag("cloud", q, top_k=top_k),
        )
        resp: dict[str, Any] = {"query": q, "mode": "compare", "local": local_res, "cloud": cloud_res}
    elif payload.mode == "local":
        resp = {"query": q, "mode": "local", "local": await ask_rag("local", q, top_k=top_k)}
    else:
        resp = {"query": q, "mode": "cloud", "cloud": await ask_rag("cloud", q, top_k=top_k)}

    _append_log("rag_history.jsonl", {"top_k": top_k, **resp})
    return resp


@app.get("/api/logs/{kind}")
def get_logs(kind: Literal["rag", "inbox"], limit: int = Query(default=20, ge=1, le=200)):
    """查看最近落盘的 RAG 问答日志或收件箱 AI 整理日志（最新在前）。"""
    filename = "rag_history.jsonl" if kind == "rag" else "inbox_history.jsonl"
    return {"kind": kind, "file": str(LOGS_DIR / filename), "items": _read_recent_logs(filename, limit=limit)}


# 托管打包后的前端单页应用（frontend/dist）
FRONTEND_DIST = Path(__file__).resolve().parent.parent.parent / "frontend" / "dist"
if FRONTEND_DIST.exists():
    app.mount("/assets", StaticFiles(directory=str(FRONTEND_DIST / "assets")), name="assets")

    @app.get("/{full_path:path}")
    def serve_spa(full_path: str):
        target = FRONTEND_DIST / full_path
        if full_path and target.exists() and target.is_file():
            return FileResponse(str(target))
        return FileResponse(str(FRONTEND_DIST / "index.html"))

"""
本地 SQLite 数据库与 FTS5 全文检索引擎。

核心设计亮点（初学者可重点关注）：
1. WAL 模式（Write-Ahead Logging）：允许后台 AI 队列写库的同时，前端并发读取不锁表；
2. 双轨存储：`inbox_items` 永久保留原稿（raw_text / raw_html）和 AI 排版稿，`notes` 存两级分类与标签；
3. FTS5 虚拟表 + SQLite 触发器：每次增删改笔记时，数据库自动维护倒排索引，实现毫秒级全文搜索；
4. `note_chunks` 向量表：用 `engine` 字段隔离本地 Ollama 和云端 Gemini 两套向量切片，方便同屏对比 RAG。
"""

import json
import sqlite3
from pathlib import Path
from typing import Any, Optional

DB_PATH = Path(__file__).resolve().parent.parent / "data" / "my_note.db"

# 固定 6 个一级大类，防止小模型无限制造分类导致界面失控
CATEGORIES = [
    "技术开发",
    "AI 学习",
    "硬件折腾",
    "生活日常",
    "资源工具",
    "其他",
]


def get_conn() -> sqlite3.Connection:
    """获取 SQLite 连接并开启 WAL 并发模式与外键级联删除。"""
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row  # 让查询结果支持按列名访问（如 row["title"]）
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    return conn


def init_db() -> None:
    """初始化表结构、FTS5 全文索引与自动同步触发器，并安全迁移旧库字段。"""
    conn = get_conn()
    try:
        conn.executescript(
            """
            -- 收件箱原稿表：保存用户粘贴的原始纯文本、富文本 HTML、AI 排版结果与执行轨迹
            CREATE TABLE IF NOT EXISTS inbox_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                raw_html TEXT DEFAULT '',
                raw_text TEXT NOT NULL,
                base_markdown TEXT DEFAULT '',
                markdown_content TEXT DEFAULT '',
                status TEXT NOT NULL DEFAULT 'pending',
                ai_error TEXT DEFAULT '',
                processing_ms INTEGER DEFAULT 0,
                model_used TEXT DEFAULT '',
                trace_json TEXT DEFAULT '[]',
                created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
            );

            -- 笔记表：1 篇收件箱原稿对应 1 篇完整笔记（固定大类 + 受控小标签 JSON + 漂亮 Markdown）
            CREATE TABLE IF NOT EXISTS notes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source_id INTEGER NOT NULL,
                category TEXT NOT NULL DEFAULT '其他',
                title TEXT NOT NULL DEFAULT '',
                content_md TEXT NOT NULL DEFAULT '',
                tags TEXT DEFAULT '[]',
                created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
                FOREIGN KEY (source_id) REFERENCES inbox_items(id) ON DELETE CASCADE
            );

            -- RAG 向量切片表：engine='local' 存 Ollama 向量，engine='cloud' 存 Gemini 向量
            CREATE TABLE IF NOT EXISTS note_chunks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                note_id INTEGER NOT NULL,
                engine TEXT NOT NULL,
                chunk_index INTEGER NOT NULL,
                heading TEXT DEFAULT '',
                content TEXT NOT NULL,
                content_hash TEXT NOT NULL,
                embedding_model TEXT NOT NULL,
                embedding_json TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
                FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_note_chunks_engine_note
            ON note_chunks(engine, note_id);

            -- FTS5 外部内容虚拟表：只存倒排索引，不重复存正文本体，省空间且毫秒级检索
            CREATE VIRTUAL TABLE IF NOT EXISTS fts_notes USING fts5(
                title, content_md, tags,
                content='notes', content_rowid='id',
                tokenize='unicode61'
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS fts_inbox USING fts5(
                raw_text, markdown_content,
                content='inbox_items', content_rowid='id',
                tokenize='unicode61'
            );

            -- 自动同步触发器：增/删/改主表时，SQLite 自动更新对应的 FTS5 索引
            CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
                INSERT INTO fts_notes(rowid, title, content_md, tags)
                VALUES (new.id, new.title, new.content_md, new.tags);
            END;
            CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
                INSERT INTO fts_notes(fts_notes, rowid, title, content_md, tags)
                VALUES ('delete', old.id, old.title, old.content_md, old.tags);
            END;
            CREATE TRIGGER IF NOT EXISTS notes_au AFTER UPDATE ON notes BEGIN
                INSERT INTO fts_notes(fts_notes, rowid, title, content_md, tags)
                VALUES ('delete', old.id, old.title, old.content_md, old.tags);
                INSERT INTO fts_notes(rowid, title, content_md, tags)
                VALUES (new.id, new.title, new.content_md, new.tags);
            END;

            CREATE TRIGGER IF NOT EXISTS inbox_ai AFTER INSERT ON inbox_items BEGIN
                INSERT INTO fts_inbox(rowid, raw_text, markdown_content)
                VALUES (new.id, new.raw_text, new.markdown_content);
            END;
            CREATE TRIGGER IF NOT EXISTS inbox_ad AFTER DELETE ON inbox_items BEGIN
                INSERT INTO fts_inbox(fts_inbox, rowid, raw_text, markdown_content)
                VALUES ('delete', old.id, old.raw_text, old.markdown_content);
            END;
            CREATE TRIGGER IF NOT EXISTS inbox_au AFTER UPDATE ON inbox_items BEGIN
                INSERT INTO fts_inbox(fts_inbox, rowid, raw_text, markdown_content)
                VALUES ('delete', old.id, old.raw_text, old.markdown_content);
                INSERT INTO fts_inbox(rowid, raw_text, markdown_content)
                VALUES (new.id, new.raw_text, new.markdown_content);
            END;
            """
        )

        # 兼容老数据库的平滑迁移（存在则跳过，不存在则补列）
        inbox_cols = [r[1] for r in conn.execute("PRAGMA table_info(inbox_items)").fetchall()]
        if "trace_json" not in inbox_cols:
            conn.execute("ALTER TABLE inbox_items ADD COLUMN trace_json TEXT DEFAULT '[]'")

        note_cols = [r[1] for r in conn.execute("PRAGMA table_info(notes)").fetchall()]
        if "category" not in note_cols:
            conn.execute("ALTER TABLE notes ADD COLUMN category TEXT NOT NULL DEFAULT '其他'")

        conn.commit()
    finally:
        conn.close()


def infer_category_by_rules(title: str, content: str, tags: list[str]) -> str:
    """代码层关键词规则兜底：当模型未输出合法大类或需要自动归档存量老笔记时调用。"""
    blob = f"{title} {' '.join(tags)} {content[:400]}".lower()
    if any(k in blob for k in ("esp32", "固件", "硬件", "物联网", "烧录", "单片机")):
        return "硬件折腾"
    if any(k in blob for k in ("llm", "langchain", "rag", "agent", "ollama", "gemini", "ai ", "提示词", "模型")):
        return "AI 学习"
    if any(
        k in blob
        for k in (
            "git", "npm", "node", "python", "docker", "ssh", "scp",
            "部署", "前端", "服务器", "sqlite", "脚本", "代码",
        )
    ):
        return "技术开发"
    if any(k in blob for k in ("网盘", "pikpak", "百度网盘", "影视", "视频资源", "电影", "账号", "密码", "key")):
        return "资源工具"
    if any(k in blob for k in ("水费", "水电", "账单", "催缴", "财务", "回忆", "童年", "儿童", "成长", "食物", "家庭")):
        return "生活日常"
    return "其他"


def get_existing_tags(limit: int = 30) -> list[str]:
    """统计数据库中已有标签的出现频次，返回 Top N 高频标签供 Prompt 动态记忆注入。"""
    conn = get_conn()
    try:
        rows = conn.execute("SELECT tags FROM notes").fetchall()
        counts: dict[str, int] = {}
        for r in rows:
            try:
                tags = json.loads(r["tags"] or "[]")
            except Exception:
                tags = []
            for t in tags:
                ts = str(t).strip()
                if ts:
                    counts[ts] = counts.get(ts, 0) + 1
        sorted_tags = sorted(counts.items(), key=lambda x: (-x[1], x[0]))
        return [t for t, _ in sorted_tags[:limit]]
    finally:
        conn.close()


def row_to_dict(row: Optional[sqlite3.Row]) -> Optional[dict[str, Any]]:
    """把 SQLite Row 转成普通字典，并自动反序列化 tags 和 trace_json 字段。"""
    if row is None:
        return None
    d = dict(row)
    if "tags" in d and isinstance(d["tags"], str):
        try:
            d["tags"] = json.loads(d["tags"])
        except Exception:
            d["tags"] = []
    if "trace_json" in d:
        try:
            d["trace"] = json.loads(d["trace_json"] or "[]")
        except Exception:
            d["trace"] = []
        del d["trace_json"]
    if "category" in d and not d["category"]:
        d["category"] = "其他"
    return d


def build_fts_query(q: str) -> str:
    """把用户输入的空格分词查询转换为 FTS5 前缀匹配语法（例如 `git deploy` -> `"git"* AND "deploy"*`）。"""
    tokens = [t.strip().replace('"', '""') for t in q.strip().split() if t.strip()]
    if not tokens:
        return ""
    return " AND ".join(f'"{t}"*' for t in tokens)


def search_all(q: str, limit: int = 20) -> dict[str, list[dict[str, Any]]]:
    """
    全局全文检索（FTS5 优先 + LIKE 兜底）：
    由于 SQLite 默认 unicode61 分词器对中文连续子串支持有限，
    先走 FTS5 享受 BM25 相关性排序，结果不足时再用 LIKE 补齐中文子串命中。
    """
    conn = get_conn()
    try:
        q_clean = q.strip()
        if not q_clean:
            return {"notes": [], "inbox": []}

        fts_q = build_fts_query(q_clean)
        like_q = f"%{q_clean}%"

        def run_search(fts_sql: str, like_sql: str, like_params: tuple) -> list[dict[str, Any]]:
            results: list[dict[str, Any]] = []
            seen_ids: set[int] = set()
            if fts_q:
                try:
                    rows = conn.execute(fts_sql, (fts_q, limit)).fetchall()
                    for r in rows:
                        d = row_to_dict(r)
                        if d and d["id"] not in seen_ids:
                            seen_ids.add(d["id"])
                            results.append(d)
                except sqlite3.OperationalError:
                    pass
            if len(results) < limit:
                rows = conn.execute(like_sql, (*like_params, limit)).fetchall()
                for r in rows:
                    d = row_to_dict(r)
                    if d and d["id"] not in seen_ids:
                        seen_ids.add(d["id"])
                        results.append(d)
            return results[:limit]

        notes = run_search(
            """
            SELECT n.* FROM notes n
            JOIN fts_notes f ON n.id = f.rowid
            WHERE fts_notes MATCH ?
            ORDER BY rank LIMIT ?
            """,
            """
            SELECT * FROM notes
            WHERE title LIKE ? OR content_md LIKE ? OR tags LIKE ? OR category LIKE ?
            ORDER BY id DESC LIMIT ?
            """,
            (like_q, like_q, like_q, like_q),
        )

        inbox = run_search(
            """
            SELECT i.* FROM inbox_items i
            JOIN fts_inbox f ON i.id = f.rowid
            WHERE fts_inbox MATCH ?
            ORDER BY rank LIMIT ?
            """,
            """
            SELECT * FROM inbox_items
            WHERE raw_text LIKE ? OR markdown_content LIKE ?
            ORDER BY id DESC LIMIT ?
            """,
            (like_q, like_q),
        )

        return {"notes": notes, "inbox": inbox}
    finally:
        conn.close()

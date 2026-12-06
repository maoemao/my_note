import { useEffect, useRef, useState } from 'react'
import { FileText, History, Search, X } from 'lucide-react'
import { api } from '../api'
import type { ActiveTab, SearchResults } from '../types'

interface Props {
  open: boolean
  onClose: () => void
  onNavigate: (tab: ActiveTab, highlightSourceId?: number) => void
}

export function SearchModal({ open, onClose, onNavigate }: Props) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchResults | null>(null)
  const [loading, setLoading] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setTimeout(() => inputRef.current?.focus(), 30)
    } else {
      setQuery('')
      setResults(null)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const q = query.trim()
    if (!q) {
      setResults(null)
      return
    }
    const timer = setTimeout(async () => {
      setLoading(true)
      try {
        const res = await api.search(q)
        setResults(res)
      } finally {
        setLoading(false)
      }
    }, 150)
    return () => clearTimeout(timer)
  }, [query, open])

  if (!open) return null

  const notes = results?.notes || []
  const inbox = results?.inbox || []
  const totalCount = notes.length + inbox.length

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 backdrop-blur-[2px] pt-[12vh] px-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl bg-white rounded-2xl shadow-2xl border border-neutral-200 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 px-4 py-3.5 border-b border-neutral-100">
          <Search className="w-4 h-4 text-neutral-400 shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="全局 FTS5 毫秒级检索：搜标题、标签、正文或链接..."
            className="w-full text-sm text-neutral-900 placeholder:text-neutral-400 focus:outline-none"
          />
          <button
            onClick={onClose}
            className="p-1 rounded-md text-neutral-400 hover:text-neutral-700 hover:bg-neutral-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-[60vh] overflow-y-auto p-3 space-y-4">
          {!query.trim() && (
            <div className="py-10 text-center text-xs text-neutral-400">
              输入关键词即时搜索 SQLite FTS5 全文索引
            </div>
          )}

          {query.trim() && loading && (
            <div className="py-8 text-center text-xs text-neutral-400">检索中...</div>
          )}

          {query.trim() && !loading && results && totalCount === 0 && (
            <div className="py-10 text-center text-xs text-neutral-400">
              未找到与「{query}」匹配的记录
            </div>
          )}

          {notes.length > 0 && (
            <div>
              <div className="px-2 pb-1.5 text-[11px] font-medium text-neutral-400 flex items-center gap-1.5">
                <FileText className="w-3.5 h-3.5" /> 标签笔记 ({notes.length})
              </div>
              <div className="space-y-1">
                {notes.map((n) => (
                  <button
                    key={n.id}
                    onClick={() => {
                      onNavigate('notes', n.source_id)
                      onClose()
                    }}
                    className="w-full text-left px-3 py-2 rounded-lg hover:bg-neutral-50 transition"
                  >
                    <div className="text-sm font-medium text-neutral-900 flex items-center gap-2 flex-wrap">
                      <span>{n.title}</span>
                      {(n.tags || []).map((t) => (
                        <span key={t} className="text-[10px] text-neutral-500 bg-neutral-100 px-1.5 py-0.5 rounded">
                          #{t}
                        </span>
                      ))}
                    </div>
                    <div className="text-xs text-neutral-500 line-clamp-1 mt-0.5">
                      {n.content_md}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {inbox.length > 0 && (
            <div>
              <div className="px-2 pb-1.5 text-[11px] font-medium text-neutral-400 flex items-center gap-1.5">
                <History className="w-3.5 h-3.5" /> 历史原稿 ({inbox.length})
              </div>
              <div className="space-y-1">
                {inbox.map((item) => (
                  <button
                    key={item.id}
                    onClick={() => {
                      onNavigate('history', item.id)
                      onClose()
                    }}
                    className="w-full text-left px-3 py-2 rounded-lg hover:bg-neutral-50 transition"
                  >
                    <div className="text-xs text-neutral-500 mb-0.5">
                      #{item.id} · {item.created_at}
                    </div>
                    <div className="text-sm text-neutral-800 line-clamp-1">{item.raw_text}</div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

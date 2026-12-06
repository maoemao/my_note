import { useState } from 'react'
import {
  Activity,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  FolderOpen,
  Plus,
  RefreshCw,
  Search,
  Tag,
  Trash2,
  X,
} from 'lucide-react'
import { api } from '../api'
import { CATEGORIES, type Note } from '../types'
import { copyRichMarkdown } from '../utils/clipboard'
import { MarkdownView } from './MarkdownView'
import { TracePanel } from './TracePanel'

export function NotesView({
  items,
  selectedCategory,
  onSelectCategory,
  selectedTag,
  onSelectTag,
  onReprocess,
  onRefresh,
}: {
  items: Note[]
  selectedCategory: string
  onSelectCategory: (cat: string) => void
  selectedTag: string
  onSelectTag: (tag: string) => void
  onReprocess: (sourceId: number) => void
  onRefresh: () => void
}) {
  const [query, setQuery] = useState('')
  const [showAllTags, setShowAllTags] = useState(false)
  const [viewRaw, setViewRaw] = useState<Record<number, boolean>>({})
  const [showSource, setShowSource] = useState<Record<number, boolean>>({})
  const [showTrace, setShowTrace] = useState<Record<number, boolean>>({})
  const [addingTagFor, setAddingTagFor] = useState<number | null>(null)
  const [newTagText, setNewTagText] = useState('')
  const [copiedId, setCopiedId] = useState<number | null>(null)

  // 一级大类计数
  const catCounts: Record<string, number> = {}
  for (const n of items) {
    const c = n.category || '其他'
    catCounts[c] = (catCounts[c] || 0) + 1
  }

  // 二级小标签：仅统计当前选中大类下的标签，彻底告别 5 行标签墙
  const notesInCat = selectedCategory
    ? items.filter((n) => (n.category || '其他') === selectedCategory)
    : items

  const tagCountMap: Record<string, number> = {}
  for (const n of notesInCat) {
    for (const t of n.tags || []) {
      tagCountMap[t] = (tagCountMap[t] || 0) + 1
    }
  }
  const sortedTags = Object.entries(tagCountMap).sort((a, b) => b[1] - a[1])
  const visibleTags = showAllTags ? sortedTags : sortedTags.slice(0, 10)

  const filtered = notesInCat.filter((n) => {
    if (selectedTag && !(n.tags || []).includes(selectedTag)) return false
    if (query.trim()) {
      const q = query.trim().toLowerCase()
      return (
        n.title.toLowerCase().includes(q) ||
        (n.category || '').toLowerCase().includes(q) ||
        n.content_md.toLowerCase().includes(q) ||
        (n.raw_text || '').toLowerCase().includes(q) ||
        (n.tags || []).some((t) => t.toLowerCase().includes(q))
      )
    }
    return true
  })

  const handleAddTag = async (note: Note) => {
    const t = newTagText.trim().replace(/^#/, '')
    if (!t) return
    if (!note.tags.includes(t)) {
      await api.updateNote(note.id, { tags: [...note.tags, t] })
      onRefresh()
    }
    setNewTagText('')
    setAddingTagFor(null)
  }

  const handleRemoveTag = async (note: Note, target: string) => {
    await api.updateNote(note.id, { tags: note.tags.filter((x) => x !== target) })
    onRefresh()
  }

  const handleChangeCategory = async (note: Note, nextCat: string) => {
    await api.updateNote(note.id, { category: nextCat })
    onRefresh()
  }

  return (
    <div className="max-w-4xl mx-auto space-y-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h2 className="text-lg font-semibold text-neutral-900 flex items-center gap-2">
            <Tag className="w-5 h-5 text-neutral-500" /> 两级分类笔记库
          </h2>
          <p className="text-xs text-neutral-500 mt-0.5">
            先选大类、再按小标签精准筛选；新笔记会自动注入已有标签库，避免标签碎片化
          </p>
        </div>
      </div>

      {/* Search bar */}
      <div className="relative">
        <Search className="w-4 h-4 text-neutral-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索标题、大类、小标签或正文关键词..."
          className="w-full bg-white border border-neutral-200 rounded-xl pl-10 pr-4 py-2.5 text-sm focus:outline-none focus:border-neutral-400"
        />
      </div>

      {/* Two-Tier Filter Bar */}
      <div className="bg-white rounded-2xl border border-neutral-200/80 p-3 space-y-2.5 shadow-2xs">
        {/* Tier 1: Fixed Categories (Single Clean Row) */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          <button
            onClick={() => {
              onSelectCategory('')
              onSelectTag('')
            }}
            className={`text-xs px-3 py-1.5 rounded-xl shrink-0 transition inline-flex items-center gap-1.5 ${
              selectedCategory === ''
                ? 'bg-neutral-900 text-white font-medium shadow-2xs'
                : 'bg-neutral-100 text-neutral-600 hover:bg-neutral-200/70'
            }`}
          >
            <FolderOpen className="w-3.5 h-3.5" />
            全部 <span className="opacity-70 font-mono text-[11px]">{items.length}</span>
          </button>

          {CATEGORIES.map((cat) => {
            const count = catCounts[cat] || 0
            if (count === 0 && selectedCategory !== cat) return null
            const active = selectedCategory === cat
            return (
              <button
                key={cat}
                onClick={() => {
                  onSelectCategory(active ? '' : cat)
                  onSelectTag('')
                }}
                className={`text-xs px-3 py-1.5 rounded-xl shrink-0 transition inline-flex items-center gap-1.5 ${
                  active
                    ? 'bg-neutral-900 text-white font-medium shadow-2xs'
                    : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200/70'
                }`}
              >
                {cat} <span className="opacity-65 font-mono text-[11px]">{count}</span>
              </button>
            )
          })}
        </div>

        {/* Tier 2: Sub-tags under current category (compact, collapsible) */}
        {sortedTags.length > 0 && (
          <div className="pt-2 border-t border-neutral-100 flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] text-neutral-400 mr-1">
              {selectedCategory ? `${selectedCategory} 标签:` : '热门标签:'}
            </span>
            {visibleTags.map(([tag, count]) => (
              <button
                key={tag}
                onClick={() => onSelectTag(tag === selectedTag ? '' : tag)}
                className={`text-[11px] px-2.5 py-0.5 rounded-full transition ${
                  selectedTag === tag
                    ? 'bg-blue-600 text-white font-medium'
                    : 'bg-neutral-100/90 text-neutral-600 hover:bg-neutral-200/70'
                }`}
              >
                #{tag} <span className="opacity-60 font-mono">{count}</span>
              </button>
            ))}
            {sortedTags.length > 10 && (
              <button
                onClick={() => setShowAllTags((v) => !v)}
                className="inline-flex items-center gap-0.5 text-[11px] text-neutral-400 hover:text-neutral-700 px-2 py-0.5"
              >
                {showAllTags ? (
                  <>
                    收起 <ChevronUp className="w-3 h-3" />
                  </>
                ) : (
                  <>
                    展开全部 ({sortedTags.length}) <ChevronDown className="w-3 h-3" />
                  </>
                )}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Notes List */}
      {filtered.length === 0 ? (
        <div className="bg-white rounded-2xl border border-dashed border-neutral-200 py-14 text-center text-sm text-neutral-400">
          暂无匹配的笔记
        </div>
      ) : (
        <div className="space-y-4">
          {filtered.map((n) => {
            const isRaw = Boolean(viewRaw[n.id])
            const traceOpen = Boolean(showTrace[n.id])

            return (
              <div
                key={n.id}
                className="bg-white rounded-2xl border border-neutral-200/90 shadow-sm overflow-hidden"
              >
                {/* Note Header */}
                <div className="px-4 sm:px-5 py-3.5 border-b border-neutral-100 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5 bg-neutral-50/40">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <select
                        value={n.category || '其他'}
                        onChange={(e) => handleChangeCategory(n, e.target.value)}
                        title="切换所属大类"
                        className="text-[11px] font-medium bg-neutral-900 text-white rounded-md px-2 py-0.5 focus:outline-none cursor-pointer"
                      >
                        {CATEGORIES.map((c) => (
                          <option key={c} value={c} className="bg-white text-neutral-900">
                            {c}
                          </option>
                        ))}
                      </select>
                      <h3 className="text-base font-semibold text-neutral-900 break-words">
                        {n.title}
                      </h3>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap">
                      {(n.tags || []).map((t) => (
                        <span
                          key={t}
                          className="inline-flex items-center gap-1 text-xs font-medium text-neutral-700 bg-neutral-100 px-2.5 py-0.5 rounded-full"
                        >
                          <button
                            type="button"
                            onClick={() => onSelectTag(t)}
                            className="hover:text-blue-600"
                          >
                            #{t}
                          </button>
                          <button
                            type="button"
                            title="移除标签"
                            onClick={() => handleRemoveTag(n, t)}
                            className="text-neutral-400 hover:text-red-500"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                      {addingTagFor === n.id ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault()
                            handleAddTag(n)
                          }}
                          className="inline-flex items-center"
                        >
                          <input
                            autoFocus
                            value={newTagText}
                            onChange={(e) => setNewTagText(e.target.value)}
                            onBlur={() => {
                              if (!newTagText.trim()) setAddingTagFor(null)
                            }}
                            placeholder="输入标签回车"
                            className="w-24 text-xs px-2 py-0.5 border border-neutral-300 rounded-full focus:outline-none focus:border-neutral-600"
                          />
                        </form>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setAddingTagFor(n.id)
                            setNewTagText('')
                          }}
                          className="inline-flex items-center gap-0.5 text-[11px] text-neutral-400 hover:text-neutral-700 border border-dashed border-neutral-300 px-2 py-0.5 rounded-full transition"
                        >
                          <Plus className="w-3 h-3" /> 标签
                        </button>
                      )}
                      <span className="text-[11px] text-neutral-400 ml-1">{n.created_at}</span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                    <div className="inline-flex bg-neutral-100 p-0.5 rounded-lg text-[11px]">
                      <button
                        onClick={() => setViewRaw((v) => ({ ...v, [n.id]: false }))}
                        className={`px-2 py-1 rounded-md transition ${
                          !isRaw
                            ? 'bg-white text-neutral-900 shadow-sm font-medium'
                            : 'text-neutral-500'
                        }`}
                      >
                        Markdown
                      </button>
                      <button
                        onClick={() => setViewRaw((v) => ({ ...v, [n.id]: true }))}
                        className={`px-2 py-1 rounded-md transition ${
                          isRaw
                            ? 'bg-white text-neutral-900 shadow-sm font-medium'
                            : 'text-neutral-500'
                        }`}
                      >
                        原稿
                      </button>
                    </div>

                    {!isRaw && (
                      <>
                        <button
                          title="双轨复制：粘进苹果备忘录带漂亮格式，粘进编辑器为 Markdown"
                          onClick={async () => {
                            if (await copyRichMarkdown(n.content_md)) {
                              setCopiedId(n.id)
                              setTimeout(() => setCopiedId(null), 1600)
                            }
                          }}
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] transition ${
                            copiedId === n.id
                              ? 'text-emerald-700 bg-emerald-50'
                              : 'text-neutral-500 hover:text-neutral-900 hover:bg-neutral-100'
                          }`}
                        >
                          {copiedId === n.id ? (
                            <>
                              <Check className="w-3 h-3" /> 已复制
                            </>
                          ) : (
                            <>
                              <Copy className="w-3 h-3" /> 复制笔记
                            </>
                          )}
                        </button>
                        <button
                          title="查看 Markdown 源码"
                          onClick={() => setShowSource((s) => ({ ...s, [n.id]: !s[n.id] }))}
                          className={`p-1.5 rounded-md transition ${
                            showSource[n.id]
                              ? 'bg-neutral-200 text-neutral-900'
                              : 'text-neutral-400 hover:text-neutral-700 hover:bg-neutral-100'
                          }`}
                        >
                          <Code2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}

                    {n.trace && n.trace.length > 0 && (
                      <button
                        title="查看执行记录"
                        onClick={() => setShowTrace((t) => ({ ...t, [n.id]: !traceOpen }))}
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] transition ${
                          traceOpen
                            ? 'bg-neutral-900 text-white'
                            : 'text-neutral-500 hover:text-neutral-900 hover:bg-neutral-100'
                        }`}
                      >
                        <Activity className="w-3 h-3" /> 记录
                      </button>
                    )}

                    <button
                      title="带原稿回到收件箱重新排版打标"
                      onClick={() => onReprocess(n.source_id)}
                      className="p-1.5 text-neutral-400 hover:text-neutral-800 rounded-md hover:bg-neutral-100"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                    </button>

                    <button
                      title="删除笔记"
                      onClick={async () => {
                        await api.deleteNote(n.id)
                        onRefresh()
                      }}
                      className="p-1.5 text-neutral-400 hover:text-red-600 rounded-md hover:bg-red-50"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {traceOpen && n.trace && (
                  <div className="px-4 sm:px-5 pt-3">
                    <TracePanel
                      trace={n.trace}
                      processingMs={n.processing_ms || 0}
                      isRunning={false}
                    />
                  </div>
                )}

                <div className="p-4 sm:p-5">
                  {isRaw ? (
                    <pre className="text-xs font-mono bg-neutral-50 border border-neutral-200/80 rounded-xl p-3 whitespace-pre-wrap break-words text-neutral-800 overflow-x-auto">
                      {n.raw_text || n.content_md}
                    </pre>
                  ) : showSource[n.id] ? (
                    <pre className="text-xs font-mono bg-neutral-50 border border-neutral-200/80 rounded-xl p-3 whitespace-pre-wrap break-words text-neutral-800 overflow-x-auto">
                      {n.content_md}
                    </pre>
                  ) : (
                    <MarkdownView content={n.content_md} />
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

import { useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  ClipboardPaste,
  Code2,
  Copy,
  FileUp,
  History,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Tag,
  Trash2,
  X,
} from 'lucide-react'
import { api } from '../api'
import type { ActiveTab, InboxItem, OllamaStatus } from '../types'
import { copyRichMarkdown } from '../utils/clipboard'
import { htmlToMarkdown, SAMPLE_PRESETS } from '../utils/turndown'
import { MarkdownView } from './MarkdownView'
import { TracePanel } from './TracePanel'

interface Props {
  mode: 'current' | 'history'
  items: InboxItem[]
  totalHistoryCount?: number
  ollama: OllamaStatus | null
  highlightId?: number | null
  onCreated?: (item: InboxItem) => void
  onReprocess?: (id: number) => void
  onRefresh: () => void
  onNavigateTab: (tab: ActiveTab) => void
  onSelectTag?: (tag: string) => void
}

type ViewMode = 'ai_md' | 'raw'

export function InboxView({
  mode,
  items,
  totalHistoryCount = 0,
  ollama,
  highlightId,
  onCreated,
  onReprocess,
  onRefresh,
  onNavigateTab,
  onSelectTag,
}: Props) {
  const [rawText, setRawText] = useState('')
  const [rawHtml, setRawHtml] = useState('')
  const [baseMd, setBaseMd] = useState('')
  const [importedFile, setImportedFile] = useState('')
  const [importNotice, setImportNotice] = useState('')
  const [isDragging, setIsDragging] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const dragDepthRef = useRef(0)
  const [viewModes, setViewModes] = useState<Record<number, ViewMode>>({})
  const [showMdSource, setShowMdSource] = useState<Record<number, boolean>>({})
  const [showTrace, setShowTrace] = useState<Record<number, boolean>>({})
  const [addingTagFor, setAddingTagFor] = useState<number | null>(null)
  const [newTagText, setNewTagText] = useState('')
  const [copiedId, setCopiedId] = useState<number | null>(null)

  const isTraceVisible = (item: InboxItem) => {
    if (showTrace[item.id] !== undefined) return showTrace[item.id]
    return mode === 'current' ? true : item.status === 'processing'
  }

  const isSupportedDocFile = (file: File) =>
    /\.(md|markdown|txt)$/i.test(file.name) ||
    file.type === 'text/markdown' ||
    file.type === 'text/plain'

  const handleImportFiles = async (fileList: FileList | File[]) => {
    const allFiles = Array.from(fileList)
    const validFiles = allFiles.filter(isSupportedDocFile)
    if (validFiles.length === 0) {
      setImportNotice('仅支持导入 .md / .markdown / .txt 文本文档')
      return
    }
    setImportNotice('')

    // 单文件：载入输入框，方便预览后点击「保存并 AI 排版打标」或「仅存原稿」
    if (validFiles.length === 1) {
      const file = validFiles[0]
      const text = (await file.text()).replace(/^\uFEFF/, '').trim()
      if (!text) {
        setImportNotice(`文件 ${file.name} 内容为空`)
        return
      }
      setRawText(text)
      setRawHtml('')
      setBaseMd(text)
      setImportedFile(file.name)
      return
    }

    // 多文件：直接批量入库并排队 AI 排版打标
    setSubmitting(true)
    try {
      let okCount = 0
      let lastCreated: InboxItem | null = null
      for (const file of validFiles) {
        const text = (await file.text()).replace(/^\uFEFF/, '').trim()
        if (!text) continue
        const created = await api.createInbox({
          raw_text: text,
          raw_html: '',
          base_markdown: text,
          auto_process: true,
        })
        setShowTrace((t) => ({ ...t, [created.id]: true }))
        lastCreated = created
        okCount += 1
      }
      if (lastCreated) onCreated?.(lastCreated)
      setImportNotice(`已批量导入 ${okCount} 个文档并加入 AI 整理队列`)
      onRefresh()
    } finally {
      setSubmitting(false)
    }
  }

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (e.clipboardData.files && e.clipboardData.files.length > 0) {
      const docFiles = Array.from(e.clipboardData.files).filter(isSupportedDocFile)
      if (docFiles.length > 0) {
        e.preventDefault()
        void handleImportFiles(docFiles)
        return
      }
    }
    const html = e.clipboardData.getData('text/html')
    if (html && html.trim()) {
      setRawHtml(html)
      const converted = htmlToMarkdown(html)
      if (converted) setBaseMd(converted)
    }
  }

  const handleTextChange = (val: string) => {
    setRawText(val)
    if (!val.trim()) {
      setRawHtml('')
      setBaseMd('')
      setImportedFile('')
      setImportNotice('')
    }
  }

  const applySample = (preset: (typeof SAMPLE_PRESETS)[number]) => {
    setRawText(preset.raw_text)
    setRawHtml(preset.raw_html)
    setBaseMd(preset.raw_html ? htmlToMarkdown(preset.raw_html) : '')
    setImportedFile('')
    setImportNotice('')
  }

  const handleSubmit = async (autoProcess?: boolean) => {
    const text = rawText.trim()
    if (!text) return
    setSubmitting(true)
    try {
      const computedBaseMd = baseMd || (rawHtml ? htmlToMarkdown(rawHtml) : text)
      const created = await api.createInbox({
        raw_text: text,
        raw_html: rawHtml,
        base_markdown: computedBaseMd,
        auto_process: autoProcess,
      })
      setShowTrace((t) => ({ ...t, [created.id]: true }))
      onCreated?.(created)
      setRawText('')
      setRawHtml('')
      setBaseMd('')
      setImportedFile('')
      setImportNotice('')
      onRefresh()
    } finally {
      setSubmitting(false)
    }
  }

  const handleProcessAll = async () => {
    await api.processAllPending()
    onRefresh()
  }

  const handleReprocess = async (id: number) => {
    setShowTrace((t) => ({ ...t, [id]: true }))
    if (onReprocess) {
      onReprocess(id)
      return
    }
    await api.reprocessInbox(id)
    onRefresh()
  }

  const handleDelete = async (id: number) => {
    await api.deleteInbox(id)
    onRefresh()
  }

  const handleAddTag = async (noteId: number, currentTags: string[]) => {
    const t = newTagText.trim().replace(/^#/, '')
    if (!t) return
    if (!currentTags.includes(t)) {
      await api.updateNote(noteId, { tags: [...currentTags, t] })
      onRefresh()
    }
    setNewTagText('')
    setAddingTagFor(null)
  }

  const handleRemoveTag = async (noteId: number, currentTags: string[], target: string) => {
    await api.updateNote(noteId, { tags: currentTags.filter((x) => x !== target) })
    onRefresh()
  }

  const pendingOrErrorCount = items.filter(
    (i) => i.status === 'pending' || i.status === 'error'
  ).length

  return (
    <div className="max-w-4xl mx-auto space-y-5">
      {mode === 'current' ? (
        <div
          onDragEnter={(e) => {
            e.preventDefault()
            dragDepthRef.current += 1
            if (e.dataTransfer.types.includes('Files')) setIsDragging(true)
          }}
          onDragOver={(e) => {
            e.preventDefault()
            if (e.dataTransfer.types.includes('Files')) {
              e.dataTransfer.dropEffect = 'copy'
              if (!isDragging) setIsDragging(true)
            }
          }}
          onDragLeave={(e) => {
            e.preventDefault()
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
            if (dragDepthRef.current === 0) setIsDragging(false)
          }}
          onDrop={(e) => {
            e.preventDefault()
            dragDepthRef.current = 0
            setIsDragging(false)
            if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
              void handleImportFiles(e.dataTransfer.files)
            }
          }}
          className={`relative bg-white rounded-2xl border shadow-sm overflow-hidden transition ${
            isDragging
              ? 'border-blue-400 ring-2 ring-blue-100'
              : 'border-neutral-200/90'
          }`}
        >
          {isDragging && (
            <div className="absolute inset-0 z-20 bg-blue-50/90 backdrop-blur-[1px] flex flex-col items-center justify-center gap-1.5 pointer-events-none">
              <FileUp className="w-7 h-7 text-blue-600" />
              <div className="text-sm font-semibold text-blue-900">
                松手导入 .md / .txt 文档
              </div>
              <div className="text-xs text-blue-700">
                单文件载入编辑区 · 多文件自动批量入库并 AI 排版
              </div>
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept=".md,.markdown,.txt,text/markdown,text/plain"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                void handleImportFiles(e.target.files)
              }
              e.target.value = ''
            }}
          />

          <div className="px-3.5 sm:px-4 py-3 border-b border-neutral-100 flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 flex-wrap">
              <ClipboardPaste className="w-4 h-4 text-neutral-500" />
              <span className="text-sm font-medium text-neutral-800">随手粘贴 / 拖入 .md 文档</span>
              {importedFile && (
                <span className="text-[11px] font-medium text-blue-700 bg-blue-50 border border-blue-200/70 px-2 py-0.5 rounded-full">
                  已导入 {importedFile}
                </span>
              )}
              {rawHtml && (
                <span className="text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200/70 px-2 py-0.5 rounded-full">
                  已捕获富文本 HTML
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 px-2.5 py-1 rounded-md transition"
              >
                <FileUp className="w-3 h-3" /> 导入 .md
              </button>
              {SAMPLE_PRESETS.map((p, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => applySample(p)}
                  className="text-[11px] text-neutral-500 hover:text-neutral-900 bg-neutral-100 hover:bg-neutral-200/70 px-2.5 py-1 rounded-md transition"
                >
                  {idx === 0 ? '示例：混合笔记' : '示例：技术备忘'}
                </button>
              ))}
            </div>
          </div>

          <textarea
            value={rawText}
            onChange={(e) => handleTextChange(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                handleSubmit()
              }
            }}
            rows={5}
            placeholder="粘贴任意内容，或直接把本地 .md / .txt 文档拖到这里（支持多文件批量拖入）...&#10;保留完整上下文，由本地模型自动生成标题、分类标签并流式输出漂亮的 Markdown。"
            className="w-full px-3.5 sm:px-4 py-3 text-sm leading-relaxed text-neutral-900 placeholder:text-neutral-400 focus:outline-none resize-y"
          />

          <div className="px-3.5 sm:px-4 py-2.5 bg-neutral-50/80 border-t border-neutral-100 flex items-center justify-between gap-2 flex-wrap">
            <div className="text-xs text-neutral-500 flex items-center gap-2 flex-wrap">
              <span className="hidden sm:inline">⌘ + Enter 快速保存 · 支持拖拽 .md</span>
              {importNotice && (
                <span className="text-blue-700 bg-blue-50 px-2 py-0.5 rounded">
                  {importNotice}
                </span>
              )}
              {ollama && !ollama.connected && (
                <span className="text-amber-700 bg-amber-50 px-2 py-0.5 rounded">
                  Ollama 未连接
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 ml-auto">
              <button
                type="button"
                disabled={submitting || !rawText.trim()}
                onClick={() => handleSubmit(false)}
                className="px-3 py-1.5 text-xs font-medium text-neutral-700 bg-white border border-neutral-200 rounded-lg hover:bg-neutral-50 disabled:opacity-40 transition"
              >
                仅存原稿
              </button>
              <button
                type="button"
                disabled={submitting || !rawText.trim()}
                onClick={() => handleSubmit(true)}
                className="px-3.5 py-1.5 text-xs font-medium text-white bg-neutral-900 hover:bg-neutral-800 rounded-lg disabled:opacity-40 transition inline-flex items-center gap-1.5"
              >
                {submitting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Send className="w-3.5 h-3.5" />
                )}
                保存并 AI 排版打标
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h2 className="text-lg font-semibold text-neutral-900 flex items-center gap-2">
              <History className="w-5 h-5 text-neutral-500" /> 历史记录
            </h2>
            <p className="text-xs text-neutral-500 mt-0.5">
              共 {items.length} 条历史原稿与 AI 排版快照，可随时回看执行记录或重新排版
            </p>
          </div>
          <button
            onClick={() => onNavigateTab('inbox')}
            className="text-xs font-medium text-neutral-700 bg-white border border-neutral-200 hover:bg-neutral-50 px-3 py-1.5 rounded-lg transition"
          >
            去收件箱新建 →
          </button>
        </div>
      )}

      {pendingOrErrorCount > 0 && (
        <div className="flex items-center justify-between bg-amber-50/80 border border-amber-200/80 rounded-xl px-4 py-2.5 gap-2">
          <span className="text-xs text-amber-900">
            当前有 <strong>{pendingOrErrorCount}</strong> 条待整理/失败记录
          </span>
          <button
            onClick={handleProcessAll}
            className="text-xs font-medium text-amber-900 bg-white border border-amber-300 hover:bg-amber-100/60 px-3 py-1 rounded-lg inline-flex items-center gap-1.5 transition shrink-0"
          >
            <Sparkles className="w-3.5 h-3.5" /> 一键整理
          </button>
        </div>
      )}

      <div className="space-y-4">
        {items.length === 0 ? (
          <div className="bg-white rounded-2xl border border-dashed border-neutral-200 py-12 px-4 text-center space-y-2">
            {mode === 'current' ? (
              <>
                <p className="text-sm text-neutral-600 font-medium">当前页等待新文案</p>
                <p className="text-xs text-neutral-400">
                  本次提交的新文案和实时执行记录会停留在这里（支持多条）；切换标签后自动归入「标签笔记库」与「历史记录」。
                </p>
                {totalHistoryCount > 0 && (
                  <button
                    onClick={() => onNavigateTab('notes')}
                    className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:text-blue-700 bg-blue-50 hover:bg-blue-100/70 px-3 py-1.5 rounded-lg transition"
                  >
                    <Tag className="w-3.5 h-3.5" /> 去标签笔记库按标签找文章
                  </button>
                )}
              </>
            ) : (
              <p className="text-sm text-neutral-400">暂无历史记录</p>
            )}
          </div>
        ) : (
          items.map((item) => {
            const viewMode: ViewMode = viewModes[item.id] || 'ai_md'
            const isHighlighted = highlightId === item.id
            const traceOpen = isTraceVisible(item)
            const note = item.notes?.[0]

            return (
              <div
                key={item.id}
                className={`bg-white rounded-2xl border transition shadow-sm overflow-hidden ${
                  isHighlighted ? 'border-blue-400 ring-2 ring-blue-100' : 'border-neutral-200/90'
                }`}
              >
                {/* Header */}
                <div className="px-3.5 sm:px-4 py-2.5 border-b border-neutral-100 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 bg-neutral-50/50">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-mono text-neutral-400">#{item.id}</span>
                    <span className="text-[11px] text-neutral-500">{item.created_at}</span>

                    {item.status === 'processing' && (
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700 bg-blue-50 px-2 py-0.5 rounded-full">
                        <Loader2 className="w-3 h-3 animate-spin" /> AI 排版打标中...
                      </span>
                    )}
                    {item.status === 'pending' && (
                      <span className="text-[11px] font-medium text-neutral-600 bg-neutral-100 px-2 py-0.5 rounded-full">
                        排队中
                      </span>
                    )}
                    {item.status === 'done' && (
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full">
                        <CheckCircle2 className="w-3 h-3" /> 已整理
                      </span>
                    )}
                    {item.status === 'error' && (
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-red-700 bg-red-50 px-2 py-0.5 rounded-full">
                        <AlertTriangle className="w-3 h-3" /> 失败
                      </span>
                    )}

                    {item.model_used && item.processing_ms > 0 && (
                      <span className="text-[11px] font-mono text-neutral-400">
                        {item.model_used} · {(item.processing_ms / 1000).toFixed(1)}s
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    <div className="inline-flex bg-neutral-100 p-0.5 rounded-lg text-[11px]">
                      <button
                        onClick={() => setViewModes((m) => ({ ...m, [item.id]: 'ai_md' }))}
                        className={`px-2 py-1 rounded-md transition ${
                          viewMode === 'ai_md'
                            ? 'bg-white text-neutral-900 shadow-sm font-medium'
                            : 'text-neutral-500 hover:text-neutral-800'
                        }`}
                      >
                        Markdown 排版
                      </button>
                      <button
                        onClick={() => setViewModes((m) => ({ ...m, [item.id]: 'raw' }))}
                        className={`px-2 py-1 rounded-md transition ${
                          viewMode === 'raw'
                            ? 'bg-white text-neutral-900 shadow-sm font-medium'
                            : 'text-neutral-500 hover:text-neutral-800'
                        }`}
                      >
                        原稿快照
                      </button>
                    </div>

                    {viewMode === 'ai_md' && (
                      <>
                        <button
                          title="双轨复制：粘进苹果备忘录带漂亮格式，粘进编辑器为 Markdown"
                          onClick={async () => {
                            const md = item.markdown_content || item.base_markdown
                            if (await copyRichMarkdown(md)) {
                              setCopiedId(item.id)
                              setTimeout(() => setCopiedId(null), 1600)
                            }
                          }}
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] transition ${
                            copiedId === item.id
                              ? 'text-emerald-700 bg-emerald-50'
                              : 'text-neutral-500 hover:text-neutral-900 hover:bg-neutral-100'
                          }`}
                        >
                          {copiedId === item.id ? (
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
                          title="切换渲染/Markdown 源码"
                          onClick={() =>
                            setShowMdSource((s) => ({ ...s, [item.id]: !s[item.id] }))
                          }
                          className={`p-1.5 rounded-md transition ${
                            showMdSource[item.id]
                              ? 'bg-neutral-200 text-neutral-900'
                              : 'text-neutral-400 hover:text-neutral-700 hover:bg-neutral-100'
                          }`}
                        >
                          <Code2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}

                    <button
                      title="展开/收起 Agent 执行记录"
                      onClick={() => setShowTrace((t) => ({ ...t, [item.id]: !traceOpen }))}
                      className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] transition ${
                        traceOpen
                          ? 'bg-neutral-900 text-white'
                          : 'text-neutral-500 hover:text-neutral-900 hover:bg-neutral-100'
                      }`}
                    >
                      <Activity className="w-3 h-3" /> 执行记录
                    </button>

                    <button
                      title="重新打标并排版"
                      onClick={() => handleReprocess(item.id)}
                      className="p-1.5 rounded-md text-neutral-400 hover:text-neutral-800 hover:bg-neutral-100 transition"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                    </button>

                    <button
                      title="删除"
                      onClick={() => handleDelete(item.id)}
                      className="p-1.5 rounded-md text-neutral-400 hover:text-red-600 hover:bg-red-50 transition"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* Title & Editable Tags Bar */}
                {note && (
                  <div className="px-3.5 sm:px-4 py-2.5 border-b border-neutral-100 flex items-center justify-between gap-2 flex-wrap bg-white">
                    <div className="text-base font-semibold text-neutral-900">{note.title}</div>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {note.tags.map((t) => (
                        <span
                          key={t}
                          className="inline-flex items-center gap-1 text-xs font-medium text-neutral-700 bg-neutral-100 hover:bg-neutral-200/70 px-2.5 py-0.5 rounded-full transition"
                        >
                          <button
                            type="button"
                            onClick={() => onSelectTag?.(t)}
                            className="hover:text-blue-600"
                          >
                            #{t}
                          </button>
                          <button
                            type="button"
                            title="移除标签"
                            onClick={() => handleRemoveTag(note.id, note.tags, t)}
                            className="text-neutral-400 hover:text-red-500"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                      {addingTagFor === note.id ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault()
                            handleAddTag(note.id, note.tags)
                          }}
                          className="inline-flex items-center gap-1"
                        >
                          <input
                            autoFocus
                            value={newTagText}
                            onChange={(e) => setNewTagText(e.target.value)}
                            onBlur={() => {
                              if (!newTagText.trim()) setAddingTagFor(null)
                            }}
                            placeholder="新标签"
                            className="w-20 text-xs px-2 py-0.5 border border-neutral-300 rounded-full focus:outline-none focus:border-neutral-600"
                          />
                        </form>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setAddingTagFor(note.id)
                            setNewTagText('')
                          }}
                          className="inline-flex items-center gap-0.5 text-[11px] text-neutral-400 hover:text-neutral-700 border border-dashed border-neutral-300 px-2 py-0.5 rounded-full transition"
                        >
                          <Plus className="w-3 h-3" /> 标签
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {item.ai_error && (
                  <div className="px-3.5 sm:px-4 py-2 bg-red-50 border-b border-red-100 text-xs text-red-700 font-mono break-all">
                    {item.ai_error}
                  </div>
                )}

                {traceOpen && (
                  <div className="px-3.5 sm:px-4 pt-3">
                    <TracePanel
                      trace={item.trace || []}
                      processingMs={item.processing_ms}
                      isRunning={item.status === 'processing' || item.status === 'pending'}
                    />
                  </div>
                )}

                <div className="p-3.5 sm:p-5">
                  {viewMode === 'raw' ? (
                    <pre className="text-xs font-mono bg-neutral-50 border border-neutral-200/80 rounded-xl p-3 whitespace-pre-wrap break-words text-neutral-800 overflow-x-auto">
                      {item.raw_text}
                    </pre>
                  ) : showMdSource[item.id] ? (
                    <pre className="text-xs font-mono bg-neutral-50 border border-neutral-200/80 rounded-xl p-3 whitespace-pre-wrap break-words text-neutral-800 overflow-x-auto">
                      {item.markdown_content || item.base_markdown}
                    </pre>
                  ) : (
                    <MarkdownView content={item.markdown_content || item.base_markdown} />
                  )}
                </div>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

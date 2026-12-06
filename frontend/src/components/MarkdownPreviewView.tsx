import { useRef, useState } from 'react'
import {
  Check,
  Columns2,
  Copy,
  Eye,
  FileCode2,
  FileText,
  FileUp,
  Send,
  Trash2,
} from 'lucide-react'
import { api } from '../api'
import type { InboxItem } from '../types'
import { copyRichMarkdown, copyToClipboard } from '../utils/clipboard'
import { MarkdownView } from './MarkdownView'

interface Props {
  onSendToInbox?: (created: InboxItem) => void
}

type LayoutMode = 'split' | 'edit' | 'preview'

const DEFAULT_SAMPLE = `# Markdown 实时预览

直接在这里**粘贴 / 输入 Markdown**，或者把本地的 \`.md\` 文件**拖到页面任意位置**即可自动预览。

## 支持的功能
- 实时渲染 **GFM 表格**、列表、引用、链接与代码块
- 每个指令代码块自带「复制指令」按钮
- 点击右上角「复制富文本」可直接粘进 **Apple 备忘录**（保留标题、表格与代码块格式）

| 功能 | 说明 |
| :--- | :--- |
| 拖拽文件 | 直接把 \`.md\` / \`.txt\` 拖到页面松手即预览 |
| 双轨复制 | 粘进备忘录带格式，粘进编辑器为纯 Markdown |

\`\`\`bash
# 示例终端指令（右上角可一键复制）
echo "Hello MyNote Markdown Preview!"
\`\`\`
`

export function MarkdownPreviewView({ onSendToInbox }: Props) {
  const [content, setContent] = useState(DEFAULT_SAMPLE)
  const [fileName, setFileName] = useState<string>('')
  const [layout, setLayout] = useState<LayoutMode>('split')
  const [isDragging, setIsDragging] = useState(false)
  const [copiedRich, setCopiedRich] = useState(false)
  const [copiedRaw, setCopiedRaw] = useState(false)
  const [saving, setSaving] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const dragDepthRef = useRef(0)

  const readFile = (file: File) => {
    const reader = new FileReader()
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : ''
      setContent(text)
      setFileName(file.name)
      // 拖入或打开文件后，移动端自动切到预览，桌面端保持分屏或预览
      if (window.innerWidth < 768) {
        setLayout('preview')
      }
    }
    reader.readAsText(file, 'utf-8')
  }

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragDepthRef.current += 1
    if (e.dataTransfer.types.includes('Files')) {
      setIsDragging(true)
    }
  }

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
  }

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      setIsDragging(false)
    }
  }

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragDepthRef.current = 0
    setIsDragging(false)

    const file = e.dataTransfer.files?.[0]
    if (file) {
      readFile(file)
    }
  }

  const handleCopyRich = async () => {
    if (await copyRichMarkdown(content)) {
      setCopiedRich(true)
      setTimeout(() => setCopiedRich(false), 1600)
    }
  }

  const handleCopyRaw = async () => {
    if (await copyToClipboard(content)) {
      setCopiedRaw(true)
      setTimeout(() => setCopiedRaw(false), 1600)
    }
  }

  const handleSaveToInbox = async () => {
    const text = content.trim()
    if (!text || saving) return
    setSaving(true)
    try {
      const created = await api.createInbox({
        raw_text: text,
        raw_html: '',
        base_markdown: text,
        auto_process: true,
      })
      onSendToInbox?.(created)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className="relative max-w-6xl mx-auto space-y-4 min-h-[calc(100vh-8rem)] flex flex-col"
    >
      {/* Full-area drag overlay */}
      {isDragging && (
        <div className="fixed inset-0 z-50 bg-blue-600/10 backdrop-blur-[2px] flex items-center justify-center p-6 pointer-events-none">
          <div className="bg-white border-2 border-dashed border-blue-500 rounded-3xl px-10 py-12 shadow-2xl text-center space-y-2">
            <FileUp className="w-10 h-10 text-blue-600 mx-auto" />
            <div className="text-base font-semibold text-neutral-900">
              松开鼠标，立即预览 Markdown 文件
            </div>
            <div className="text-xs text-neutral-500">支持 .md / .markdown / .txt 文件</div>
          </div>
        </div>
      )}

      {/* Header & Toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-neutral-900 flex items-center gap-2">
            <Eye className="w-5 h-5 text-neutral-500" /> Markdown 实时预览
            {fileName && (
              <span className="text-xs font-mono font-normal text-blue-700 bg-blue-50 border border-blue-200/70 px-2 py-0.5 rounded-full">
                {fileName}
              </span>
            )}
          </h2>
          <p className="text-xs text-neutral-500 mt-0.5">
            粘贴 Markdown 实时渲染，或直接拖入本地 .md 文件自动预览（共 {content.length} 字）
          </p>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <input
            ref={fileInputRef}
            type="file"
            accept=".md,.markdown,.txt,text/markdown,text/plain"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) readFile(f)
              e.target.value = ''
            }}
          />

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg bg-white border border-neutral-200 hover:bg-neutral-50 text-neutral-700 transition"
          >
            <FileUp className="w-3.5 h-3.5" /> 打开 .md
          </button>

          {/* Layout mode switcher */}
          <div className="inline-flex bg-neutral-200/70 p-0.5 rounded-lg text-[11px]">
            <button
              type="button"
              onClick={() => setLayout('split')}
              className={`hidden md:inline-flex items-center gap-1 px-2 py-1 rounded-md transition ${
                layout === 'split'
                  ? 'bg-white text-neutral-900 shadow-sm font-medium'
                  : 'text-neutral-500 hover:text-neutral-800'
              }`}
            >
              <Columns2 className="w-3 h-3" /> 分屏
            </button>
            <button
              type="button"
              onClick={() => setLayout('edit')}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-md transition ${
                layout === 'edit'
                  ? 'bg-white text-neutral-900 shadow-sm font-medium'
                  : 'text-neutral-500 hover:text-neutral-800'
              }`}
            >
              <FileCode2 className="w-3 h-3" /> 编辑
            </button>
            <button
              type="button"
              onClick={() => setLayout('preview')}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-md transition ${
                layout === 'preview'
                  ? 'bg-white text-neutral-900 shadow-sm font-medium'
                  : 'text-neutral-500 hover:text-neutral-800'
              }`}
            >
              <FileText className="w-3 h-3" /> 预览
            </button>
          </div>

          <button
            type="button"
            disabled={!content.trim()}
            onClick={handleCopyRich}
            title="双轨复制：粘进苹果备忘录带漂亮格式和表格"
            className={`inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border transition disabled:opacity-40 ${
              copiedRich
                ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                : 'bg-white border-neutral-200 text-neutral-700 hover:bg-neutral-50'
            }`}
          >
            {copiedRich ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            {copiedRich ? '已复制' : '复制富文本'}
          </button>

          <button
            type="button"
            disabled={!content.trim()}
            onClick={handleCopyRaw}
            className={`inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border transition disabled:opacity-40 ${
              copiedRaw
                ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                : 'bg-white border-neutral-200 text-neutral-700 hover:bg-neutral-50'
            }`}
          >
            {copiedRaw ? <Check className="w-3.5 h-3.5" /> : <FileCode2 className="w-3.5 h-3.5" />}
            {copiedRaw ? '已复制' : '复制 MD'}
          </button>

          <button
            type="button"
            disabled={!content.trim() || saving}
            onClick={handleSaveToInbox}
            title="发送到收件箱，由本地 AI 自动归类打标"
            className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg bg-neutral-900 hover:bg-neutral-800 text-white disabled:opacity-40 transition"
          >
            <Send className="w-3.5 h-3.5" /> 存进收件箱
          </button>

          <button
            type="button"
            title="清空内容"
            onClick={() => {
              setContent('')
              setFileName('')
            }}
            className="p-1.5 rounded-lg text-neutral-400 hover:text-red-600 hover:bg-red-50 transition"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Main Workspace */}
      <div
        className={`flex-1 grid gap-4 ${
          layout === 'split' ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1'
        }`}
      >
        {(layout === 'split' || layout === 'edit') && (
          <div className="bg-white rounded-2xl border border-neutral-200/90 shadow-sm flex flex-col overflow-hidden min-h-[420px]">
            <div className="px-4 py-2 border-b border-neutral-100 bg-neutral-50/70 flex items-center justify-between text-[11px] text-neutral-500">
              <span>Markdown 输入（支持直接粘贴或拖入 .md 文件）</span>
              <span className="font-mono">{content.split('\n').length} 行</span>
            </div>
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="在此输入或粘贴 Markdown 原文，也可以直接拖动本地 .md 文件到这里..."
              className="flex-1 w-full p-4 text-xs sm:text-sm font-mono leading-relaxed text-neutral-800 placeholder:text-neutral-400 focus:outline-none resize-none"
            />
          </div>
        )}

        {(layout === 'split' || layout === 'preview') && (
          <div className="bg-white rounded-2xl border border-neutral-200/90 shadow-sm flex flex-col overflow-hidden min-h-[420px]">
            <div className="px-4 py-2 border-b border-neutral-100 bg-neutral-50/70 flex items-center justify-between text-[11px] text-neutral-500">
              <span>实时渲染预览</span>
              <span>支持表格 · 代码块一键复制</span>
            </div>
            <div className="flex-1 p-4 sm:p-6 overflow-y-auto">
              {content.trim() ? (
                <MarkdownView content={content} />
              ) : (
                <div className="h-full flex flex-col items-center justify-center text-center py-16 text-neutral-400 space-y-2">
                  <FileUp className="w-8 h-8 text-neutral-300" />
                  <p className="text-sm">粘贴 Markdown 或直接拖动 `.md` 文件到页面即可预览</p>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

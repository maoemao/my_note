import { useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Copy } from 'lucide-react'
import { copyToClipboard } from '../utils/clipboard'

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false)

  // Extract raw text and optional language from inner <code> element
  let codeText = ''
  let lang = ''
  if (children && typeof children === 'object' && 'props' in (children as any)) {
    const props = (children as any).props || {}
    const className: string = props.className || ''
    const m = className.match(/language-([\w-]+)/)
    if (m) lang = m[1]
    const raw = props.children
    codeText = Array.isArray(raw) ? raw.join('') : String(raw ?? '')
  } else {
    codeText = String(children ?? '')
  }
  codeText = codeText.replace(/\n$/, '')

  const handleCopy = async () => {
    const ok = await copyToClipboard(codeText)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    }
  }

  return (
    <div className="relative group my-2.5 rounded-xl overflow-hidden bg-[#18181B] border border-neutral-800/80">
      <div className="flex items-center justify-between px-3 py-1.5 bg-white/[0.04] border-b border-white/[0.06]">
        <span className="text-[10px] font-mono uppercase tracking-wider text-neutral-400">
          {lang || 'code'}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className={`inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-md transition ${
            copied
              ? 'text-emerald-300 bg-emerald-500/15'
              : 'text-neutral-300 hover:text-white hover:bg-white/10'
          }`}
        >
          {copied ? (
            <>
              <Check className="w-3 h-3" /> 已复制
            </>
          ) : (
            <>
              <Copy className="w-3 h-3" /> 复制指令
            </>
          )}
        </button>
      </div>
      <pre className="!my-0 !rounded-none !bg-transparent !p-3 overflow-x-auto text-xs leading-relaxed text-neutral-100">
        {children}
      </pre>
    </div>
  )
}

export function MarkdownView({ content }: { content: string }) {
  return (
    <div className="md-body break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  )
}

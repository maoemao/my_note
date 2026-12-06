function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderInline(text: string): string {
  // 1. Protect inline code spans first
  const codeSlots: string[] = []
  let s = text.replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeSlots.length
    codeSlots.push(
      `<code style="font-family: Menlo, Monaco, Consolas, monospace; font-size: 13px; background-color: #f2f2f4; padding: 1px 5px; border-radius: 4px;">${escapeHtml(code)}</code>`
    )
    return `@@CODE_${idx}@@`
  })

  s = escapeHtml(s)

  // 2. Markdown links [label](url)
  const linkSlots: string[] = []
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    const idx = linkSlots.length
    linkSlots.push(`<a href="${url}" style="color: #0066cc; text-decoration: underline;">${label}</a>`)
    return `@@LINK_${idx}@@`
  })

  // 3. Bare URLs
  s = s.replace(/(https?:\/\/[^\s<]+)/g, (url) => {
    const idx = linkSlots.length
    linkSlots.push(`<a href="${url}" style="color: #0066cc; text-decoration: underline;">${url}</a>`)
    return `@@LINK_${idx}@@`
  })

  // 4. Bold & Italic
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>')

  // 5. Restore links & inline code
  s = s.replace(/@@LINK_(\d+)@@/g, (_, i) => linkSlots[Number(i)] || '')
  s = s.replace(/@@CODE_(\d+)@@/g, (_, i) => codeSlots[Number(i)] || '')
  return s
}

/**
 * 将 Markdown 转为适配 Apple 备忘录 / 飞书 / 邮件的语义化内联样式 HTML
 */
export function markdownToAppleNotesHtml(md: string): string {
  const lines = (md || '').replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i++
      continue
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      out.push(
        `<pre style="font-family: Menlo, Monaco, Consolas, monospace; font-size: 13px; line-height: 1.5; background-color: #f4f4f5; color: #18181b; padding: 10px 12px; border-radius: 6px; white-space: pre-wrap; margin: 8px 0;"><code>${escapeHtml(
          codeLines.join('\n')
        )}</code></pre>`
      )
      continue
    }

    // GFM Markdown Table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(lines[i + 1].trim())
    ) {
      const splitRow = (row: string) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((cell) => cell.trim())

      const headers = splitRow(lines[i])
      i += 2
      const bodyRows: string[][] = []
      while (i < lines.length && lines[i].trim().includes('|')) {
        bodyRows.push(splitRow(lines[i]))
        i++
      }

      const thead = `<thead><tr>${headers
        .map(
          (h) =>
            `<th style="border: 1px solid #d4d4d8; padding: 6px 10px; background-color: #f4f4f5; text-align: left; font-weight: 600;">${renderInline(
              h
            )}</th>`
        )
        .join('')}</tr></thead>`
      const tbody = `<tbody>${bodyRows
        .map(
          (r) =>
            `<tr>${r
              .map(
                (c) =>
                  `<td style="border: 1px solid #d4d4d8; padding: 6px 10px; text-align: left;">${renderInline(
                    c
                  )}</td>`
              )
              .join('')}</tr>`
        )
        .join('')}</tbody>`

      out.push(
        `<table style="border-collapse: collapse; width: 100%; margin: 8px 0; font-size: 14px;">${thead}${tbody}</table>`
      )
      continue
    }

    // Headings
    const hm = trimmed.match(/^(#{1,4})\s+(.+)$/)
    if (hm) {
      const level = hm[1].length
      const sizes: Record<number, string> = { 1: '20px', 2: '17px', 3: '15px', 4: '14px' }
      const tag = `h${Math.min(level, 3)}`
      out.push(
        `<${tag} style="font-size: ${sizes[level]}; font-weight: 700; margin: 14px 0 6px 0; color: #111111;">${renderInline(
          hm[2]
        )}</${tag}>`
      )
      i++
      continue
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const qLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      out.push(
        `<blockquote style="border-left: 3px solid #d4d4d8; padding-left: 10px; color: #52525b; margin: 8px 0;">${qLines
          .map((q) => renderInline(q))
          .join('<br/>')}</blockquote>`
      )
      continue
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''))
        i++
      }
      out.push(
        `<ul style="margin: 6px 0; padding-left: 20px;">${items
          .map((it) => `<li style="margin: 3px 0;">${renderInline(it)}</li>`)
          .join('')}</ul>`
      )
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
        i++
      }
      out.push(
        `<ol style="margin: 6px 0; padding-left: 20px;">${items
          .map((it) => `<li style="margin: 3px 0;">${renderInline(it)}</li>`)
          .join('')}</ol>`
      )
      continue
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      out.push('<hr style="border: none; border-top: 1px solid #e4e4e7; margin: 12px 0;" />')
      i++
      continue
    }

    // Regular paragraph
    out.push(`<p style="margin: 6px 0; line-height: 1.6;">${renderInline(trimmed)}</p>`)
    i++
  }

  return `<div style="font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif; font-size: 14px; color: #1d1d1f;">${out.join(
    ''
  )}</div>`
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    ta.style.top = '0'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

/**
 * 双轨复制（text/html + text/plain）：
 * - 粘进 Apple 备忘录 / 飞书 / 微信 / 邮件 -> 自动渲染为漂亮富文本格式
 * - 粘进 VS Code / 终端 / 纯文本编辑器 -> 自动粘贴干净的 Markdown 原文
 */
export async function copyRichMarkdown(markdown: string): Promise<boolean> {
  if (!markdown) return false
  const html = markdownToAppleNotesHtml(markdown)

  // 1. Modern ClipboardItem (localhost / HTTPS)
  try {
    if (
      navigator.clipboard &&
      typeof navigator.clipboard.write === 'function' &&
      typeof ClipboardItem !== 'undefined' &&
      window.isSecureContext
    ) {
      const item = new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([markdown], { type: 'text/plain' }),
      })
      await navigator.clipboard.write([item])
      return true
    }
  } catch {
    // Fallback to rich HTML selection copy below
  }

  // 2. Rich HTML fallback (works over LAN HTTP on macOS & iOS Safari)
  try {
    const container = document.createElement('div')
    container.innerHTML = html
    container.setAttribute('contenteditable', 'true')
    container.style.position = 'fixed'
    container.style.left = '-9999px'
    container.style.top = '0'
    container.style.opacity = '0'
    document.body.appendChild(container)

    const range = document.createRange()
    range.selectNodeContents(container)
    const sel = window.getSelection()
    if (sel) {
      sel.removeAllRanges()
      sel.addRange(range)
    }
    const ok = document.execCommand('copy')
    sel?.removeAllRanges()
    document.body.removeChild(container)
    if (ok) return true
  } catch {
    // Final plain-text fallback
  }

  return copyToClipboard(markdown)
}

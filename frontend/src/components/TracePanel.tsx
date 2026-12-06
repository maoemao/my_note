import { useState } from 'react'
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import type { TraceStep } from '../types'

interface Props {
  trace: TraceStep[]
  processingMs: number
  isRunning: boolean
}

const STAGE_COLOR: Record<string, string> = {
  ingest: 'text-sky-400',
  embed: 'text-violet-400',
  tool: 'text-amber-400',
  tools: 'text-amber-400',
  fusion: 'text-teal-400',
  prompt: 'text-sky-400',
  model: 'text-blue-400',
  refine: 'text-purple-400',
  verify: 'text-indigo-400',
  route: 'text-cyan-400',
  done: 'text-emerald-400',
  error: 'text-red-400',
}

const KIND_BADGE: Record<string, { label: string; cls: string }> = {
  model_embed: { label: '模型·Embed', cls: 'bg-violet-500/15 text-violet-300 border-violet-500/30' },
  model_llm: { label: '模型·LLM', cls: 'bg-blue-500/15 text-blue-300 border-blue-500/30' },
  tool_call: { label: 'ToolCall', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
}

export function TracePanel({ trace, processingMs, isRunning }: Props) {
  const [expanded, setExpanded] = useState<Record<number, boolean>>({})

  if (!trace || trace.length === 0) {
    if (!isRunning) return null
    return (
      <div className="bg-[#161618] text-neutral-200 rounded-xl border border-neutral-800 px-3.5 py-3 text-xs flex items-center gap-2">
        <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-400 shrink-0" />
        <span>正在初始化 Agent 执行管道...</span>
      </div>
    )
  }

  const embedCalls = trace.filter((t) => t.kind === 'model_embed' || t.stage === 'embed').length
  const llmCalls = trace.filter(
    (t) => t.kind === 'model_llm' || t.stage === 'model' || t.stage === 'refine'
  ).length
  const totalModelCalls = embedCalls + llmCalls

  const pipelineToolCalls = trace.filter(
    (t) => t.kind === 'tool_call' || t.stage === 'tool' || t.stage === 'tools'
  ).length
  const llmToolCalls = trace.reduce((acc, t) => {
    const cnt = Number(t.detail?.llm_tool_calls_count ?? 0)
    return acc + (Number.isFinite(cnt) ? cnt : 0)
  }, 0)
  const totalToolCalls = pipelineToolCalls + llmToolCalls

  // 汇总 Token 消耗（兼容 RAG 的 detail.usage 与笔记整理的 detail.prompt_tokens）
  let totalPromptTokens = 0
  let totalCompletionTokens = 0
  for (const t of trace) {
    const usage = t.detail?.usage as Record<string, unknown> | undefined
    if (usage) {
      totalPromptTokens += Number(usage.prompt_tokens ?? 0) || 0
      totalCompletionTokens += Number(usage.completion_tokens ?? 0) || 0
    } else if (t.detail) {
      totalPromptTokens += Number(t.detail.prompt_tokens ?? 0) || 0
      totalCompletionTokens += Number(t.detail.output_tokens ?? 0) || 0
    }
  }
  const hasTokens = totalPromptTokens > 0 || totalCompletionTokens > 0

  const allExpanded = trace.every((t) => expanded[t.step])
  const toggleAll = () => {
    if (allExpanded) {
      setExpanded({})
    } else {
      const next: Record<number, boolean> = {}
      for (const t of trace) next[t.step] = true
      setExpanded(next)
    }
  }

  const toggle = (step: number) => {
    setExpanded((prev) => ({ ...prev, [step]: !prev[step] }))
  }

  return (
    <div className="bg-[#161618] text-neutral-100 rounded-xl border border-neutral-800/90 overflow-hidden shadow-sm">
      <div className="px-3.5 sm:px-4 py-2.5 border-b border-neutral-800 space-y-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold tracking-wide text-neutral-100">执行记录</span>
            <span className="text-[11px] font-mono text-neutral-500">
              共 {trace.length} 步
              {processingMs > 0 ? ` · ${(processingMs / 1000).toFixed(1)}s` : ''}
            </span>
          </div>
          <button
            type="button"
            onClick={toggleAll}
            className="text-[11px] text-neutral-400 hover:text-neutral-100 transition"
          >
            {allExpanded ? '收起全部' : '展开全部'}
          </button>
        </div>

        {/* AI 学习指标汇总条：模型调用次数 / ToolCall 次数 / Token 消耗 */}
        <div className="flex items-center gap-1.5 flex-wrap text-[11px] font-mono">
          <span className="px-2 py-0.5 rounded-md bg-blue-500/15 text-blue-300 border border-blue-500/25">
            模型调用 {totalModelCalls} 次
            {embedCalls > 0 ? ` (Embed ${embedCalls} + LLM ${llmCalls})` : ''}
          </span>
          <span className="px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-300 border border-amber-500/25">
            ToolCall {totalToolCalls} 次
            {pipelineToolCalls > 0 ? ` (检索工具 ${pipelineToolCalls} · LLM 自主 ${llmToolCalls})` : ''}
          </span>
          {hasTokens && (
            <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 border border-emerald-500/25">
              Tokens {totalPromptTokens} → {totalCompletionTokens}
            </span>
          )}
        </div>
      </div>

      <div className="divide-y divide-neutral-800/70">
        {trace.map((item) => {
          const isOpen = Boolean(expanded[item.step])
          const stageClass = STAGE_COLOR[item.stage] || 'text-blue-400'
          const hasDetail = item.detail && Object.keys(item.detail).length > 0
          const inferredKind =
            item.kind ||
            (item.stage === 'embed'
              ? 'model_embed'
              : item.stage === 'model' || item.stage === 'refine'
              ? 'model_llm'
              : item.stage === 'tool' || item.stage === 'tools'
              ? 'tool_call'
              : undefined)
          const badge = inferredKind ? KIND_BADGE[inferredKind] : undefined

          return (
            <div key={`${item.step}-${item.stage}`}>
              <button
                type="button"
                onClick={() => hasDetail && toggle(item.step)}
                className="w-full px-3.5 sm:px-4 py-2.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 sm:gap-3 text-left hover:bg-white/[0.03] transition"
              >
                <div className="flex items-center gap-2 min-w-0">
                  {item.status === 'running' ? (
                    <Loader2 className="w-3.5 h-3.5 text-blue-400 animate-spin shrink-0" />
                  ) : isOpen ? (
                    <ChevronDown className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5 text-neutral-500 shrink-0" />
                  )}

                  <span className={`font-mono text-xs shrink-0 ${stageClass}`}>
                    {item.step} · {item.stage}
                  </span>

                  {badge && (
                    <span
                      className={`text-[10px] font-mono px-1.5 py-0.5 rounded border shrink-0 ${badge.cls}`}
                    >
                      {badge.label}
                    </span>
                  )}

                  <span className="text-xs text-neutral-100 font-medium truncate">
                    {item.title}
                  </span>
                </div>

                <div className="pl-5 sm:pl-0 sm:max-w-[46%] shrink-0">
                  <span
                    className={`text-[11px] font-mono block truncate ${
                      item.status === 'error'
                        ? 'text-red-400'
                        : item.status === 'warn'
                        ? 'text-amber-300'
                        : 'text-neutral-400'
                    }`}
                  >
                    {item.summary}
                  </span>
                </div>
              </button>

              {isOpen && hasDetail && (
                <div className="px-3.5 sm:px-9 pb-3 pt-0.5">
                  <pre className="text-[11px] font-mono leading-relaxed text-neutral-300 bg-[#0d0d0f] border border-neutral-800 rounded-lg p-3 overflow-x-auto max-h-80 whitespace-pre-wrap break-all">
                    {JSON.stringify(item.detail, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

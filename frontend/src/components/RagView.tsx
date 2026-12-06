import { useEffect, useState } from 'react'
import {
  Activity,
  Cloud,
  Cpu,
  Database,
  KeyRound,
  Loader2,
  RefreshCw,
  Send,
  Sparkles,
  X,
} from 'lucide-react'
import { api } from '../api'
import type { RagAskResponse, RagEngineResult, RagStatus } from '../types'
import { MarkdownView } from './MarkdownView'
import { TracePanel } from './TracePanel'

const RAG_CACHE_KEY = 'mynote_rag_cache_v1'

interface RagCacheState {
  query: string
  mode: 'compare' | 'local' | 'cloud'
  result: RagAskResponse | null
}

function loadRagCache(): RagCacheState {
  try {
    const raw = localStorage.getItem(RAG_CACHE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        return {
          query: typeof parsed.query === 'string' ? parsed.query : '',
          mode:
            parsed.mode === 'local' || parsed.mode === 'cloud' || parsed.mode === 'compare'
              ? parsed.mode
              : 'compare',
          result: parsed.result ?? null,
        }
      }
    }
  } catch {
    // ignore corrupted cache
  }
  return { query: '', mode: 'compare', result: null }
}

function EngineResultCard({
  res,
  retrying,
  onRetry,
}: {
  res: RagEngineResult
  retrying: boolean
  onRetry: () => void
}) {
  const [showTrace, setShowTrace] = useState(true)
  const [showHits, setShowHits] = useState(false)
  const isLocal = res.engine === 'local'

  return (
    <div className="bg-white rounded-2xl border border-neutral-200/90 shadow-sm overflow-hidden flex flex-col">
      <div className="px-4 py-3 border-b border-neutral-100 bg-neutral-50/70 flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          {isLocal ? (
            <Cpu className="w-4 h-4 text-emerald-600" />
          ) : (
            <Cloud className="w-4 h-4 text-blue-600" />
          )}
          <span className="text-sm font-semibold text-neutral-900">
            {isLocal ? '本地 RAG (Ollama)' : '云端 RAG (Gemini)'}
          </span>
          <span className="text-[11px] font-mono text-neutral-400">{res.model}</span>
        </div>
        <div className="flex items-center gap-2 text-[11px] font-mono text-neutral-500">
          <span>召回 {res.retrieve_ms}ms</span>
          <span>生成 {(res.generate_ms / 1000).toFixed(1)}s</span>
          <button
            type="button"
            disabled={retrying}
            onClick={onRetry}
            title={`单独重跑${isLocal ? '本地' : '云端'}引擎`}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white border border-neutral-200 hover:bg-neutral-100 text-neutral-700 disabled:opacity-40 transition"
          >
            <RefreshCw className={`w-3 h-3 ${retrying ? 'animate-spin' : ''}`} />
            重跑
          </button>
        </div>
      </div>

      <div className="p-4 space-y-3 flex-1">
        {!res.ok ? (
          <div className="text-xs text-red-700 bg-red-50 border border-red-200/70 rounded-xl p-3 font-mono break-all">
            {res.error || '执行失败'}
          </div>
        ) : (
          <MarkdownView content={res.answer || '（模型返回为空）'} />
        )}

        {/* Hits toggle */}
        <div className="pt-2 border-t border-neutral-100 flex items-center gap-2 flex-wrap">
          <button
            onClick={() => setShowHits((v) => !v)}
            className="text-[11px] font-medium text-neutral-600 bg-neutral-100 hover:bg-neutral-200/70 px-2.5 py-1 rounded-lg transition"
          >
            {showHits ? '收起' : '查看'}召回切片 ({res.hits.length})
          </button>
          <button
            onClick={() => setShowTrace((v) => !v)}
            className={`inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-1 rounded-lg transition ${
              showTrace
                ? 'bg-neutral-900 text-white'
                : 'bg-neutral-100 text-neutral-600 hover:bg-neutral-200/70'
            }`}
          >
            <Activity className="w-3 h-3" /> 执行记录
          </button>
        </div>

        {showHits && (
          <div className="space-y-2">
            {res.hits.length === 0 ? (
              <div className="text-xs text-neutral-400">未召回任何切片</div>
            ) : (
              res.hits.map((h, i) => (
                <div
                  key={`${h.note_id}-${i}`}
                  className="bg-neutral-50 border border-neutral-200/80 rounded-xl p-2.5 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-neutral-800 truncate">
                      #{h.note_id} {h.note_title}
                    </span>
                    <span className="font-mono text-[10px] text-neutral-500 shrink-0">
                      {h.source} · sim:{h.vector_score}
                    </span>
                  </div>
                  <div className="text-[11px] text-neutral-600 line-clamp-3 whitespace-pre-wrap">
                    {h.content}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {showTrace && (
          <TracePanel trace={res.trace} processingMs={res.total_ms} isRunning={false} />
        )}
      </div>
    </div>
  )
}

export function RagView() {
  const initialCache = loadRagCache()
  const [status, setStatus] = useState<RagStatus | null>(null)
  const [indexing, setIndexing] = useState<'local' | 'cloud' | null>(null)
  const [indexMsg, setIndexMsg] = useState('')
  const [query, setQuery] = useState(initialCache.query)
  const [mode, setMode] = useState<'compare' | 'local' | 'cloud'>(initialCache.mode)
  const [askingMode, setAskingMode] = useState<'compare' | 'local' | 'cloud' | null>(null)
  const [result, setResult] = useState<RagAskResponse | null>(initialCache.result)
  const asking = askingMode !== null

  const [keyModalOpen, setKeyModalOpen] = useState(false)
  const [geminiKey, setGeminiKey] = useState('')
  const [cloudModel, setCloudModel] = useState('gemini-3.5-flash-lite')
  const [localEmbed, setLocalEmbed] = useState('bge-m3')

  // 自动缓存当前提问、模式与本地/云端结果，切换 Tab 或刷新页面不丢失
  useEffect(() => {
    try {
      localStorage.setItem(RAG_CACHE_KEY, JSON.stringify({ query, mode, result }))
    } catch {
      // ignore storage quota errors
    }
  }, [query, mode, result])

  const loadStatus = async () => {
    try {
      const s = await api.getRagStatus()
      setStatus(s)
      setCloudModel(s.cloud.chat_model)
      setLocalEmbed(s.local.embed_model)
    } catch (e) {
      console.error(e)
    }
  }

  useEffect(() => {
    loadStatus()
  }, [])

  const handleReindex = async (engine: 'local' | 'cloud') => {
    setIndexing(engine)
    setIndexMsg('')
    try {
      const res = await api.reindexRag(engine, false)
      if (res.errors && res.errors.length > 0) {
        setIndexMsg(
          `${engine === 'local' ? '本地' : '云端'}索引部分失败：${res.errors[0].error}`
        )
      } else {
        setIndexMsg(
          `${engine === 'local' ? '本地' : '云端'}索引完成：新增 ${res.indexed} 篇，跳过 ${
            res.skipped
          } 篇，共 ${res.total_chunks} 个切片（${(res.elapsed_ms / 1000).toFixed(1)}s）`
        )
      }
      await loadStatus()
    } catch (e: any) {
      setIndexMsg(e?.message || '索引构建失败')
    } finally {
      setIndexing(null)
    }
  }

  const runAsk = async (targetMode: 'compare' | 'local' | 'cloud', overrideQuery?: string) => {
    const q = (overrideQuery ?? query).trim()
    if (!q || askingMode !== null) return
    setAskingMode(targetMode)
    try {
      const res = await api.askRag(q, targetMode, 5)
      setResult((prev) => {
        // 同一问题下单独跑本地或云端时，保留另一侧已有结果，切回「并排对比」可直接对比
        if (prev && prev.query === q && targetMode !== 'compare') {
          return {
            query: q,
            mode: targetMode,
            local: targetMode === 'local' ? res.local : prev.local,
            cloud: targetMode === 'cloud' ? res.cloud : prev.cloud,
          }
        }
        return res
      })
    } finally {
      setAskingMode(null)
    }
  }

  const handleAsk = async (e?: React.FormEvent) => {
    e?.preventDefault()
    await runAsk(mode)
  }

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault()
    await api.updateRagConfig({
      ...(geminiKey.trim() ? { gemini_api_key: geminiKey.trim() } : {}),
      cloud_chat_model: cloudModel.trim(),
      local_embed_model: localEmbed.trim(),
    })
    setGeminiKey('')
    setKeyModalOpen(false)
    await loadStatus()
  }

  return (
    <div className="max-w-5xl mx-auto space-y-5">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-lg font-semibold text-neutral-900 flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-neutral-600" /> 双引擎 RAG 问答对比实验室
          </h2>
          <p className="text-xs text-neutral-500 mt-0.5">
            复用 blog_backend 的 Hybrid RAG 架构（Markdown 标题切块 + L2 余弦相似度 + FTS5 融合），同屏对比「本地 Ollama」与「云端 Gemini」
          </p>
        </div>
        <button
          onClick={() => setKeyModalOpen(true)}
          className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-white border border-neutral-200 hover:bg-neutral-50 transition"
        >
          <KeyRound className="w-3.5 h-3.5 text-neutral-500" />
          {status?.cloud.has_api_key ? '已配 Gemini Key' : '配置 Gemini Key'}
        </button>
      </div>

      {/* Index Status Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {/* Local index */}
        <div className="bg-white rounded-2xl border border-neutral-200/90 p-4 flex items-center justify-between gap-3 shadow-2xs">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2 text-xs font-semibold text-neutral-900">
              <Cpu className="w-4 h-4 text-emerald-600" /> 本地向量库 (Ollama)
            </div>
            <div className="text-[11px] font-mono text-neutral-500 truncate">
              {status
                ? `${status.local.indexed_notes}/${status.local.total_notes} 篇 · ${status.local.total_chunks} 切片 · ${status.local.embed_model}`
                : '加载中...'}
            </div>
          </div>
          <button
            disabled={indexing !== null}
            onClick={() => handleReindex('local')}
            className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-neutral-100 hover:bg-neutral-200/80 text-neutral-800 disabled:opacity-40 transition shrink-0"
          >
            {indexing === 'local' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Database className="w-3.5 h-3.5" />
            )}
            构建本地索引
          </button>
        </div>

        {/* Cloud index */}
        <div className="bg-white rounded-2xl border border-neutral-200/90 p-4 flex items-center justify-between gap-3 shadow-2xs">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2 text-xs font-semibold text-neutral-900">
              <Cloud className="w-4 h-4 text-blue-600" /> 云端向量库 (Gemini)
            </div>
            <div className="text-[11px] font-mono text-neutral-500 truncate">
              {status
                ? `${status.cloud.indexed_notes}/${status.cloud.total_notes} 篇 · ${status.cloud.total_chunks} 切片 · ${status.cloud.embed_model}`
                : '加载中...'}
            </div>
          </div>
          <button
            disabled={indexing !== null}
            onClick={() => handleReindex('cloud')}
            className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-800 disabled:opacity-40 transition shrink-0"
          >
            {indexing === 'cloud' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <RefreshCw className="w-3.5 h-3.5" />
            )}
            构建云端索引
          </button>
        </div>
      </div>

      {indexMsg && (
        <div className="text-xs bg-neutral-900 text-neutral-100 rounded-xl px-4 py-2.5 font-mono break-all">
          {indexMsg}
        </div>
      )}

      {/* Ask Form */}
      <form
        onSubmit={handleAsk}
        className="bg-white rounded-2xl border border-neutral-200/90 shadow-sm p-3.5 sm:p-4 space-y-3"
      >
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="inline-flex bg-neutral-100 p-0.5 rounded-lg text-xs">
            {(
              [
                ['compare', '并排对比（本地 vs 云端）'],
                ['local', '仅本地 Ollama'],
                ['cloud', '仅云端 Gemini'],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={`px-2.5 py-1 rounded-md transition ${
                  mode === m
                    ? 'bg-white text-neutral-900 shadow-sm font-medium'
                    : 'text-neutral-500 hover:text-neutral-800'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {['水费账单交了多少？', 'ESP32 固件烧录地址有哪些？', 'git 部署命令怎么跑？'].map(
              (q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => setQuery(q)}
                  className="text-[11px] text-neutral-500 hover:text-neutral-900 bg-neutral-100 hover:bg-neutral-200/70 px-2 py-0.5 rounded-md transition"
                >
                  {q}
                </button>
              )
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入问题，测试本地与云端 RAG 检索和回答效果..."
            className="flex-1 bg-neutral-50 border border-neutral-200 rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:border-neutral-400"
          />
          <button
            type="submit"
            disabled={asking || !query.trim()}
            className="px-4 py-2.5 rounded-xl bg-neutral-900 hover:bg-neutral-800 text-white text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-40 transition shrink-0"
          >
            {asking ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            开始问答
          </button>
        </div>
      </form>

      {/* Results */}
      {result && (
        <div
          className={`grid gap-4 ${
            mode === 'compare' ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'
          }`}
        >
          {(mode === 'compare' || mode === 'local') &&
            (result.local ? (
              <EngineResultCard
                res={result.local}
                retrying={askingMode === 'local' || askingMode === 'compare'}
                onRetry={() => void runAsk('local', result.query)}
              />
            ) : (
              <div className="bg-white rounded-2xl border border-dashed border-neutral-300 p-6 flex flex-col items-center justify-center gap-2.5 text-center">
                <Cpu className="w-5 h-5 text-emerald-600" />
                <div className="text-xs text-neutral-500">当前问题尚未运行本地 Ollama 引擎</div>
                <button
                  type="button"
                  disabled={asking}
                  onClick={() => void runAsk('local', result.query)}
                  className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-neutral-900 hover:bg-neutral-800 text-white disabled:opacity-40 transition"
                >
                  {askingMode === 'local' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Send className="w-3.5 h-3.5" />
                  )}
                  单独运行本地
                </button>
              </div>
            ))}

          {(mode === 'compare' || mode === 'cloud') &&
            (result.cloud ? (
              <EngineResultCard
                res={result.cloud}
                retrying={askingMode === 'cloud' || askingMode === 'compare'}
                onRetry={() => void runAsk('cloud', result.query)}
              />
            ) : (
              <div className="bg-white rounded-2xl border border-dashed border-neutral-300 p-6 flex flex-col items-center justify-center gap-2.5 text-center">
                <Cloud className="w-5 h-5 text-blue-600" />
                <div className="text-xs text-neutral-500">当前问题尚未运行云端 Gemini 引擎</div>
                <button
                  type="button"
                  disabled={asking}
                  onClick={() => void runAsk('cloud', result.query)}
                  className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-40 transition"
                >
                  {askingMode === 'cloud' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Send className="w-3.5 h-3.5" />
                  )}
                  单独运行云端
                </button>
              </div>
            ))}
        </div>
      )}

      {/* Config Modal */}
      {keyModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/30 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setKeyModalOpen(false)}
        >
          <form
            onSubmit={handleSaveConfig}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md bg-white rounded-2xl shadow-2xl border border-neutral-200 p-5 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-neutral-900">RAG 引擎配置</h3>
              <button
                type="button"
                onClick={() => setKeyModalOpen(false)}
                className="p-1 text-neutral-400 hover:text-neutral-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-neutral-700">
                Gemini API Key（已持久化保存于本机 backend/data/rag_config.json，刷新/重启不丢失）
              </label>
              <input
                type="password"
                value={geminiKey}
                onChange={(e) => setGeminiKey(e.target.value)}
                placeholder={status?.cloud.has_api_key ? '已配置（留空保持不变）' : 'AIza...'}
                className="w-full border border-neutral-200 rounded-xl px-3 py-2 text-xs font-mono focus:outline-none focus:border-neutral-400"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-neutral-700">云端 Gemini 回答模型</label>
              <input
                value={cloudModel}
                onChange={(e) => setCloudModel(e.target.value)}
                className="w-full border border-neutral-200 rounded-xl px-3 py-2 text-xs font-mono focus:outline-none focus:border-neutral-400"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-neutral-700">
                本地 Ollama Embedding 模型（需先 `ollama pull bge-m3`）
              </label>
              <input
                value={localEmbed}
                onChange={(e) => setLocalEmbed(e.target.value)}
                className="w-full border border-neutral-200 rounded-xl px-3 py-2 text-xs font-mono focus:outline-none focus:border-neutral-400"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setKeyModalOpen(false)}
                className="px-3 py-1.5 text-xs text-neutral-600 bg-neutral-100 rounded-lg"
              >
                取消
              </button>
              <button
                type="submit"
                className="px-4 py-1.5 text-xs font-medium text-white bg-neutral-900 rounded-lg"
              >
                保存配置
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}

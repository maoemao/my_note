import { useCallback, useEffect, useState } from 'react'
import {
  Cpu,
  Eye,
  History,
  Inbox,
  Menu,
  RefreshCw,
  Search,
  Sparkles,
  Tag,
  X,
} from 'lucide-react'
import { api } from './api'
import { InboxView } from './components/InboxView'
import { MarkdownPreviewView } from './components/MarkdownPreviewView'
import { NotesView } from './components/ModulesView'
import { RagView } from './components/RagView'
import { SearchModal } from './components/SearchModal'
import type { ActiveTab, InboxItem, Note, OllamaStatus, Stats } from './types'

export default function App() {
  const [tab, setTab] = useState<ActiveTab>('inbox')
  const [selectedCategory, setSelectedCategory] = useState('')
  const [selectedTag, setSelectedTag] = useState('')
  const [sessionInboxIds, setSessionInboxIds] = useState<number[]>([])
  const [highlightId, setHighlightId] = useState<number | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)

  const [stats, setStats] = useState<Stats | null>(null)
  const [ollama, setOllama] = useState<OllamaStatus | null>(null)
  const [inbox, setInbox] = useState<InboxItem[]>([])
  const [notes, setNotes] = useState<Note[]>([])

  const refreshAll = useCallback(async () => {
    try {
      const [s, o, i, n] = await Promise.all([
        api.getStats(),
        api.getOllamaStatus(),
        api.listInbox(),
        api.listNotes(),
      ])
      setStats(s)
      setOllama(o)
      setInbox(i)
      setNotes(n)
    } catch (e) {
      console.error('Refresh failed:', e)
    }
  }, [])

  useEffect(() => {
    refreshAll()
  }, [refreshAll])

  useEffect(() => {
    const hasActive = inbox.some((i) => i.status === 'pending' || i.status === 'processing')
    if (!hasActive) return
    const timer = setInterval(refreshAll, 1200)
    return () => clearInterval(timer)
  }, [inbox, refreshAll])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchOpen((v) => !v)
      }
      if (e.key === 'Escape') {
        setSearchOpen(false)
        setMobileMenuOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const handleSwitchTab = (nextTab: ActiveTab) => {
    if (tab === 'inbox' && nextTab !== 'inbox') {
      setSessionInboxIds([])
    }
    setTab(nextTab)
    setMobileMenuOpen(false)
  }

  const handleSelectTagFromInbox = (tag: string) => {
    setSelectedCategory('')
    setSelectedTag(tag)
    handleSwitchTab('notes')
  }

  const handleReprocessInInbox = async (inboxId: number) => {
    await api.reprocessInbox(inboxId)
    setTab('inbox')
    setSessionInboxIds((ids) => [inboxId, ...ids.filter((x) => x !== inboxId)])
    setMobileMenuOpen(false)
    refreshAll()
  }

  const currentSessionItems = inbox.filter((item) => sessionInboxIds.includes(item.id))

  const navItems: {
    id: ActiveTab
    label: string
    shortLabel: string
    icon: typeof Inbox
    count?: number
  }[] = [
    {
      id: 'inbox',
      label: '收件箱',
      shortLabel: '收件箱',
      icon: Inbox,
      count: currentSessionItems.length,
    },
    {
      id: 'notes',
      label: '分类笔记库',
      shortLabel: '笔记库',
      icon: Tag,
      count: stats?.notes ?? notes.length,
    },
    {
      id: 'rag',
      label: 'RAG 问答对比',
      shortLabel: 'RAG问答',
      icon: Sparkles,
    },
    {
      id: 'preview',
      label: 'MD 预览',
      shortLabel: 'MD预览',
      icon: Eye,
    },
    {
      id: 'history',
      label: '历史记录',
      shortLabel: '历史',
      icon: History,
      count: stats?.inbox ?? inbox.length,
    },
  ]

  const OllamaStatusCard = (
    <div className="bg-white rounded-xl border border-neutral-200/80 p-3 space-y-2.5 text-xs">
      <div className="flex items-center justify-between">
        <span className="inline-flex items-center gap-1.5 font-medium text-neutral-700">
          <Cpu className="w-3.5 h-3.5 text-neutral-500" />
          本地模型 (Ollama)
        </span>
        <button
          onClick={refreshAll}
          title="刷新状态"
          className="p-1 text-neutral-400 hover:text-neutral-700 rounded"
        >
          <RefreshCw className="w-3 h-3" />
        </button>
      </div>

      <div className="flex items-center gap-2">
        <span
          className={`w-2 h-2 rounded-full shrink-0 ${
            ollama?.connected && ollama?.model_available
              ? 'bg-emerald-500'
              : ollama?.connected
              ? 'bg-amber-400'
              : 'bg-red-400'
          }`}
        />
        <span className="text-neutral-600 truncate">
          {!ollama
            ? '检测中...'
            : !ollama.connected
            ? '未连接到 Ollama'
            : ollama.model_available
            ? `就绪 · ${ollama.current_model}`
            : `未找到 ${ollama.current_model}`}
        </span>
      </div>

      {ollama?.connected && ollama.models.length > 0 && (
        <select
          value={ollama.current_model}
          onChange={async (e) => {
            const updated = await api.updateOllamaConfig({ model: e.target.value })
            setOllama(updated)
          }}
          className="w-full bg-neutral-50 border border-neutral-200 rounded-lg px-2 py-1 text-[11px] font-mono text-neutral-700 focus:outline-none"
        >
          {!ollama.models.includes(ollama.current_model) && (
            <option value={ollama.current_model}>{ollama.current_model} (未拉取)</option>
          )}
          {ollama.models.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      )}

      <div className="text-[10px] font-mono text-neutral-400 flex items-center justify-between pt-1 border-t border-neutral-100">
        <span>ctx:{ollama?.config.num_ctx ?? 2048}</span>
        <span>keep:{ollama?.config.keep_alive ?? '15s'}</span>
        <span>think:{ollama?.config.think ? 'on' : 'off'}</span>
      </div>
    </div>
  )

  return (
    <div className="min-h-screen flex flex-col md:flex-row bg-[#F7F7F5] text-neutral-900">
      {/* Mobile Top Bar */}
      <header className="md:hidden sticky top-0 z-30 bg-[#EFEFED]/95 backdrop-blur border-b border-neutral-200/80 px-3.5 py-2.5 flex items-center justify-between gap-2">
        <button
          onClick={() => setMobileMenuOpen(true)}
          className="p-1.5 rounded-lg text-neutral-600 hover:bg-neutral-200/60"
          aria-label="打开菜单"
        >
          <Menu className="w-5 h-5" />
        </button>
        <div className="text-sm font-semibold tracking-tight text-neutral-900 truncate">
          {navItems.find((n) => n.id === tab)?.label || 'MyNote'}
        </div>
        <button
          onClick={() => setSearchOpen(true)}
          className="p-1.5 rounded-lg text-neutral-600 hover:bg-neutral-200/60"
          aria-label="全局搜索"
        >
          <Search className="w-5 h-5" />
        </button>
      </header>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div
          className="md:hidden fixed inset-0 z-50 bg-black/30 backdrop-blur-[1px] flex"
          onClick={() => setMobileMenuOpen(false)}
        >
          <div
            className="w-72 max-w-[82vw] bg-[#EFEFED] h-full p-4 flex flex-col justify-between shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-4">
              <div className="flex items-center justify-between px-1">
                <div>
                  <div className="text-sm font-semibold text-neutral-900">MyNote AI 笔记</div>
                  <div className="text-[11px] text-neutral-400">两级分类 & 双引擎 RAG 实验室</div>
                </div>
                <button
                  onClick={() => setMobileMenuOpen(false)}
                  className="p-1 rounded-lg text-neutral-500 hover:bg-neutral-200/60"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <nav className="space-y-1">
                {navItems.map((item) => {
                  const Icon = item.icon
                  const active = tab === item.id
                  return (
                    <button
                      key={item.id}
                      onClick={() => handleSwitchTab(item.id)}
                      className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-sm transition ${
                        active
                          ? 'bg-white text-neutral-900 font-medium shadow-sm'
                          : 'text-neutral-600 hover:bg-neutral-200/50'
                      }`}
                    >
                      <span className="inline-flex items-center gap-2.5">
                        <Icon className="w-4 h-4 text-neutral-500" />
                        {item.label}
                      </span>
                      {item.count !== undefined && (
                        <span className="text-xs font-mono text-neutral-400">{item.count}</span>
                      )}
                    </button>
                  )
                })}
              </nav>
            </div>
            {OllamaStatusCard}
          </div>
        </div>
      )}

      {/* Desktop Sidebar */}
      <aside className="hidden md:flex w-64 shrink-0 bg-[#EFEFED]/80 border-r border-neutral-200/80 flex-col justify-between p-3.5 sticky top-0 h-screen">
        <div className="space-y-4">
          <div className="px-2 pt-1">
            <div className="text-sm font-semibold tracking-tight text-neutral-900">
              MyNote AI 笔记
            </div>
            <div className="text-[11px] text-neutral-400">两级分类 & 双引擎 RAG 实验室</div>
          </div>

          <button
            onClick={() => setSearchOpen(true)}
            className="w-full flex items-center justify-between px-3 py-2 bg-white border border-neutral-200/90 rounded-xl text-xs text-neutral-400 hover:border-neutral-300 hover:text-neutral-600 transition shadow-2xs"
          >
            <span className="inline-flex items-center gap-2">
              <Search className="w-3.5 h-3.5" /> 全局 FTS5 搜索
            </span>
            <kbd className="font-mono text-[10px] bg-neutral-100 text-neutral-500 px-1.5 py-0.5 rounded">
              ⌘K
            </kbd>
          </button>

          <nav className="space-y-1">
            {navItems.map((item) => {
              const Icon = item.icon
              const active = tab === item.id
              return (
                <button
                  key={item.id}
                  onClick={() => handleSwitchTab(item.id)}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-sm transition ${
                    active
                      ? 'bg-white text-neutral-900 font-medium shadow-sm border border-neutral-200/70'
                      : 'text-neutral-600 hover:bg-neutral-200/50 hover:text-neutral-900'
                  }`}
                >
                  <span className="inline-flex items-center gap-2.5">
                    <Icon className="w-4 h-4 text-neutral-500" />
                    {item.label}
                  </span>
                  {item.count !== undefined && (
                    <span className="text-xs font-mono text-neutral-400">{item.count}</span>
                  )}
                </button>
              )
            })}
          </nav>
        </div>

        {OllamaStatusCard}
      </aside>

      {/* Main Content */}
      <main className="flex-1 min-w-0 p-3.5 sm:p-6 md:p-8 pb-24 md:pb-8 overflow-y-auto">
        {tab === 'inbox' && (
          <InboxView
            mode="current"
            items={currentSessionItems}
            totalHistoryCount={stats?.inbox ?? inbox.length}
            ollama={ollama}
            highlightId={highlightId}
            onCreated={(created) =>
              setSessionInboxIds((ids) => (ids.includes(created.id) ? ids : [created.id, ...ids]))
            }
            onReprocess={handleReprocessInInbox}
            onRefresh={refreshAll}
            onNavigateTab={handleSwitchTab}
            onSelectTag={handleSelectTagFromInbox}
          />
        )}
        {tab === 'notes' && (
          <NotesView
            items={notes}
            selectedCategory={selectedCategory}
            onSelectCategory={setSelectedCategory}
            selectedTag={selectedTag}
            onSelectTag={setSelectedTag}
            onReprocess={handleReprocessInInbox}
            onRefresh={refreshAll}
          />
        )}
        {tab === 'rag' && <RagView />}
        {tab === 'preview' && (
          <MarkdownPreviewView
            onSendToInbox={(created) => {
              setSessionInboxIds((ids) => [created.id, ...ids.filter((x) => x !== created.id)])
              setTab('inbox')
              refreshAll()
            }}
          />
        )}
        {tab === 'history' && (
          <InboxView
            mode="history"
            items={inbox}
            ollama={ollama}
            highlightId={highlightId}
            onReprocess={handleReprocessInInbox}
            onRefresh={refreshAll}
            onNavigateTab={handleSwitchTab}
            onSelectTag={handleSelectTagFromInbox}
          />
        )}
      </main>

      {/* Mobile Bottom Navigation */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-white/95 backdrop-blur border-t border-neutral-200 px-1 py-1.5 flex items-center justify-around">
        {navItems.map((item) => {
          const Icon = item.icon
          const active = tab === item.id
          return (
            <button
              key={item.id}
              onClick={() => handleSwitchTab(item.id)}
              className={`flex flex-col items-center justify-center px-2 py-1 rounded-lg min-w-[64px] transition ${
                active ? 'text-neutral-900 font-medium' : 'text-neutral-400'
              }`}
            >
              <Icon className="w-5 h-5" />
              <span className="text-[10px] mt-0.5">{item.shortLabel}</span>
            </button>
          )
        })}
      </nav>

      <SearchModal
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onNavigate={(targetTab, sourceId) => {
          handleSwitchTab(targetTab)
          if (targetTab === 'history' && sourceId) {
            setHighlightId(sourceId)
            setTimeout(() => setHighlightId(null), 3500)
          }
        }}
      />
    </div>
  )
}

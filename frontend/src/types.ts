export const CATEGORIES = [
  '技术开发',
  'AI 学习',
  '硬件折腾',
  '生活日常',
  '资源工具',
  '其他',
] as const

export interface TraceStep {
  step: number
  stage: string
  kind?: 'model_embed' | 'model_llm' | 'tool_call' | 'pipeline'
  title: string
  status: 'running' | 'done' | 'warn' | 'error'
  duration_ms: number
  summary: string
  detail?: Record<string, unknown>
}

export interface Note {
  id: number
  source_id: number
  category: string
  title: string
  content_md: string
  tags: string[]
  created_at: string
  raw_text?: string
  model_used?: string
  processing_ms?: number
  trace?: TraceStep[]
}

export interface InboxItem {
  id: number
  raw_html: string
  raw_text: string
  base_markdown: string
  markdown_content: string
  status: 'pending' | 'processing' | 'done' | 'needs_review' | 'error'
  ai_error: string
  processing_ms: number
  model_used: string
  trace?: TraceStep[]
  created_at: string
  updated_at: string
  notes: Note[]
}

export interface Stats {
  inbox: number
  inbox_pending: number
  notes: number
  tags_count: number
}

export interface OllamaStatus {
  connected: boolean
  base_url: string
  models: string[]
  current_model: string
  model_available: boolean
  config: {
    model: string
    keep_alive: string
    num_ctx: number
    think: boolean
    auto_process: boolean
  }
  error?: string
}

export interface RagEngineStats {
  engine: 'local' | 'cloud'
  embed_model: string
  chat_model: string
  total_notes: number
  indexed_notes: number
  total_chunks: number
  ready: boolean
  has_api_key?: boolean
}

export interface RagStatus {
  local: RagEngineStats
  cloud: RagEngineStats
}

export interface RagHit {
  note_id: number
  note_title: string
  category: string
  heading: string
  content: string
  vector_score: number
  rrf_score: number
  source: 'vector' | 'fts5' | 'hybrid'
}

export interface RagEngineResult {
  engine: 'local' | 'cloud'
  ok: boolean
  model: string
  answer: string
  error?: string
  hits: RagHit[]
  retrieve_ms: number
  generate_ms: number
  total_ms: number
  trace: TraceStep[]
}

export interface RagAskResponse {
  query: string
  mode: 'compare' | 'local' | 'cloud'
  local?: RagEngineResult
  cloud?: RagEngineResult
}

export interface SearchResults {
  notes: Note[]
  inbox: InboxItem[]
}

export type ActiveTab = 'inbox' | 'notes' | 'rag' | 'preview' | 'history'

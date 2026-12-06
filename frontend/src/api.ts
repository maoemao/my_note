import type {
  InboxItem,
  Note,
  OllamaStatus,
  RagAskResponse,
  RagStatus,
  SearchResults,
  Stats,
} from './types'

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(text || `HTTP ${res.status}`)
  }
  return res.json()
}

export const api = {
  getStats: () => req<Stats>('/api/stats'),
  getOllamaStatus: () => req<OllamaStatus>('/api/ollama/status'),
  updateOllamaConfig: (patch: Partial<OllamaStatus['config']>) =>
    req<OllamaStatus>('/api/ollama/config', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  listInbox: () => req<InboxItem[]>('/api/inbox'),
  createInbox: (payload: {
    raw_text: string
    raw_html: string
    base_markdown: string
    auto_process?: boolean
  }) =>
    req<InboxItem>('/api/inbox', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  reprocessInbox: (id: number) =>
    req<{ queued: boolean; id: number }>(`/api/inbox/${id}/process`, { method: 'POST' }),
  processAllPending: () =>
    req<{ queued_count: number; ids: number[] }>('/api/inbox/process-all', { method: 'POST' }),
  deleteInbox: (id: number) => req<{ deleted: boolean }>(`/api/inbox/${id}`, { method: 'DELETE' }),

  listNotes: (category = '', tag = '', q = '') => {
    const params = new URLSearchParams()
    if (category) params.set('category', category)
    if (tag) params.set('tag', tag)
    if (q) params.set('q', q)
    const qs = params.toString()
    return req<Note[]>(`/api/notes${qs ? `?${qs}` : ''}`)
  },
  updateNote: (
    id: number,
    patch: { category?: string; title?: string; tags?: string[]; content_md?: string }
  ) =>
    req<Note>(`/api/notes/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteNote: (id: number) => req<{ deleted: boolean }>(`/api/notes/${id}`, { method: 'DELETE' }),

  getRagStatus: () => req<RagStatus>('/api/rag/status'),
  updateRagConfig: (patch: {
    gemini_api_key?: string
    cloud_chat_model?: string
    local_embed_model?: string
    cloud_embed_model?: string
  }) =>
    req<RagStatus>('/api/rag/config', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  reindexRag: (engine: 'local' | 'cloud', force = false) =>
    req<{
      engine: string
      indexed: number
      skipped: number
      total_chunks: number
      elapsed_ms: number
      errors: { note_id: number; title: string; error: string }[]
    }>('/api/rag/reindex', {
      method: 'POST',
      body: JSON.stringify({ engine, force }),
    }),
  askRag: (query: string, mode: 'compare' | 'local' | 'cloud' = 'compare', top_k = 5) =>
    req<RagAskResponse>('/api/rag/ask', {
      method: 'POST',
      body: JSON.stringify({ query, mode, top_k }),
    }),

  search: (q: string) => req<SearchResults>(`/api/search?q=${encodeURIComponent(q)}`),
}

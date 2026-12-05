export type Word = { w: string; s: number; e: number }
export type Segment = { id: number; idx: number; start: number; end: number; text: string; words: Word[] | null }
export type Job = { id: number; status: 'queued' | 'running' | 'done' | 'error'; progress: number; message: string | null; error: string | null }
export type Video = {
  id: number
  youtube_id: string
  title: string | null
  duration: number | null
  status: 'queued' | 'processing' | 'ready' | 'error'
  source: 'captions' | 'auto_captions' | 'whisper' | null
  created_at: string
  segment_count: number
  job: Job | null
}
export type VideoDetail = Video & { segments: Segment[] }

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  })
  if (!res.ok) {
    let msg = res.statusText
    try { msg = (await res.json()).detail ?? msg } catch { /* not json */ }
    throw new Error(msg)
  }
  return res.json()
}

export const api = {
  list: () => req<Video[]>('/api/videos'),
  get: (id: number | string) => req<VideoDetail>(`/api/videos/${id}`),
  create: (url: string) => req<Video>('/api/videos', { method: 'POST', body: JSON.stringify({ url }) }),
  retry: (id: number) => req<Video>(`/api/videos/${id}/retry`, { method: 'POST' }),
  remove: (id: number) => req<{ ok: boolean }>(`/api/videos/${id}`, { method: 'DELETE' }),
}

export const isPending = (v: Video) => v.status === 'queued' || v.status === 'processing'

export function fmtTime(sec: number | null | undefined) {
  if (sec == null) return ''
  const s = Math.round(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`
}

export const SOURCE_LABEL: Record<string, string> = {
  captions: 'Captions',
  auto_captions: 'Auto-captions',
  whisper: 'Whisper',
}

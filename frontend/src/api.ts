export type Word = { w: string; s: number; e: number }
export type Mode = 'shadow' | 'simultaneous' | 'dictation' | 'cloze'
export type Segment = {
  id: number
  idx: number
  start: number
  end: number
  text: string
  words: Word[] | null
  scores: Partial<Record<Mode, number>>
}
export type WordStatus = 'ok' | 'close' | 'missed'
export type AttemptResult = {
  id: number
  segment_id: number
  mode: Mode
  transcript: string | null
  words: { w: string; status: WordStatus }[]
  extra: string[]
  score: number
}
export type Stats = {
  total_seconds: number
  daily: { day: string; seconds: number }[]
  modes: { mode: Mode; attempts: number; avg_score: number }[]
  videos: {
    id: number
    youtube_id: string
    title: string | null
    seconds: number
    attempts: number
    avg_score: number | null
    lines_practised: number
    lines_total: number
  }[]
}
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
  stats: () => req<Stats>('/api/stats?days=60'),

  /** Score a recording or typed text. */
  async attempt(
    segmentId: number,
    mode: Mode,
    payload: { audio: Blob } | { text: string; target?: string },
  ): Promise<AttemptResult> {
    const form = new FormData()
    form.append('segment_id', String(segmentId))
    form.append('mode', mode)
    if ('audio' in payload) {
      const ext = payload.audio.type.includes('mp4') ? 'm4a' : 'webm'
      form.append('audio', payload.audio, `take.${ext}`)
    } else {
      form.append('text', payload.text)
      if (payload.target) form.append('target', payload.target)
    }
    const res = await fetch('/api/attempts', { method: 'POST', body: form })
    if (!res.ok) {
      let msg = res.statusText
      try { msg = (await res.json()).detail ?? msg } catch { /* not json */ }
      throw new Error(`Scoring failed: ${msg}`)
    }
    return res.json()
  },

  /** Report practice time; uses sendBeacon so it survives closing the tab. */
  practice(videoId: number, seconds: number) {
    const d = new Date()
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const body = JSON.stringify({ video_id: videoId, seconds, day })
    const blob = new Blob([body], { type: 'application/json' })
    if (!navigator.sendBeacon?.('/api/practice', blob)) {
      fetch('/api/practice', { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, keepalive: true })
    }
  },
}

export function fmtDuration(sec: number) {
  const m = Math.round(sec / 60)
  if (m < 60) return `${m} min`
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`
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

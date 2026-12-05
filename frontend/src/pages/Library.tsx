import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { api, fmtTime, isPending, SOURCE_LABEL, type Video } from '../api'
import ProgressBar from '../components/ProgressBar'

export default function Library() {
  const [videos, setVideos] = useState<Video[] | null>(null)
  const [url, setUrl] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(() => api.list().then(setVideos).catch((e) => setError(e.message)), [])

  useEffect(() => { refresh() }, [refresh])

  // Poll while anything is processing.
  const pending = videos?.some(isPending)
  useEffect(() => {
    if (!pending) return
    const t = setInterval(refresh, 1500)
    return () => clearInterval(t)
  }, [pending, refresh])

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!url.trim()) return
    setBusy(true)
    setError(null)
    try {
      await api.create(url)
      setUrl('')
      await refresh()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function remove(v: Video) {
    if (!confirm(`Delete "${v.title ?? v.youtube_id}"?`)) return
    await api.remove(v.id)
    refresh()
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <div className="mb-6 flex items-baseline gap-4">
        <h1 className="text-2xl font-semibold">Shadowing</h1>
        <Link to="/stats" className="ml-auto text-sm text-sky-400 hover:underline">Stats →</Link>
      </div>

      <form onSubmit={submit} className="mb-8 flex gap-2">
        <input
          autoFocus
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="Paste a YouTube link…"
          className="flex-1 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-3 outline-none focus:border-sky-500"
        />
        <button
          disabled={busy}
          className="rounded-lg bg-sky-600 px-5 font-medium hover:bg-sky-500 disabled:opacity-50"
        >
          Add
        </button>
      </form>
      {error && <p className="mb-4 text-red-400">{error}</p>}

      {videos === null ? (
        <p className="text-zinc-500">Loading…</p>
      ) : videos.length === 0 ? (
        <p className="text-zinc-500">No videos yet. Paste a link above to get started.</p>
      ) : (
        <ul className="grid gap-3">
          {videos.map((v) => (
            <li key={v.id} className="flex gap-4 rounded-xl bg-zinc-900 p-3">
              <Link to={`/v/${v.id}`} className="shrink-0">
                <img
                  src={`https://i.ytimg.com/vi/${v.youtube_id}/mqdefault.jpg`}
                  alt=""
                  className="h-[90px] w-40 rounded-lg object-cover"
                />
              </Link>
              <div className="flex min-w-0 flex-1 flex-col justify-between py-1">
                <div>
                  <Link to={`/v/${v.id}`} className="line-clamp-2 font-medium hover:text-sky-400">
                    {v.title ?? v.youtube_id}
                  </Link>
                  <p className="mt-1 text-sm text-zinc-500">
                    {[fmtTime(v.duration), v.status === 'ready' && `${v.segment_count} sentences`, v.source && SOURCE_LABEL[v.source]]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
                {isPending(v) && (
                  <div className="mt-2">
                    <ProgressBar value={v.job?.progress ?? 0} />
                    <p className="mt-1 text-xs text-zinc-400">{v.job?.message ?? 'Waiting in queue…'}</p>
                  </div>
                )}
                {v.status === 'error' && (
                  <p className="mt-2 line-clamp-2 text-sm text-red-400">
                    {v.job?.error ?? 'Failed'}{' '}
                    <button onClick={() => api.retry(v.id).then(refresh)} className="ml-2 underline">
                      Retry
                    </button>
                  </p>
                )}
              </div>
              <button
                onClick={() => remove(v)}
                title="Delete"
                className="self-start px-2 text-zinc-600 hover:text-red-400"
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { api, fmtTime, isPending, SOURCE_LABEL, type Segment, type VideoDetail } from '../api'
import ProgressBar from '../components/ProgressBar'
import { playBlob, recorder } from '../lib/recorder'
import { AbortedError, isAborted, loadYouTubeApi } from '../lib/youtube'

export default function Player() {
  const { id } = useParams()
  const [video, setVideo] = useState<VideoDetail | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout>
    const load = () =>
      api
        .get(id!)
        .then((v) => {
          if (!alive) return
          setVideo(v)
          if (isPending(v)) timer = setTimeout(load, 1500)
        })
        .catch((e) => alive && setError(e.message))
    load()
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [id])

  if (error) return <Centered><p className="text-red-400">{error}</p></Centered>
  if (!video) return <Centered><p className="text-zinc-500">Loading…</p></Centered>
  if (video.status !== 'ready') {
    return (
      <Centered>
        <h2 className="mb-4 text-lg">{video.title ?? video.youtube_id}</h2>
        {video.status === 'error' ? (
          <p className="text-red-400">{video.job?.error ?? 'Processing failed'}</p>
        ) : (
          <div className="w-80">
            <ProgressBar value={video.job?.progress ?? 0} />
            <p className="mt-2 text-sm text-zinc-400">{video.job?.message ?? 'Waiting in queue…'}</p>
          </div>
        )}
      </Centered>
    )
  }
  return <Practice video={video} />
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center p-8 text-center">
      {children}
      <Link to="/" className="mt-8 text-sm text-sky-400 hover:underline">← Library</Link>
    </div>
  )
}

// ---------------------------------------------------------------------------

type Phase = 'idle' | 'listen' | 'record' | 'mine' | 'original'

const SPEEDS = [0.5, 0.75, 1, 1.25]
const TAIL = 0.15 // seconds of padding after a line's last word
const RECORD_FACTOR = 1.5

/** Index of the last segment that starts at or before t. */
function findIdx(segs: Segment[], t: number) {
  let lo = 0
  let hi = segs.length - 1
  if (t < segs[0].start) return 0
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (segs[mid].start <= t + 0.05) lo = mid
    else hi = mid - 1
  }
  return lo
}

/** When a line should be considered finished (handles adjacent/overlapping lines). */
function lineEnd(segs: Segment[], i: number) {
  const s = segs[i]
  const next = segs[i + 1]?.start ?? Infinity
  return Math.max(s.end, Math.min(s.end + TAIL, next))
}

function usePref<T>(key: string, initial: T) {
  const [v, setV] = useState<T>(() => {
    const raw = localStorage.getItem(`pref.${key}`)
    return raw == null ? initial : (JSON.parse(raw) as T)
  })
  useEffect(() => localStorage.setItem(`pref.${key}`, JSON.stringify(v)), [key, v])
  return [v, setV] as const
}

function Practice({ video }: { video: VideoDetail }) {
  const segs = video.segments
  const posKey = `pos.${video.id}`

  const [active, setActive] = useState(() => Math.min(Number(localStorage.getItem(posKey) ?? 0), segs.length - 1))
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [phase, setPhase] = useState<Phase>('idle')
  const [recording, setRecording] = useState({ dur: 0, key: 0 })
  const [takes, setTakes] = useState<Record<number, Blob>>({})
  const [notice, setNotice] = useState<string | null>(null)

  const [rate, setRate] = usePref('rate', 1)
  const [loop, setLoop] = usePref('loop', false)
  const [autoPause, setAutoPause] = usePref('autoPause', false)
  const [autoNext, setAutoNext] = usePref('autoNext', false)

  const hostRef = useRef<HTMLDivElement>(null)
  const playerRef = useRef<YT.Player | null>(null)
  const readyRef = useRef(false)
  const activeRef = useRef(active)
  const playingIdxRef = useRef(active)
  const rangeRef = useRef<{ idx: number; start: number; end: number; armed: boolean; resolve: () => void } | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  // After a line finishes (replay/shadow) the playhead sits just past its end;
  // keep that line selected until playback resumes or the user seeks.
  const holdRef = useRef<number | null>(null)
  const optsRef = useRef({ loop, autoPause, autoNext, rate })
  optsRef.current = { loop, autoPause, autoNext, rate }

  const rowRefs = useRef<(HTMLLIElement | null)[]>([])
  const userScrollAt = useRef(0)
  const registerRow = useCallback((i: number, el: HTMLLIElement | null) => { rowRefs.current[i] = el }, [])

  const setActiveIdx = useCallback((i: number) => {
    if (activeRef.current === i) return
    activeRef.current = i
    setActive(i)
    localStorage.setItem(posKey, String(i))
  }, [posKey])

  // --- YouTube player -------------------------------------------------------
  useEffect(() => {
    let destroyed = false
    loadYouTubeApi().then(() => {
      if (destroyed || !hostRef.current) return
      playerRef.current = new YT.Player(hostRef.current, {
        videoId: video.youtube_id,
        width: '100%',
        height: '100%',
        playerVars: {
          playsinline: 1,
          rel: 0,
          iv_load_policy: 3,
          cc_load_policy: 0,
          start: Math.floor(segs[activeRef.current]?.start ?? 0),
        },
        events: {
          onReady: (e) => {
            readyRef.current = true
            e.target.setPlaybackRate(optsRef.current.rate)
            // Hide YouTube's own captions: the transcript is below, and seeing
            // the text on the video defeats listening practice.
            ;(e.target as unknown as { unloadModule?: (m: string) => void }).unloadModule?.('captions')
          },
          onStateChange: (e) => setPlaying(e.data === YT.PlayerState.PLAYING),
        },
      })
    })
    return () => {
      destroyed = true
      readyRef.current = false
      playerRef.current?.destroy()
      playerRef.current = null
    }
  }, [video.youtube_id]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (readyRef.current) playerRef.current?.setPlaybackRate(rate)
  }, [rate])

  // --- playback clock: highlight, loop, auto-pause, range stops --------------
  useEffect(() => {
    const tick = setInterval(() => {
      const p = playerRef.current
      if (!readyRef.current || !p) return
      const t = p.getCurrentTime()
      setTime(t)
      const isPlaying = p.getPlayerState() === YT.PlayerState.PLAYING

      const r = rangeRef.current
      if (r) {
        setActiveIdx(r.idx)
        // Right after seekTo the reported time can still be the old one; wait
        // until we're actually inside the range before checking its end.
        if (!r.armed) {
          if (t >= r.start - 0.3 && t < r.end) r.armed = true
        } else if (t >= r.end) {
          rangeRef.current = null
          holdRef.current = r.idx
          p.pauseVideo()
          r.resolve()
        }
        return
      }

      if (holdRef.current != null) {
        if (!isPlaying) return
        playingIdxRef.current = holdRef.current
        holdRef.current = null
      }

      const idx = findIdx(segs, t)
      const pi = playingIdxRef.current
      const end = lineEnd(segs, pi)
      const { loop, autoPause } = optsRef.current
      if (isPlaying && (loop || autoPause) && t >= end && t < end + 1.5) {
        if (loop) {
          p.seekTo(segs[pi].start, true)
        } else {
          p.pauseVideo()
          const next = Math.min(pi + 1, segs.length - 1)
          p.seekTo(segs[next].start, true)
          playingIdxRef.current = next
          setActiveIdx(next)
        }
        return
      }
      playingIdxRef.current = idx
      setActiveIdx(idx)
    }, 50)
    return () => clearInterval(tick)
  }, [segs, setActiveIdx])

  // --- auto-scroll ----------------------------------------------------------
  useEffect(() => {
    if (Date.now() - userScrollAt.current < 3000) return
    rowRefs.current[active]?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [active])

  // --- keep keyboard shortcuts working after clicking the YouTube iframe ----
  useEffect(() => {
    const onBlur = () =>
      setTimeout(() => {
        if (document.activeElement instanceof HTMLIFrameElement) document.activeElement.blur()
      }, 0)
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [])

  // --- actions ---------------------------------------------------------------
  const cancel = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    rangeRef.current = null
    setPhase('idle')
  }, [])

  /** Play [start, end] of line i, resolve when it's done. */
  const playRange = useCallback((i: number, signal: AbortSignal) => {
    const p = playerRef.current!
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new AbortedError())
      signal.addEventListener('abort', onAbort, { once: true })
      rangeRef.current = {
        idx: i,
        start: segs[i].start,
        end: lineEnd(segs, i),
        armed: false,
        resolve: () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
      }
      setActiveIdx(i)
      p.seekTo(segs[i].start, true)
      p.playVideo()
    })
  }, [segs, setActiveIdx])

  const seekTo = useCallback((i: number, play = true) => {
    const p = playerRef.current
    if (!p || !readyRef.current) return
    cancel()
    const idx = Math.max(0, Math.min(i, segs.length - 1))
    holdRef.current = null
    playingIdxRef.current = idx
    setActiveIdx(idx)
    p.seekTo(segs[idx].start, true)
    if (play) p.playVideo()
    userScrollAt.current = 0
  }, [cancel, segs, setActiveIdx])

  const replay = useCallback(() => {
    if (!readyRef.current) return
    const i = activeRef.current
    if (optsRef.current.loop) return seekTo(i)
    cancel()
    const ctl = new AbortController()
    abortRef.current = ctl
    playRange(i, ctl.signal).catch(() => {})
  }, [cancel, playRange, seekTo])

  const togglePlay = useCallback(() => {
    const p = playerRef.current
    if (!p || !readyRef.current) return
    if (phase !== 'idle') return cancel()
    if (p.getPlayerState() === YT.PlayerState.PLAYING) p.pauseVideo()
    else p.playVideo()
  }, [cancel, phase])

  const shadow = useCallback(async (start: number) => {
    if (!readyRef.current) return
    cancel()
    const ctl = new AbortController()
    abortRef.current = ctl
    const { signal } = ctl
    setNotice(null)
    try {
      await recorder.ensureStream() // ask for mic permission before playing anything
      let i = start
      while (true) {
        setPhase('listen')
        await playRange(i, signal)

        const seg = segs[i]
        const dur = ((seg.end - seg.start) / optsRef.current.rate) * RECORD_FACTOR + 0.5
        setRecording({ dur, key: Date.now() })
        setPhase('record')
        const blob = await recorder.record(dur, signal)
        setTakes((t) => ({ ...t, [i]: blob }))

        setPhase('mine')
        await playBlob(blob, signal)

        setPhase('original')
        await playRange(i, signal)

        if (!optsRef.current.autoNext || i + 1 >= segs.length) break
        i += 1
        await new Promise((r) => setTimeout(r, 400))
        if (signal.aborted) throw new AbortedError()
      }
      setPhase('idle')
      abortRef.current = null
    } catch (e) {
      if (!isAborted(e)) {
        setNotice((e as Error).message || 'Recording failed')
        setPhase('idle')
      }
    }
  }, [cancel, playRange, segs])

  const shadowKey = useCallback(() => {
    if (phase === 'record') recorder.stop() // finish the take early
    else if (phase !== 'idle') cancel()
    else shadow(activeRef.current)
  }, [cancel, phase, shadow])

  const playTake = useCallback((i: number) => {
    const blob = takes[i]
    if (!blob) return
    cancel()
    playerRef.current?.pauseVideo()
    const ctl = new AbortController()
    abortRef.current = ctl
    setPhase('mine')
    playBlob(blob, ctl.signal).then(() => setPhase('idle'), () => {})
  }, [cancel, takes])

  const changeSpeed = useCallback((dir: 1 | -1) => {
    setRate((r) => SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, SPEEDS.indexOf(r) + dir))] ?? 1)
  }, [setRate])

  // --- keyboard ----------------------------------------------------------------
  const keysRef = useRef<(e: KeyboardEvent) => void>(() => {})
  keysRef.current = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
    const k = e.key.toLowerCase()
    if (k === 'arrowleft' || k === 'a') seekTo(activeRef.current - 1)
    else if (k === 'arrowright' || k === 'd') seekTo(activeRef.current + 1)
    else if (k === 'r' || k === 'arrowdown') replay()
    else if (k === ' ') togglePlay()
    else if (k === 's' || k === 'enter') shadowKey()
    else if (k === 'escape') cancel()
    else if (k === 'l') setLoop((v) => !v)
    else if (k === 'p') setAutoPause((v) => !v)
    else if (k === 'n') setAutoNext((v) => !v)
    else if (k === '[' || k === '-') changeSpeed(-1)
    else if (k === ']' || k === '=') changeSpeed(1)
    else return
    e.preventDefault()
  }
  useEffect(() => {
    const h = (e: KeyboardEvent) => keysRef.current(e)
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [])

  useEffect(() => () => abortRef.current?.abort(), [])

  // --- render -----------------------------------------------------------------
  const busy = phase !== 'idle'

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 border-b border-zinc-800 px-4 py-2 text-sm">
        <Link to="/" className="text-sky-400 hover:underline">← Library</Link>
        <span className="truncate text-zinc-300">{video.title}</span>
        <span className="ml-auto shrink-0 text-zinc-500">
          {active + 1}/{segs.length} · {video.source && SOURCE_LABEL[video.source]}
        </span>
      </header>

      <div className="bg-black">
        <div className="mx-auto aspect-video max-h-[46vh] w-full max-w-[calc(46vh*16/9)]">
          <div ref={hostRef} />
        </div>
      </div>

      {/* controls */}
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 px-4 py-2 text-sm">
        <Btn onClick={() => seekTo(active - 1)} title="Previous line (←)">⏮</Btn>
        <Btn onClick={togglePlay} title="Play / pause (Space)">{playing ? '⏸' : '▶'}</Btn>
        <Btn onClick={() => seekTo(active + 1)} title="Next line (→)">⏭</Btn>
        <Btn onClick={replay} title="Replay line (R)">↻ Replay</Btn>
        <Btn
          onClick={shadowKey}
          title="Shadow this line (S): listen → record → compare"
          className={busy ? 'bg-rose-600 hover:bg-rose-500' : 'bg-sky-600 hover:bg-sky-500'}
        >
          {phase === 'record' ? '■ Stop' : busy ? '✕ Cancel' : '● Shadow'}
        </Btn>
        <span className="mx-1 h-5 w-px bg-zinc-800" />
        <Toggle on={loop} onClick={() => setLoop(!loop)} title="Loop current line (L)">Loop</Toggle>
        <Toggle on={autoPause} onClick={() => setAutoPause(!autoPause)} title="Pause after each line (P)">Auto-pause</Toggle>
        <Toggle on={autoNext} onClick={() => setAutoNext(!autoNext)} title="Shadow: continue to next line (N)">Auto-next</Toggle>
        <span className="mx-1 h-5 w-px bg-zinc-800" />
        <div className="flex overflow-hidden rounded-md border border-zinc-700" title="Speed ([ / ])">
          {SPEEDS.map((s) => (
            <button
              key={s}
              onClick={() => setRate(s)}
              className={`px-2 py-1 ${s === rate ? 'bg-zinc-200 text-zinc-900' : 'hover:bg-zinc-800'}`}
            >
              {s}×
            </button>
          ))}
        </div>
        <span className="ml-auto hidden text-xs text-zinc-500 lg:inline">
          ←/→ line · Space play · R replay · S shadow · L loop · P auto-pause · [ ] speed · 🎧 use headphones
        </span>
      </div>

      <PhaseBanner phase={phase} recording={recording} />
      {notice && <div className="bg-red-950 px-4 py-2 text-sm text-red-300">{notice}</div>}

      {/* transcript */}
      <div
        onWheel={() => (userScrollAt.current = Date.now())}
        onTouchMove={() => (userScrollAt.current = Date.now())}
        className="flex-1 overflow-y-auto px-2 py-4"
      >
        <ul className="mx-auto max-w-3xl">
          {segs.map((s, i) => (
            <Row
              key={s.id}
              seg={s}
              active={i === active}
              time={i === active ? time : 0}
              hasTake={!!takes[i]}
              onSeek={seekTo}
              onPlayTake={playTake}
              registerRow={registerRow}
            />
          ))}
        </ul>
      </div>
    </div>
  )
}

const Row = memo(function Row({
  seg, active, time, hasTake, onSeek, onPlayTake, registerRow,
}: {
  seg: Segment
  active: boolean
  time: number
  hasTake: boolean
  onSeek: (i: number) => void
  onPlayTake: (i: number) => void
  registerRow: (i: number, el: HTMLLIElement | null) => void
}) {
  return (
    <li
      ref={(el) => registerRow(seg.idx, el)}
      onClick={() => onSeek(seg.idx)}
      className={`group flex cursor-pointer gap-3 rounded-lg px-3 py-2.5 leading-relaxed transition-colors ${
        active ? 'bg-zinc-800/80 text-lg text-white' : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
      }`}
    >
      <span className="w-12 shrink-0 pt-0.5 text-right font-mono text-xs text-zinc-600">{fmtTime(seg.start)}</span>
      <span className="flex-1">
        {active && seg.words
          ? seg.words.map((w, j) => (
              <span key={j} className={w.s <= time ? 'text-sky-300' : undefined}>
                {w.w}{' '}
              </span>
            ))
          : seg.text}
      </span>
      {hasTake && (
        <button
          onClick={(e) => { e.stopPropagation(); onPlayTake(seg.idx) }}
          title="Play my last recording"
          className="shrink-0 self-center rounded px-2 text-xs text-rose-300 hover:bg-zinc-700"
        >
          ▶ me
        </button>
      )}
    </li>
  )
})

function PhaseBanner({ phase, recording }: { phase: Phase; recording: { dur: number; key: number } }) {
  if (phase === 'idle') return null
  const label = {
    listen: '👂 Listen…',
    record: '🎙 Your turn — speak! (S to finish early)',
    mine: '🔁 Your recording',
    original: '🎬 Original',
  }[phase]
  return (
    <div className={`relative px-4 py-2 text-sm ${phase === 'record' ? 'bg-rose-950 text-rose-200' : 'bg-zinc-900 text-zinc-300'}`}>
      {label}
      {phase === 'record' && (
        <div
          key={recording.key}
          className="absolute bottom-0 left-0 h-0.5 bg-rose-500"
          style={{ animation: `shrink ${recording.dur}s linear forwards` }}
        />
      )}
      <style>{'@keyframes shrink { from { width: 100% } to { width: 0% } }'}</style>
    </div>
  )
}

function Btn({ className = 'bg-zinc-800 hover:bg-zinc-700', ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...props} className={`rounded-md px-3 py-1 ${className}`} />
}

function Toggle({ on, ...props }: { on: boolean } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...props}
      className={`rounded-md border px-2.5 py-1 ${on ? 'border-sky-500 bg-sky-500/15 text-sky-300' : 'border-zinc-700 text-zinc-400 hover:bg-zinc-800'}`}
    />
  )
}

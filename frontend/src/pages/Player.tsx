import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { api, fmtTime, isPending, SOURCE_LABEL, type AttemptResult, type Mode, type Segment, type VideoDetail } from '../api'
import Diff, { ScoreBadge, STATUS_CLASS } from '../components/Diff'
import ProgressBar from '../components/ProgressBar'
import { makeCloze, type ClozePart } from '../lib/cloze'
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

type Phase = 'idle' | 'listen' | 'record' | 'together' | 'mine' | 'original' | 'scoring'

const MODES: { id: Mode; label: string; hint: string }[] = [
  { id: 'shadow', label: 'Shadow', hint: 'Listen, then repeat' },
  { id: 'simultaneous', label: 'Simultaneous', hint: 'Speak along with the video (headphones!)' },
  { id: 'dictation', label: 'Dictation', hint: 'Listen and type the line' },
  { id: 'cloze', label: 'Fill-in', hint: 'Fill in the missing words' },
]
const isTyping = (m: Mode) => m === 'dictation' || m === 'cloze'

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

type Result = AttemptResult & { answers?: string[] }
const rkey = (mode: Mode, idx: number) => `${mode}:${idx}`

/** Callbacks rows use; kept on a stable object so memoised rows don't re-render. */
type RowActions = {
  seek: (i: number) => void
  playTake: (i: number) => void
  replay: () => void
  submitText: (i: number, text: string) => void
  submitCloze: (i: number, answers: string[]) => void
  next: () => void
  retry: (i: number) => void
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
  const [results, setResults] = useState<Record<string, Result>>({})
  const [scoring, setScoring] = useState<Record<string, boolean>>({})
  const [notice, setNotice] = useState<string | null>(null)

  const [mode, setModeRaw] = usePref<Mode>('mode', 'shadow')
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
  const optsRef = useRef({ loop, autoPause, autoNext, rate, mode })
  optsRef.current = { loop, autoPause, autoNext, rate, mode }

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
          onStateChange: (e) => {
            setPlaying(e.data === YT.PlayerState.PLAYING)
            // The captions module loads with playback, so hide it again here.
            if (e.data === YT.PlayerState.PLAYING) {
              ;(e.target as unknown as { unloadModule?: (m: string) => void }).unloadModule?.('captions')
            }
          },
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
      const { loop, autoPause, mode } = optsRef.current
      // In typing drills the video always stops after each line.
      if (isPlaying && (loop || autoPause || isTyping(mode)) && t >= end && t < end + 1.5) {
        if (loop) {
          p.seekTo(segs[pi].start, true)
        } else if (isTyping(mode)) {
          p.pauseVideo()
          holdRef.current = pi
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

  // --- practice time: count seconds while actually practising ----------------
  const lastInputAt = useRef(0)
  useEffect(() => {
    let pending = 0
    const busy = () =>
      document.visibilityState === 'visible' &&
      (playerRef.current?.getPlayerState?.() === YT.PlayerState.PLAYING ||
        abortRef.current != null ||
        Date.now() - lastInputAt.current < 20_000)
    const flush = () => {
      if (pending >= 1) api.practice(video.id, Math.round(pending))
      pending = 0
    }
    const mark = () => (lastInputAt.current = Date.now())
    const tick = setInterval(() => busy() && (pending += 1), 1000)
    const periodic = setInterval(flush, 30_000)
    const onHide = () => document.visibilityState === 'hidden' && flush()
    window.addEventListener('keydown', mark)
    window.addEventListener('pointerdown', mark)
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', flush)
    return () => {
      flush()
      clearInterval(tick)
      clearInterval(periodic)
      window.removeEventListener('keydown', mark)
      window.removeEventListener('pointerdown', mark)
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', flush)
    }
  }, [video.id])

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

  // --- primitives --------------------------------------------------------------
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

  /** Play just line i (no sequence). */
  const playLine = useCallback((i: number) => {
    if (!readyRef.current) return
    cancel()
    holdRef.current = null
    const ctl = new AbortController()
    abortRef.current = ctl
    playRange(i, ctl.signal).then(() => { if (abortRef.current === ctl) abortRef.current = null }, () => {})
  }, [cancel, playRange])

  const seekTo = useCallback((i: number, play = true) => {
    const p = playerRef.current
    const idx = Math.max(0, Math.min(i, segs.length - 1))
    userScrollAt.current = 0
    if (!p || !readyRef.current) {
      // Player still loading: move the selection anyway so keys never feel dead.
      playingIdxRef.current = idx
      setActiveIdx(idx)
      return
    }
    // Typing drills: going to a line plays exactly that line once.
    if (isTyping(optsRef.current.mode)) return playLine(idx)
    cancel()
    holdRef.current = null
    playingIdxRef.current = idx
    setActiveIdx(idx)
    p.seekTo(segs[idx].start, true)
    if (play) p.playVideo()
  }, [cancel, playLine, segs, setActiveIdx])

  const replay = useCallback(() => {
    if (!readyRef.current) return
    const i = activeRef.current
    if (optsRef.current.loop && !isTyping(optsRef.current.mode)) return seekTo(i)
    playLine(i)
  }, [playLine, seekTo])

  const togglePlay = useCallback(() => {
    const p = playerRef.current
    if (!p || !readyRef.current) return
    if (phase !== 'idle') return cancel()
    if (p.getPlayerState() === YT.PlayerState.PLAYING) p.pauseVideo()
    else p.playVideo()
  }, [cancel, phase])

  // --- scoring -----------------------------------------------------------------
  const score = useCallback(async (i: number, m: Mode, payload: Parameters<typeof api.attempt>[2], answers?: string[]) => {
    const key = rkey(m, i)
    setScoring((s) => ({ ...s, [key]: true }))
    try {
      const res = await api.attempt(segs[i].id, m, payload)
      setResults((r) => ({ ...r, [key]: { ...res, answers } }))
      return res
    } catch (e) {
      setNotice((e as Error).message)
    } finally {
      setScoring((s) => ({ ...s, [key]: false }))
    }
  }, [segs])

  // --- speaking drills: delay shadowing & simultaneous -------------------------
  const speak = useCallback(async (start: number) => {
    if (!readyRef.current) return
    cancel()
    const ctl = new AbortController()
    abortRef.current = ctl
    const { signal } = ctl
    const m = optsRef.current.mode
    setNotice(null)
    try {
      await recorder.ensureStream() // ask for mic permission before playing anything
      let i = start
      while (true) {
        const seg = segs[i]
        const lineSecs = (seg.end - seg.start) / optsRef.current.rate
        let blob: Blob

        if (m === 'simultaneous') {
          setRecording({ dur: lineSecs + 0.6, key: Date.now() })
          setPhase('together')
          const take = recorder.record(lineSecs * 2 + 3, signal) // stopped manually below
          await playRange(i, signal)
          await sleep(600, signal) // let the speaker finish the last word
          recorder.stop()
          blob = await take
        } else {
          setPhase('listen')
          await playRange(i, signal)
          const dur = lineSecs * RECORD_FACTOR + 0.5
          setRecording({ dur, key: Date.now() })
          setPhase('record')
          blob = await recorder.record(dur, signal)
        }
        setTakes((t) => ({ ...t, [i]: blob }))
        const scored = score(i, m, { audio: blob })

        setPhase('mine')
        await playBlob(blob, signal)
        if (m === 'shadow') {
          setPhase('original')
          await playRange(i, signal)
        }
        setPhase('scoring')
        await scored

        if (!optsRef.current.autoNext || i + 1 >= segs.length) break
        i += 1
        await sleep(500, signal)
      }
      setPhase('idle')
      abortRef.current = null
    } catch (e) {
      if (!isAborted(e)) {
        setNotice((e as Error).message || 'Recording failed')
        setPhase('idle')
      }
    }
  }, [cancel, playRange, score, segs])

  const speakKey = useCallback(() => {
    if (phase === 'record') recorder.stop() // finish the take early
    else if (phase !== 'idle') cancel()
    else speak(activeRef.current)
  }, [cancel, phase, speak])

  const playTake = useCallback((i: number) => {
    const blob = takes[i]
    if (!blob) return
    cancel()
    playerRef.current?.pauseVideo()
    const ctl = new AbortController()
    abortRef.current = ctl
    setPhase('mine')
    playBlob(blob, ctl.signal).then(() => { setPhase('idle'); abortRef.current = null }, () => {})
  }, [cancel, takes])

  // --- typing drills ------------------------------------------------------------
  const submitText = useCallback((i: number, text: string) => {
    score(i, 'dictation', { text })
  }, [score])

  const submitCloze = useCallback((i: number, answers: string[]) => {
    const blanks = makeCloze(segs[i].text, segs[i].id).filter((p) => p.blank)
    const target = blanks.map((b) => (b as Extract<ClozePart, { blank: true }>).word).join(' ')
    // keep one token per blank so answers line up with the hidden words
    const text = answers.map((a) => a.trim().replace(/\s+/g, '') || '_').join(' ')
    score(i, 'cloze', { text, target }, answers)
  }, [score, segs])

  const retry = useCallback((i: number) => {
    setResults((r) => {
      const copy = { ...r }
      delete copy[rkey(optsRef.current.mode, i)]
      return copy
    })
    playLine(i)
  }, [playLine])

  const next = useCallback(() => seekTo(activeRef.current + 1), [seekTo])

  const setMode = useCallback((m: Mode) => {
    cancel()
    playerRef.current?.pauseVideo()
    setModeRaw(m)
  }, [cancel, setModeRaw])

  const changeSpeed = useCallback((dir: 1 | -1) => {
    setRate((r) => SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, SPEEDS.indexOf(r) + dir))] ?? 1)
  }, [setRate])

  // Stable callbacks object for rows (implementation swapped every render).
  const impl = useRef<RowActions>(null!)
  impl.current = { seek: seekTo, playTake, replay, submitText, submitCloze, next, retry }
  const actions = useMemo<RowActions>(() => ({
    seek: (i) => impl.current.seek(i),
    playTake: (i) => impl.current.playTake(i),
    replay: () => impl.current.replay(),
    submitText: (i, t) => impl.current.submitText(i, t),
    submitCloze: (i, a) => impl.current.submitCloze(i, a),
    next: () => impl.current.next(),
    retry: (i) => impl.current.retry(i),
  }), [])

  // --- keyboard ----------------------------------------------------------------
  const keysRef = useRef<(e: KeyboardEvent) => void>(() => {})
  keysRef.current = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
    const k = e.key.toLowerCase()
    const typing = isTyping(mode)
    if (k === 'arrowleft' || k === 'a' || (typing && k === 'arrowup')) seekTo(activeRef.current - 1)
    else if (k === 'arrowright' || k === 'd' || (typing && k === 'arrowdown')) seekTo(activeRef.current + 1)
    else if (k === 'r' || k === 'arrowdown') replay()
    else if (k === ' ') togglePlay()
    else if (typing && (k === 'enter' || k === 'i')) {
      const r = results[rkey(mode, activeRef.current)]
      if (r) next()
      else document.querySelector<HTMLInputElement>('[data-active-input]')?.focus()
    }
    else if (!typing && (k === 's' || k === 'enter')) speakKey()
    else if (k === 'escape') cancel()
    else if (k === 'l') setLoop((v) => !v)
    else if (k === 'p') setAutoPause((v) => !v)
    else if (k === 'n') setAutoNext((v) => !v)
    else if (k === '[' || k === '-') changeSpeed(-1)
    else if (k === ']' || k === '=') changeSpeed(1)
    else if (k >= '1' && k <= '4') setMode(MODES[Number(k) - 1].id)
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
  const typing = isTyping(mode)
  const modeResults = useMemo(
    () => segs.map((_, i) => results[rkey(mode, i)]),
    [results, mode, segs],
  )
  const sessionScores = modeResults.filter(Boolean).map((r) => r!.score)
  const sessionAvg = sessionScores.length ? sessionScores.reduce((a, b) => a + b, 0) / sessionScores.length : undefined

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 border-b border-zinc-800 px-4 py-2 text-sm">
        <Link to="/" className="text-sky-400 hover:underline">← Library</Link>
        <span className="truncate text-zinc-300">{video.title}</span>
        <span className="ml-auto flex shrink-0 items-center gap-2 text-zinc-500">
          {sessionAvg != null && <span title={`Average this session (${sessionScores.length} lines)`}>session <ScoreBadge score={sessionAvg} /></span>}
          {active + 1}/{segs.length} · {video.source && SOURCE_LABEL[video.source]}
        </span>
      </header>

      <div className="bg-black">
        <div className="mx-auto aspect-video max-h-[42vh] w-full max-w-[calc(42vh*16/9)]">
          <div ref={hostRef} />
        </div>
      </div>

      {/* mode tabs */}
      <div className="flex items-center gap-1 border-b border-zinc-800 px-4 pt-2 text-sm">
        {MODES.map((m, i) => (
          <button
            key={m.id}
            onClick={() => setMode(m.id)}
            title={`${m.hint} (${i + 1})`}
            className={`-mb-px rounded-t-md border-b-2 px-3 py-1.5 ${
              mode === m.id ? 'border-sky-500 text-white' : 'border-transparent text-zinc-400 hover:text-zinc-200'
            }`}
          >
            {m.label}
          </button>
        ))}
        <span className="ml-3 hidden text-xs text-zinc-500 md:inline">{MODES.find((m) => m.id === mode)?.hint}</span>
      </div>

      {/* controls */}
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 px-4 py-2 text-sm">
        <Btn onClick={() => seekTo(active - 1)} title="Previous line (←)">⏮</Btn>
        <Btn onClick={togglePlay} title="Play / pause (Space)">{playing ? '⏸' : '▶'}</Btn>
        <Btn onClick={() => seekTo(active + 1)} title="Next line (→)">⏭</Btn>
        <Btn onClick={replay} title={typing ? 'Replay line (R, or Tab while typing)' : 'Replay line (R)'}>↻ Replay</Btn>
        {!typing && (
          <Btn
            onClick={speakKey}
            title={mode === 'shadow' ? 'Shadow this line (S): listen → record → compare' : 'Speak along with this line (S)'}
            className={busy ? 'bg-rose-600 hover:bg-rose-500' : 'bg-sky-600 hover:bg-sky-500'}
          >
            {phase === 'record' ? '■ Stop' : busy ? '✕ Cancel' : mode === 'shadow' ? '● Shadow' : '● Speak along'}
          </Btn>
        )}
        <span className="mx-1 h-5 w-px bg-zinc-800" />
        {!typing && (
          <>
            <Toggle on={loop} onClick={() => setLoop(!loop)} title="Loop current line (L)">Loop</Toggle>
            <Toggle on={autoPause} onClick={() => setAutoPause(!autoPause)} title="Pause after each line (P)">Auto-pause</Toggle>
            <Toggle on={autoNext} onClick={() => setAutoNext(!autoNext)} title="Continue to next line after each take (N)">Auto-next</Toggle>
            <span className="mx-1 h-5 w-px bg-zinc-800" />
          </>
        )}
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
        <span className="ml-auto hidden text-xs text-zinc-500 xl:inline">
          {typing
            ? '↑/↓ line · Tab replay · Enter check / next · Esc leave input · 1–4 mode'
            : '←/→ line · Space play · R replay · S record · L loop · P auto-pause · 1–4 mode · 🎧 headphones'}
        </span>
      </div>

      <PhaseBanner phase={phase} recording={recording} />
      {notice && (
        <div className="flex bg-red-950 px-4 py-2 text-sm text-red-300">
          {notice}
          <button onClick={() => setNotice(null)} className="ml-auto px-2">✕</button>
        </div>
      )}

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
              mode={mode}
              active={i === active}
              time={i === active && !typing ? time : 0}
              hasTake={!!takes[i] && !typing}
              result={modeResults[i]}
              scoring={!!scoring[rkey(mode, i)]}
              actions={actions}
              registerRow={registerRow}
            />
          ))}
        </ul>
      </div>
    </div>
  )
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(t); reject(new AbortedError()) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

// ---------------------------------------------------------------------------

const Row = memo(function Row({
  seg, mode, active, time, hasTake, result, scoring, actions, registerRow,
}: {
  seg: Segment
  mode: Mode
  active: boolean
  time: number
  hasTake: boolean
  result: Result | undefined
  scoring: boolean
  actions: RowActions
  registerRow: (i: number, el: HTMLLIElement | null) => void
}) {
  const typing = isTyping(mode)
  const badge = result?.score ?? seg.scores?.[mode]

  let body: React.ReactNode
  if (mode === 'dictation') {
    body = result ? <Diff result={result} />
      : active ? <DictationInput seg={seg} actions={actions} disabled={scoring} />
      : <Masked text={seg.text} />
  } else if (mode === 'cloze') {
    body = result ? <ClozeResult seg={seg} result={result} />
      : <ClozeLine seg={seg} active={active} actions={actions} disabled={scoring} />
  } else {
    body = (
      <>
        {active && seg.words && !result
          ? seg.words.map((w, j) => (
              <span key={j} className={w.s <= time ? 'text-sky-300' : undefined}>{w.w}{' '}</span>
            ))
          : result ? <Diff result={result} /> : seg.text}
        {scoring && <p className="mt-1 animate-pulse text-sm text-zinc-500">Scoring…</p>}
      </>
    )
  }

  return (
    <li
      ref={(el) => registerRow(seg.idx, el)}
      onClick={() => !(typing && active) && actions.seek(seg.idx)}
      className={`group flex gap-3 rounded-lg px-3 py-2.5 leading-relaxed transition-colors ${
        typing && active ? '' : 'cursor-pointer'
      } ${active ? 'bg-zinc-800/80 text-lg text-white' : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'}`}
    >
      <span className="w-12 shrink-0 pt-0.5 text-right font-mono text-xs text-zinc-600">{fmtTime(seg.start)}</span>
      <div className="min-w-0 flex-1">
        {body}
        {active && result && typing && (
          <p className="mt-2 flex gap-3 text-sm">
            <button onClick={(e) => { e.stopPropagation(); actions.next() }} className="text-sky-400 hover:underline">Next line ↵</button>
            <button onClick={(e) => { e.stopPropagation(); actions.retry(seg.idx) }} className="text-zinc-400 hover:underline">Try again</button>
          </p>
        )}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1 self-start pt-1">
        <ScoreBadge score={badge} className={result ? '' : 'opacity-60'} />
        {hasTake && (
          <button
            onClick={(e) => { e.stopPropagation(); actions.playTake(seg.idx) }}
            title="Play my last recording"
            className="rounded px-1.5 text-xs text-rose-300 hover:bg-zinc-700"
          >
            ▶ me
          </button>
        )}
      </div>
    </li>
  )
})

/** Dots in place of each word, so you can see the line's shape but not its text. */
function Masked({ text }: { text: string }) {
  return (
    <span className="select-none tracking-widest text-zinc-600">
      {text.split(/\s+/).map((w, i) => (
        <span key={i}>{'•'.repeat(Math.min(Math.max(w.replace(/[^\w']/g, '').length, 1), 10))} </span>
      ))}
    </span>
  )
}

/** Shortcuts inside drill inputs, where the global handler doesn't apply. */
function typingKeys(e: ReactKeyboardEvent<HTMLInputElement>, actions: RowActions, idx: number) {
  const empty = !e.currentTarget.value
  if (e.key === 'ArrowUp' || (empty && e.key === 'ArrowLeft')) {
    e.preventDefault()
    actions.seek(idx - 1)
    return true
  }
  if (e.key === 'ArrowDown' || (empty && e.key === 'ArrowRight')) {
    e.preventDefault()
    actions.seek(idx + 1)
    return true
  }
  if (e.key === 'Tab') {
    e.preventDefault()
    actions.replay()
    return true
  }
  if (e.key === 'Escape') {
    ;(e.target as HTMLElement).blur()
    return true
  }
  return false
}

function DictationInput({ seg, actions, disabled }: { seg: Segment; actions: RowActions; disabled: boolean }) {
  const [text, setText] = useState('')
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => ref.current?.focus(), [])
  return (
    <div onClick={(e) => e.stopPropagation()}>
      <input
        ref={ref}
        data-active-input
        value={text}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (typingKeys(e, actions, seg.idx)) return
          if (e.key === 'Enter' && text.trim()) actions.submitText(seg.idx, text)
        }}
        placeholder="Type what you hear… (Enter check · Tab replay · ↑/↓ line)"
        spellCheck={false}
        autoComplete="off"
        className="w-full rounded-md border border-zinc-600 bg-zinc-900 px-3 py-1.5 text-base outline-none focus:border-sky-500 disabled:opacity-60"
      />
      <p className="mt-1 text-xs text-zinc-500">{seg.text.split(/\s+/).length} words</p>
    </div>
  )
}

function ClozeLine({ seg, active, actions, disabled }: { seg: Segment; active: boolean; actions: RowActions; disabled: boolean }) {
  const parts = useMemo(() => makeCloze(seg.text, seg.id), [seg.text, seg.id])
  const blanks = parts.filter((p) => p.blank).length
  const [answers, setAnswers] = useState<string[]>(() => Array(blanks).fill(''))
  const refs = useRef<(HTMLInputElement | null)[]>([])
  useEffect(() => { if (active) refs.current[0]?.focus() }, [active])

  if (!active) {
    return (
      <span>
        {parts.map((p, i) =>
          p.blank ? <span key={i}>{p.pre}<span className="text-zinc-600">{'_'.repeat(Math.max(4, p.word.length))}</span>{p.post} </span>
            : <span key={i}>{p.text} </span>,
        )}
      </span>
    )
  }
  if (blanks === 0) {
    return <span>{seg.text} <span className="text-xs text-zinc-500">(nothing to fill in, press → for the next line)</span></span>
  }
  return (
    <span onClick={(e) => e.stopPropagation()} className="leading-loose">
      {parts.map((p, i) =>
        p.blank ? (
          <span key={i}>
            {p.pre}
            <input
              ref={(el) => { refs.current[p.n] = el }}
              data-active-input={p.n === 0 ? '' : undefined}
              value={answers[p.n]}
              disabled={disabled}
              onChange={(e) => setAnswers((a) => a.map((v, j) => (j === p.n ? e.target.value : v)))}
              onKeyDown={(e) => {
                if (typingKeys(e, actions, seg.idx)) return
                if (e.key === 'Enter') {
                  // Enter moves to the next empty blank, then checks.
                  const nextEmpty = answers.findIndex((v, j) => j > p.n && !v.trim())
                  if (nextEmpty >= 0) refs.current[nextEmpty]?.focus()
                  else actions.submitCloze(seg.idx, answers)
                }
              }}
              spellCheck={false}
              autoComplete="off"
              style={{ width: `${Math.max(4, p.word.length + 1)}ch` }}
              className="mx-0.5 rounded border-b-2 border-sky-500 bg-zinc-900 px-1 text-center text-base outline-none focus:bg-zinc-700 disabled:opacity-60"
            />
            {p.post}{' '}
          </span>
        ) : (
          <span key={i}>{p.text} </span>
        ),
      )}
    </span>
  )
}

function ClozeResult({ seg, result }: { seg: Segment; result: Result }) {
  const parts = useMemo(() => makeCloze(seg.text, seg.id), [seg.text, seg.id])
  return (
    <span>
      {parts.map((p, i) => {
        if (!p.blank) return <span key={i}>{p.text} </span>
        const st = result.words[p.n]?.status ?? 'missed'
        const typed = result.answers?.[p.n]?.trim()
        return (
          <span key={i}>
            {p.pre}
            {st !== 'ok' && typed && <span className="mr-1 text-rose-400/70 line-through">{typed}</span>}
            <span className={`rounded bg-zinc-900 px-1 ${STATUS_CLASS[st].replace('line-through', '')}`}>{p.word}</span>
            {p.post}{' '}
          </span>
        )
      })}
    </span>
  )
}

function PhaseBanner({ phase, recording }: { phase: Phase; recording: { dur: number; key: number } }) {
  if (phase === 'idle') return null
  const label = {
    listen: '👂 Listen…',
    record: '🎙 Your turn — speak! (S to finish early)',
    together: '🗣 Speak along now! (headphones on)',
    mine: '🔁 Your recording',
    original: '🎬 Original',
    scoring: '⏳ Scoring…',
  }[phase]
  const live = phase === 'record' || phase === 'together'
  return (
    <div className={`relative px-4 py-2 text-sm ${live ? 'bg-rose-950 text-rose-200' : 'bg-zinc-900 text-zinc-300'}`}>
      {label}
      {live && (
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

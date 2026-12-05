import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, fmtDuration, type Mode, type Stats as StatsData } from '../api'
import { ScoreBadge } from '../components/Diff'

const MODE_LABEL: Record<Mode, string> = {
  shadow: 'Shadow',
  simultaneous: 'Simultaneous',
  dictation: 'Dictation',
  cloze: 'Fill-in',
}

const DAYS = 14

function localDay(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export default function Stats() {
  const [data, setData] = useState<StatsData | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { api.stats().then(setData).catch((e) => setError(e.message)) }, [])

  // Last 14 days, filling in days with no practice.
  const days = useMemo(() => {
    const byDay = new Map(data?.daily.map((d) => [d.day, d.seconds]) ?? [])
    return Array.from({ length: DAYS }, (_, k) => {
      const d = new Date()
      d.setDate(d.getDate() - (DAYS - 1 - k))
      const key = localDay(d)
      return { key, date: d, minutes: (byDay.get(key) ?? 0) / 60 }
    })
  }, [data])

  const streak = useMemo(() => {
    const practised = new Set(data?.daily.filter((d) => d.seconds >= 60).map((d) => d.day))
    let n = 0
    const d = new Date()
    if (!practised.has(localDay(d))) d.setDate(d.getDate() - 1) // today not done yet doesn't break it
    while (practised.has(localDay(d))) { n++; d.setDate(d.getDate() - 1) }
    return n
  }, [data])

  if (error) return <Page><p className="text-red-400">{error}</p></Page>
  if (!data) return <Page><p className="text-zinc-500">Loading…</p></Page>

  const today = days[days.length - 1].minutes * 60
  const week = days.slice(-7).reduce((a, d) => a + d.minutes * 60, 0)
  const attempts = data.modes.reduce((a, m) => a + m.attempts, 0)

  return (
    <Page>
      <section className="mb-8 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Tile label="Today" value={fmtDuration(today)} />
        <Tile label="Last 7 days" value={fmtDuration(week)} />
        <Tile label="All time" value={fmtDuration(data.total_seconds)} />
        <Tile label="Day streak" value={String(streak)} sub={streak === 1 ? 'day' : 'days'} />
      </section>

      <section className="mb-8 rounded-xl bg-zinc-900 p-4">
        <h2 className="mb-4 text-sm font-medium text-zinc-300">Minutes practised, last {DAYS} days</h2>
        <BarChart days={days} />
      </section>

      {attempts > 0 && (
        <section className="mb-8">
          <h2 className="mb-3 text-sm font-medium text-zinc-300">Average score by mode</h2>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {data.modes.map((m) => (
              <div key={m.mode} className="rounded-xl bg-zinc-900 p-3">
                <p className="text-sm text-zinc-400">{MODE_LABEL[m.mode] ?? m.mode}</p>
                <p className="mt-1 flex items-center gap-2">
                  <ScoreBadge score={m.avg_score} className="text-base" />
                  <span className="text-xs text-zinc-500">{m.attempts} tries</span>
                </p>
              </div>
            ))}
          </div>
        </section>
      )}

      <section>
        <h2 className="mb-3 text-sm font-medium text-zinc-300">By video</h2>
        {data.videos.length === 0 ? (
          <p className="text-zinc-500">No practice yet. Open a video and start shadowing.</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-zinc-500">
              <tr className="border-b border-zinc-800">
                <th className="w-1/2 py-2 font-normal">Video</th>
                <th className="py-2 text-right font-normal">Time</th>
                <th className="py-2 text-right font-normal">Lines tried</th>
                <th className="py-2 text-right font-normal">Attempts</th>
                <th className="py-2 text-right font-normal">Avg score</th>
              </tr>
            </thead>
            <tbody>
              {data.videos.map((v) => (
                <tr key={v.id} className="border-b border-zinc-900">
                  <td className="max-w-0 truncate py-2 pr-4">
                    <Link to={`/v/${v.id}`} className="hover:text-sky-400">{v.title ?? v.youtube_id}</Link>
                  </td>
                  <td className="py-2 text-right tabular-nums text-zinc-300">{fmtDuration(v.seconds)}</td>
                  <td className="py-2 text-right tabular-nums text-zinc-400">{v.lines_practised}/{v.lines_total}</td>
                  <td className="py-2 text-right tabular-nums text-zinc-400">{v.attempts}</td>
                  <td className="py-2 text-right">{v.avg_score != null ? <ScoreBadge score={v.avg_score} /> : <span className="text-zinc-600">–</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </Page>
  )
}

function Page({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <div className="mb-6 flex items-baseline gap-4">
        <h1 className="text-2xl font-semibold">Stats</h1>
        <Link to="/" className="text-sm text-sky-400 hover:underline">← Library</Link>
      </div>
      {children}
    </div>
  )
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl bg-zinc-900 p-4">
      <p className="text-xs text-zinc-500">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">
        {value} {sub && <span className="text-sm font-normal text-zinc-500">{sub}</span>}
      </p>
    </div>
  )
}

/** Single-series bar chart: one bar per day, hover for exact minutes. */
function BarChart({ days }: { days: { key: string; date: Date; minutes: number }[] }) {
  const [hover, setHover] = useState<number | null>(null)
  const max = Math.max(10, ...days.map((d) => d.minutes))
  const step = max <= 30 ? 10 : max <= 90 ? 30 : 60
  const top = Math.ceil(max / step) * step
  const ticks = Array.from({ length: top / step + 1 }, (_, i) => i * step)
  const H = 160

  return (
    <div className="flex gap-2">
      {/* y axis */}
      <div className="relative w-8 shrink-0 text-right text-[11px] text-zinc-500" style={{ height: H }}>
        {ticks.map((t) => (
          <span key={t} className="absolute right-0 -translate-y-1/2 tabular-nums" style={{ top: H - (t / top) * H }}>{t}</span>
        ))}
      </div>
      <div className="min-w-0 flex-1">
        <div className="relative" style={{ height: H }}>
          {ticks.map((t) => (
            <div key={t} className={`absolute inset-x-0 border-t ${t === 0 ? 'border-zinc-600' : 'border-zinc-800'}`} style={{ top: H - (t / top) * H }} />
          ))}
          <div className="absolute inset-0 flex items-end gap-[2px]">
            {days.map((d, i) => (
              <div
                key={d.key}
                className="relative flex h-full flex-1 items-end"
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover(null)}
              >
                <div
                  className={`w-full rounded-t-[4px] ${hover === i ? 'bg-sky-400' : 'bg-sky-500'}`}
                  style={{ height: d.minutes > 0 ? Math.max(2, (d.minutes / top) * H) : 0 }}
                />
                {hover === i && (
                  <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 -translate-x-1/2 whitespace-nowrap rounded-md bg-zinc-100 px-2 py-1 text-xs text-zinc-900 shadow">
                    <span className="font-medium">{Math.round(d.minutes)} min</span>{' '}
                    <span className="text-zinc-600">{d.date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
        <div className="mt-1 flex gap-[2px] text-[11px] text-zinc-500">
          {days.map((d, i) => (
            <span key={d.key} className="flex-1 text-center">
              {i % 2 === 1 || i === days.length - 1 ? d.date.toLocaleDateString(undefined, { day: 'numeric' }) : ''}
            </span>
          ))}
        </div>
      </div>
    </div>
  )
}

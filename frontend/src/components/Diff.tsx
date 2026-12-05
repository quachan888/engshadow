import type { AttemptResult, WordStatus } from '../api'

export const STATUS_CLASS: Record<WordStatus, string> = {
  ok: 'text-emerald-400',
  close: 'text-amber-300 underline decoration-dotted underline-offset-4',
  missed: 'text-rose-400 line-through decoration-rose-400/60',
}

export function ScoreBadge({ score, className = '' }: { score: number | undefined; className?: string }) {
  if (score == null) return null
  const tone = score >= 85 ? 'bg-emerald-500/15 text-emerald-300' : score >= 60 ? 'bg-amber-500/15 text-amber-200' : 'bg-rose-500/15 text-rose-300'
  return <span className={`rounded px-1.5 py-0.5 font-mono text-xs tabular-nums ${tone} ${className}`}>{Math.round(score)}%</span>
}

/** The original line, each word coloured by how the attempt matched it. */
export default function Diff({ result, showTranscript = true }: { result: AttemptResult; showTranscript?: boolean }) {
  return (
    <div>
      <p>
        {result.words.map((w, i) => (
          <span key={i} className={STATUS_CLASS[w.status]} title={w.status === 'ok' ? undefined : w.status === 'close' ? 'Almost' : 'Missed'}>
            {w.w}{' '}
          </span>
        ))}
      </p>
      {showTranscript && (
        <p className="mt-1 text-sm text-zinc-500">
          {result.mode === 'dictation' ? 'You typed' : 'Heard'}: <span className="text-zinc-400">“{result.transcript || '…'}”</span>
          {result.extra.length > 0 && <span className="ml-2 text-zinc-500">· extra: {result.extra.join(', ')}</span>}
        </p>
      )}
    </div>
  )
}

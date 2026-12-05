export default function ProgressBar({ value, className = '' }: { value: number; className?: string }) {
  return (
    <div className={`h-1.5 overflow-hidden rounded-full bg-zinc-800 ${className}`}>
      <div
        className="h-full rounded-full bg-sky-500 transition-[width] duration-500"
        style={{ width: `${Math.round(Math.min(Math.max(value, 0), 1) * 100)}%` }}
      />
    </div>
  )
}

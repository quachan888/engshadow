// Pick 1–3 "key" words per line to hide in fill-in-the-blank mode.

const STOPWORDS = new Set(
  `a an the and or but if so of to in on at by for with from up down out over under into onto about as is are was were be been being
  am do does did have has had i you he she it we they me him her us them my your his its our their this that these those there here
  what which who whom whose when where why how not no yes all any some just very can could would should will shall may might must
  than then too also only own same such more most other each few both again once off now get got like really thing things going
  gonna wanna kind sort yeah okay well actually basically`.split(/\s+/),
)

export type ClozePart = { blank: false; text: string } | { blank: true; pre: string; word: string; post: string; n: number }

function hash(s: string) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

/** Split a line into visible text and blanks. Deterministic per segment id. */
export function makeCloze(text: string, segmentId: number): ClozePart[] {
  const words = text.split(/\s+/).filter(Boolean)
  const cands = words
    .map((w, i) => {
      const m = w.match(/^([^A-Za-z0-9']*)([A-Za-z0-9'’-]+?)([^A-Za-z0-9']*)$/)
      if (!m) return null
      const core = m[2]
      const plain = core.toLowerCase().replace(/[’']/g, "'")
      if (core.length < 4 || STOPWORDS.has(plain) || /^\d+$/.test(core)) return null
      // favour longer words, with a little per-line variety
      return { i, pre: m[1], core, post: m[3], rank: core.length + (hash(`${segmentId}:${i}`) % 4) }
    })
    .filter((c): c is NonNullable<typeof c> => c !== null)

  const n = Math.min(cands.length, words.length < 6 ? 1 : words.length < 13 ? 2 : 3)
  const picked = new Map(
    [...cands].sort((a, b) => b.rank - a.rank).slice(0, n).map((c) => [c.i, c]),
  )

  const parts: ClozePart[] = []
  let k = 0
  words.forEach((w, i) => {
    const c = picked.get(i)
    if (c) parts.push({ blank: true, pre: c.pre, word: c.core, post: c.post, n: k++ })
    else parts.push({ blank: false, text: w })
  })
  return parts
}

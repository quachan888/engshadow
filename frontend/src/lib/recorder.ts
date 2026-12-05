import { AbortedError } from './youtube'

/** Keeps the mic stream open after the first permission prompt so takes start instantly. */
class Recorder {
  private stream: MediaStream | null = null
  private stopEarly: (() => void) | null = null

  async ensureStream(): Promise<MediaStream> {
    if (this.stream && this.stream.getAudioTracks().some((t) => t.readyState === 'live')) return this.stream
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone needs HTTPS (or localhost).')
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
    } catch (e) {
      const name = (e as DOMException).name
      if (name === 'NotAllowedError') throw new Error('Microphone access is blocked. Allow it for this site in the browser (lock icon in the address bar).')
      if (name === 'NotFoundError') throw new Error('No microphone found.')
      throw e
    }
    return this.stream
  }

  /** Record for `seconds` (or until stop() / abort). */
  async record(seconds: number, signal: AbortSignal): Promise<Blob> {
    const stream = await this.ensureStream()
    if (signal.aborted) throw new AbortedError()
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((m) => MediaRecorder.isTypeSupported(m))
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined)
    const chunks: Blob[] = []
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data)

    return new Promise<Blob>((resolve, reject) => {
      let aborted = false
      const finish = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        this.stopEarly = null
        if (rec.state !== 'inactive') rec.stop()
      }
      const onAbort = () => {
        aborted = true
        finish()
      }
      rec.onstop = () => {
        if (aborted) reject(new AbortedError())
        else resolve(new Blob(chunks, { type: rec.mimeType }))
      }
      const timer = setTimeout(finish, seconds * 1000)
      signal.addEventListener('abort', onAbort)
      this.stopEarly = finish
      rec.start()
    })
  }

  /** Stop the current take early, keeping what was recorded. */
  stop() {
    this.stopEarly?.()
  }
}

export const recorder = new Recorder()

export function playBlob(blob: Blob, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob)
    const audio = new Audio(url)
    const done = (err?: Error) => {
      signal.removeEventListener('abort', onAbort)
      audio.pause()
      URL.revokeObjectURL(url)
      if (err) reject(err)
      else resolve()
    }
    const onAbort = () => done(new AbortedError())
    signal.addEventListener('abort', onAbort)
    audio.onended = () => done()
    audio.onerror = () => done(new Error('Could not play recording'))
    audio.play().catch((e) => done(e))
  })
}

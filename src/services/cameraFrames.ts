// The media clock selects frames. The monotonic clock measures age from reader.read(),
// including the round trip for permission to encode. Neither measures exposure time.
export const clockMs = () => performance.timeOrigin + performance.now()
export const MAX_FRAME_AGE_MS = 600
export const JPEG_QUEUE_BUDGET = 850_000
export const JPEG_SINGLE_FRAME_LIMIT = 4_000_000

export function canQueueJpeg(buffered: number, bytes: number): boolean {
  return bytes <= JPEG_SINGLE_FRAME_LIMIT &&
    (buffered + bytes <= JPEG_QUEUE_BUDGET || buffered === 0)
}

export function processorConstructor() {
  return (globalThis as typeof globalThis & {
    MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack; maxBufferSize: number }) => {
      readable: ReadableStream<VideoFrame>
    }
  }).MediaStreamTrackProcessor
}

export function sourceCounts() {
  return { received: 0, selected: 0, duplicate: 0, early: 0, busy: 0, expired: 0, missed_periods: 0 }
}

export type SourceSample = ReturnType<typeof sourceCounts> & {
  lastRead: number
  lastProgress: number
  mediaMs: number | null
}

export type WorkerCommand =
  | { type: 'start'; fps: number; verifyProgress?: boolean; readable?: ReadableStream<VideoFrame>; track?: MediaStreamTrack }
  | { type: 'rate'; fps: number }
  | { type: 'grant'; allow: boolean }
  | { type: 'poll' | 'ack' | 'stop' }

export type WorkerUpdate =
  | { type: 'offer' | 'progress' | 'expired'; sample: SourceSample; readAt: number }
  | { type: 'jpeg'; sample: SourceSample; readAt: number; postedAt: number; bytes: ArrayBuffer
      slot: number; draw: number; jpeg: number; buffer: number }
  | { type: 'failed' | 'wrongSize' | 'stopped' }

// Exactly one credit is outstanding from offer through ack. While the UI or
// encoder is blocked, the reader keeps draining and closing unwanted frames.
export class FramePump {
  private fps: number
  private next = -Infinity
  private lastSelected = -Infinity
  private lastMedia = -Infinity
  private pending?: VideoFrame
  private readAt = 0
  private verifyProgress: boolean
  private busy = false
  private stopped = false
  private sample: SourceSample = { ...sourceCounts(), lastRead: 0, lastProgress: 0, mediaMs: null }
  private context: OffscreenCanvasRenderingContext2D
  private emit: (message: WorkerUpdate) => void

  constructor(fps: number, context: OffscreenCanvasRenderingContext2D, emit: (message: WorkerUpdate) => void, verifyProgress = false) {
    this.verifyProgress = verifyProgress
    this.fps = fps
    this.context = context
    this.emit = emit
  }

  rate(fps: number) {
    this.fps = fps
    this.next = this.lastSelected + 1000 / fps
  }

  read(frame: VideoFrame) {
    const now = clockMs()
    try {
      if (this.stopped) return
      const sample = this.sample
      sample.received++
      sample.lastRead = now
      if (frame.displayWidth !== 1920 || frame.displayHeight !== 1080) {
        this.stop()
        this.emit({ type: 'wrongSize' })
        return
      }
      const media = frame.timestamp / 1000
      if (!Number.isFinite(media) || media <= this.lastMedia) { sample.duplicate++; return }
      sample.mediaMs = media
      this.lastMedia = media
      // A reopened live track can still be presenting a frozen image. First
      // establish a new timestamp baseline, then require measurable progress.
      if (this.verifyProgress) { this.verifyProgress = false; sample.early++; return }
      sample.lastProgress = now
      if (this.busy) { sample.busy++; return }
      const period = 1000 / this.fps
      if (media < this.next - 4 || now - this.readAt < period / 2) { sample.early++; return }
      // Keep fractional phase through camera jitter. After a gap, skip elapsed
      // slots and start a fresh period instead of sending a catch-up burst.
      if (this.next === -Infinity || media - this.next > period / 2) {
        if (Number.isFinite(this.next)) sample.missed_periods += Math.floor((media - this.next) / period)
        this.next = media
      }
      this.next += period
      this.lastSelected = media
      this.readAt = now
      this.busy = true
      sample.selected++
      this.pending = frame
      this.emit({ type: 'offer', readAt: now, sample })
    } finally {
      if (this.pending !== frame) frame.close()
    }
  }

  progress() {
    this.emit({ type: 'progress', readAt: this.readAt, sample: this.sample })
  }

  async grant(allow: boolean) {
    const frame = this.pending
    if (!frame) return
    this.pending = undefined
    const readAt = this.readAt
    const start = clockMs()
    try {
      if (!allow) { this.busy = false; return }
      if (start - readAt >= MAX_FRAME_AGE_MS) {
        this.sample.expired++
        this.emit({ type: 'expired', readAt, sample: this.sample })
        this.busy = false
        return
      }
      this.context.drawImage(frame, 0, 0)
    } finally {
      frame.close()
    }
    const drawn = clockMs()
    const blob = await this.context.canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 })
    if (this.stopped) return
    if (blob.type !== 'image/jpeg' || !blob.size) throw new Error('JPEG')
    const encoded = clockMs()
    const bytes = await blob.arrayBuffer()
    if (this.stopped) return
    const postedAt = clockMs()
    this.emit({ type: 'jpeg', sample: this.sample, readAt, postedAt, bytes,
      slot: start - readAt, draw: drawn - start, jpeg: encoded - drawn, buffer: postedAt - encoded })
  }

  ack() { this.busy = false }

  stop() {
    this.stopped = true
    this.pending?.close()
    this.pending = undefined
  }
}

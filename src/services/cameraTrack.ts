import { canQueueJpeg, JPEG_QUEUE_BUDGET, JPEG_SINGLE_FRAME_LIMIT, MAX_FRAME_AGE_MS,
  processorConstructor, sourceCounts } from './cameraFrames.ts'
import type { WorkerCommand, WorkerUpdate, SourceSample } from './cameraFrames.ts'
import type { CameraCaptureStats, CameraFrameTiming } from './cameraStream.ts'

export type CameraSource = { video: HTMLVideoElement; stream: MediaStream; track: MediaStreamTrack }

export type CameraStages = { draw_ms: number; jpeg_ms: number; buffer_ms: number; send_ms: number }

type Options = {
  recovery: { reconnects: number; run_freezes: number; run_resumes: number; run_frozen_ms: number }
  fallbackCapture: (signal: AbortSignal, stages: CameraStages) => Promise<void>
  source: CameraSource
  socket: WebSocket
  stats: CameraCaptureStats
  timing: CameraFrameTiming
  fps: number
  signal: AbortSignal
  valid: () => boolean
  error: (error: Error) => void
  reconnect: () => void
  warning: (message: string) => void
  tick: (busy: boolean) => void
  started: () => void
}

const fallbackWarning = 'Упрощённый режим камеры. В фоне частота отправки может снизиться.'
const sizeError = () => new Error('Поток камеры перестал выдавать Full HD 1920×1080 без масштабирования')
const stallMs = 4000

export class CameraTrack {
  private options: Options
  private worker?: Worker
  private processor?: { readable: ReadableStream<VideoFrame> }
  private watchdog?: ReturnType<typeof setInterval>
  private timer?: ReturnType<typeof setInterval>
  private captureAbort?: AbortController
  private fallback = false
  private frozen = false
  private polling = false
  private busyAt: number | null = null
  private blockedAt: number | null = null
  private awaitingSince: number | null = null
  private previousTime = -1
  private previousFrame = -1
  private launches = 0
  private previousSample = sourceCounts()
  private lastRead = performance.now()
  private lastProgress = this.lastRead
  private lastCheck = this.lastRead
  private lastState = this.lastRead
  private expected = 0
  private visible = document.visibilityState === 'visible'
  private focused = document.hasFocus()
  private restarts = 0
  private stalled = false
  private slow = false
  private noReply = false
  private failedPlay = false
  private source = { ...sourceCounts(), media_ms: null as number | null, stale_jpeg: 0,
    reader_stalls: 0, timestamp_stalls: 0, encode_stalls: 0, receiver_stalls: 0,
    restarts: 0, worker_errors: 0, slow_windows: 0, play_errors: 0 }
  private lifecycle = { visible_ms: 0, hidden_ms: 0, focused_ms: 0, blurred_ms: 0,
    visibility_changes: 0, focus_changes: 0, freezes: 0, resumes: 0, frozen_ms: 0, long_gaps: 0 }
  private stages = { slot_ms: 0, draw_ms: 0, jpeg_ms: 0, buffer_ms: 0, transfer_ms: 0, send_ms: 0 }
  private previous: Record<string, number> = {}
  private lastReport = this.lastRead

  constructor(options: Options) { this.options = options }

  start() {
    const { signal, source: { video, track }, stats } = this.options
    const observe = (now: number, metadata: VideoFrameCallbackMetadata) => {
      if (signal.aborted) return
      first ??= metadata.presentedFrames
      stats.video_frame_callbacks++
      stats.video_first_frame_at_ms ??= now
      stats.video_last_frame_at_ms = now
      stats.video_frames_presented = Math.max(0, metadata.presentedFrames - first)
      callback = video.requestVideoFrameCallback(observe)
    }
    let first: number | null = null
    let callback = 0
    stats.video_frame_callback_supported = typeof video.requestVideoFrameCallback === 'function'
    if (stats.video_frame_callback_supported) callback = video.requestVideoFrameCallback(observe)
    signal.addEventListener('abort', () => {
      if (stats.video_frame_callback_supported) video.cancelVideoFrameCallback?.(callback)
      clearInterval(this.watchdog)
      this.retire()
    }, { once: true })
    track.addEventListener('ended', () => this.check(), { signal })
    document.addEventListener('visibilitychange', this.stateChange, { signal })
    window.addEventListener('focus', this.stateChange, { signal })
    window.addEventListener('blur', this.stateChange, { signal })
    document.addEventListener('freeze', this.freeze, { signal })
    document.addEventListener('resume', this.resume, { signal })
    window.addEventListener('pagehide', this.freeze, { signal })
    window.addEventListener('pageshow', this.resume, { signal })
    this.watchdog = setInterval(() => this.check(), 1000)
    this.launch()
  }

  setFps(fps: number) {
    this.account(performance.now())
    this.options.fps = fps
    if (this.timer !== undefined) this.scheduleFallback()
    this.post({ type: 'rate', fps })
  }

  private account(now: number) {
    const elapsed = now - this.lastState
    this.lifecycle[this.visible ? 'visible_ms' : 'hidden_ms'] += elapsed
    this.lifecycle[this.focused ? 'focused_ms' : 'blurred_ms'] += elapsed
    if (this.frozen) {
      this.lifecycle.frozen_ms += elapsed
      this.options.recovery.run_frozen_ms += elapsed
    } else this.expected += elapsed * this.options.fps / 1000
    this.lastState = now
  }

  private stateChange = () => {
    this.account(performance.now())
    const visible = document.visibilityState === 'visible'
    const focused = document.hasFocus()
    if (this.visible !== visible) {
      this.lifecycle.visibility_changes++
      if (visible) this.options.timing.returned('visible')
      this.visible = visible
    }
    if (this.focused !== focused) {
      this.lifecycle.focus_changes++
      if (focused) this.options.timing.returned('focus')
      this.focused = focused
    }
    if (visible && !this.frozen) this.play()
  }

  private freeze = () => {
    if (this.frozen) return
    this.account(performance.now())
    this.frozen = true
    this.lifecycle.freezes++
    this.options.recovery.run_freezes++
    this.retire()
    this.options.timing.flush()
  }

  private resume = () => {
    if (!this.frozen) return
    this.account(performance.now())
    this.lifecycle.resumes++
    this.options.recovery.run_resumes++
    this.frozen = false
    this.options.timing.returned('resume')
    this.stateChange()
    if (!this.visible) this.play()
    this.restarts = 0
    this.launch()
  }

  private play() {
    if (!this.valid()) return
    const { stream, video } = this.options.source
    // The lecture preview and the hidden compatibility video share this stream.
    for (const element of new Set([video, ...document.querySelectorAll('video')])) {
      if (element.srcObject !== stream || !element.paused || !element.muted || !element.autoplay) continue
      void element.play().then(() => {
        if (this.options.signal.aborted) return
        this.failedPlay = false
        this.warn()
      }, () => {
        if (this.options.signal.aborted) return
        this.source.play_errors++
        this.failedPlay = true
        this.warn()
      })
    }
  }

  private valid() {
    const { source: { track, stream, video }, signal, valid, error } = this.options
    if (signal.aborted || this.frozen || !valid()) return false
    if (!stream.active || track.readyState !== 'live' || stream.getVideoTracks()[0] !== track ||
        video.srcObject !== stream) {
      error(new Error('Источник видео отключился. Проверьте камеру.'))
      return false
    }
    const settings = track.getSettings() as MediaTrackSettings & { resizeMode?: string }
    if (settings.width !== 1920 || settings.height !== 1080 || settings.resizeMode !== 'none' ||
        (video.videoWidth && video.videoWidth !== 1920) || (video.videoHeight && video.videoHeight !== 1080)) {
      error(sizeError())
      return false
    }
    return true
  }

  private launch() {
    if (!this.valid()) return
    this.lastCheck = this.lastRead = this.lastProgress = performance.now()
    this.previousSample = sourceCounts()
    if (this.fallback) { this.scheduleFallback(); return }
    const { track } = this.options.source
    let clone: MediaStreamTrack | undefined
    try {
      const worker = new Worker(new URL('./cameraEncoder.worker.ts', import.meta.url), { type: 'module' })
      this.worker = worker
      worker.onmessage = ({ data }: MessageEvent<WorkerUpdate>) => {
        if (this.worker === worker) this.update(data)
      }
      worker.onerror = worker.onmessageerror = () => {
        if (this.worker === worker) this.degrade()
      }
      const Processor = processorConstructor()
      const fps = this.options.fps
      const verifyProgress = this.launches++ > 0 || this.options.recovery.reconnects > 0
      if (Processor) {
        this.processor = new Processor({ track, maxBufferSize: 1 })
        const readable = this.processor.readable
        worker.postMessage({ type: 'start', fps, verifyProgress, readable }, [readable])
      } else {
        clone = track.clone()
        worker.postMessage({ type: 'start', fps, verifyProgress, track: clone }, [clone])
      }
    } catch {
      clone?.stop()
      this.degrade()
    }
  }

  private post(command: WorkerCommand) {
    try { this.worker?.postMessage(command) } catch { this.degrade() }
  }

  private retire() {
    // A worker stopped between grant and delivery never reports its own cancellation.
    if (this.worker && this.busyAt !== null) this.options.stats.skipped_aborted++
    this.captureAbort?.abort()
    this.captureAbort = undefined
    this.busyAt = this.awaitingSince = this.blockedAt = null
    this.polling = false
    clearInterval(this.timer)
    this.timer = undefined
    const worker = this.worker
    this.worker = undefined
    const readable = this.processor?.readable
    this.processor = undefined
    if (readable && !readable.locked) void readable.cancel().catch(() => {})
    if (!worker) return
    const terminate = () => {
      clearTimeout(limit)
      worker.onmessage = worker.onerror = worker.onmessageerror = null
      worker.terminate()
    }
    // Normal exit releases the reader. A broken or suspended worker cannot block stop.
    const limit = setTimeout(terminate, 500)
    worker.onmessage = ({ data }) => { if (data.type === 'stopped') terminate() }
    worker.onerror = worker.onmessageerror = terminate
    try { worker.postMessage({ type: 'stop' }) } catch { terminate() }
  }

  private degrade() {
    if (this.fallback || this.options.signal.aborted) return
    // A track stopped synchronously can close the reader before the next
    // source check. This is a cancellation, not a codec failure.
    if (!this.options.source.stream.active || this.options.source.track.readyState !== 'live') {
      this.check()
      return
    }
    if (this.busyAt !== null) {
      this.options.stats.encode_errors++
      this.busyAt = null
    }
    this.source.worker_errors++
    this.retire()
    this.fallback = true
    this.warn()
    this.launch()
  }

  private warn() {
    this.options.warning([
      this.fallback && fallbackWarning,
      this.stalled && 'Нет новых кадров камеры. Проверьте источник.',
      this.noReply && 'Нет ответа от сервиса обработки видео.',
      this.slow && 'Фактическая частота отправки снижена.',
      this.failedPlay && 'Не удалось возобновить предпросмотр.',
    ].filter(Boolean).join(' '))
  }

  private check() {
    if (this.frozen || this.options.signal.aborted) return
    if (!this.valid()) {
      if (!this.options.signal.aborted && (this.worker || this.timer !== undefined)) this.retire()
      return
    }
    if (!this.worker && this.timer === undefined) { this.launch(); return }
    const now = performance.now()
    // A throttled watchdog is not a camera freeze. Check the actual source
    // and encoder below, even when the timer itself missed several periods.
    if (now - this.lastCheck > 5000) this.lifecycle.long_gaps++
    this.lastCheck = now
    if (!this.polling && this.worker) {
      this.polling = true
      this.post({ type: 'poll' })
    }
    const blocked = this.blockedAt !== null && now - this.blockedAt >= 10_000
    if (!this.noReply && (blocked || (this.awaitingSince !== null && now - this.awaitingSince >= 10_000))) {
      this.source.receiver_stalls++
      this.noReply = true
      this.warn()
      this.options.reconnect()
      return
    }
    const encoding = this.busyAt !== null && now - this.busyAt >= stallMs
    if (!encoding && now - this.lastProgress < stallMs) return
    if (this.stalled && (this.restarts >= 2 || (this.fallback && encoding))) return
    if (encoding) this.source.encode_stalls++
    else if (now - this.lastRead >= stallMs) this.source.reader_stalls++
    else this.source.timestamp_stalls++
    this.stalled = true
    this.warn()
    this.play()
    if (this.fallback && encoding) return
    this.restarts++
    this.source.restarts++
    this.retire()
    this.launch()
  }

  response() {
    this.awaitingSince = null
    if (this.noReply) { this.noReply = false; this.warn() }
  }

  private readSample(sample: SourceSample) {
    for (const key of Object.keys(this.previousSample) as (keyof ReturnType<typeof sourceCounts>)[]) {
      this.source[key] += sample[key] - this.previousSample[key]
      this.previousSample[key] = sample[key]
    }
    if (sample.lastRead) this.lastRead = sample.lastRead - performance.timeOrigin
    if (sample.lastProgress) this.lastProgress = sample.lastProgress - performance.timeOrigin
    this.source.media_ms = sample.mediaMs
  }

  private update(data: WorkerUpdate) {
    const { stats, error } = this.options
    if (data.type === 'failed' || data.type === 'stopped') { this.degrade(); return }
    if (data.type === 'wrongSize') { error(sizeError()); return }
    if (!('sample' in data)) return
    this.readSample(data.sample)
    if (data.type === 'progress') { this.polling = false; return }
    if (data.type === 'expired') { this.busyAt = null; return }
    const capturedAt = data.readAt - performance.timeOrigin
    if (data.type === 'offer') {
      stats.capture_calls++
      const fresh = performance.now() - capturedAt < MAX_FRAME_AGE_MS
      if (!fresh) this.source.stale_jpeg++
      const allow = fresh && this.admit()
      this.post({ type: 'grant', allow })
    } else if (data.type === 'jpeg') {
      this.stages.transfer_ms += Math.max(0, performance.now() - (data.postedAt - performance.timeOrigin))
      this.stages.slot_ms += data.slot
      this.finish(data.bytes, capturedAt, data.draw, data.jpeg, data.buffer)
      this.post({ type: 'ack' })
    }
  }

  private admit() {
    const { socket, stats, started } = this.options
    if (!this.valid()) { stats.skipped_source_changed++; return false }
    stats.buffered_amount_max = Math.max(stats.buffered_amount_max, socket.bufferedAmount)
    if (socket.readyState !== 1) { stats.skipped_socket_before_encode++; return false }
    if (!canQueueJpeg(socket.bufferedAmount, Math.min(stats.jpeg_bytes_last || JPEG_QUEUE_BUDGET, JPEG_SINGLE_FRAME_LIMIT))) {
      stats.skipped_queue_before_encode++
      this.blockedAt ??= performance.now()
      return false
    }
    this.busyAt = performance.now()
    stats.encode_attempts++
    started()
    return true
  }

  private finish(bytes: ArrayBuffer, capturedAt: number, draw: number, jpeg: number, buffer: number) {
    this.busyAt = null
    const { stats, socket, timing, error } = this.options
    const size = bytes.byteLength
    this.stages.draw_ms += draw
    this.stages.jpeg_ms += jpeg
    this.stages.buffer_ms += buffer
    stats.encode_ms_total += draw + jpeg + buffer
    stats.encode_ms_max = Math.max(stats.encode_ms_max, draw + jpeg + buffer)
    stats.encode_completed++
    if (!size) { stats.jpeg_empty++; return }
    stats.jpeg_encoded++
    stats.jpeg_bytes_last = size
    stats.jpeg_bytes_total += size
    stats.jpeg_bytes_max = Math.max(size, stats.jpeg_bytes_max)
    if (!this.valid()) { stats.skipped_source_changed++; return }
    if (!this.fallback && performance.now() - capturedAt >= MAX_FRAME_AGE_MS) { this.source.stale_jpeg++; return }
    stats.buffered_amount_max = Math.max(stats.buffered_amount_max, socket.bufferedAmount)
    if (socket.readyState !== 1) { stats.skipped_socket_after_encode++; return }
    if (!canQueueJpeg(socket.bufferedAmount, size)) {
      stats.skipped_queue_after_encode++
      if (socket.bufferedAmount) this.blockedAt ??= performance.now()
      return
    }
    const start = performance.now()
    try { socket.send(bytes) } catch { error(new Error('Не удалось отправить кадр камеры')); return }
    this.stages.send_ms += performance.now() - start
    this.blockedAt = null
    this.awaitingSince ??= start
    timing.sent(++stats.frames_sent, capturedAt)
    stats.bytes_sent += size
    stats.buffered_amount_max = Math.max(stats.buffered_amount_max, socket.bufferedAmount)
    if (this.stalled) { this.stalled = false; this.warn() }
    this.restarts = 0
  }

  private scheduleFallback() {
    clearInterval(this.timer)
    this.timer = setInterval(() => {
      this.options.tick(this.busyAt !== null)
      if (this.busyAt === null) void this.captureVideo()
    }, 1000 / this.options.fps)
  }

  private async captureVideo() {
    const { source: { video }, stats, error } = this.options
    if (!this.valid()) return
    if (video.paused || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      stats.skipped_video_not_ready++
      return
    }
    const frames = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0
    this.lastRead = performance.now()
    this.source.received++
    if (video.currentTime === this.previousTime || (frames > 0 && frames === this.previousFrame)) {
      this.source.duplicate++
      return
    }
    this.previousTime = video.currentTime
    this.previousFrame = frames
    this.lastProgress = this.lastRead
    this.source.media_ms = video.currentTime * 1000
    this.source.selected++
    const controller = new AbortController()
    this.captureAbort = controller
    this.busyAt = this.lastRead
    this.options.started()
    const before = stats.frames_sent
    try {
      await this.options.fallbackCapture(controller.signal, this.stages)
      if (controller.signal.aborted) return
      if (stats.frames_sent > before) {
        this.awaitingSince ??= this.lastRead
        this.blockedAt = null
        this.stalled = false
        this.restarts = 0
        this.warn()
      } else if (this.options.socket.bufferedAmount) this.blockedAt ??= this.lastRead
    } catch (reason) {
      if (!controller.signal.aborted) error(reason instanceof Error ? reason : new Error('Ошибка камеры'))
    } finally {
      if (!controller.signal.aborted) this.busyAt = null
    }
  }

  report(final: boolean, latency: ReturnType<CameraFrameTiming['report']>) {
    const now = performance.now()
    this.account(now)
    const { stats, source: { track, video } } = this.options
    const totals = { ...this.stages, ...this.lifecycle, ...sourceCounts(),
      response_age_ms: latency.response_age_ms, send_to_result_ms: latency.send_to_result_ms,
      render_age_ms: latency.render_age_ms, discarded_by_age: latency.discarded_by_age,
      stale_jpeg: this.source.stale_jpeg, encode_errors: stats.encode_errors,
      sent: stats.frames_sent, responses: latency.responses_received, late: latency.late_responses,
      rendered: latency.fresh_renders, before_queue: stats.skipped_queue_before_encode,
      after_queue: stats.skipped_queue_after_encode }
    for (const key of Object.keys(this.previousSample) as (keyof ReturnType<typeof sourceCounts>)[]) {
      totals[key] = this.source[key]
    }
    const window: Record<string, number> = { duration_ms: now - this.lastReport, expected: this.expected }
    for (const [key, value] of Object.entries(totals)) window[key] = value - (this.previous[key] ?? 0)
    this.previous = totals
    this.lastReport = now
    this.expected = 0
    if (!final && window.duration_ms >= 5000) {
      const slow = window.sent < Math.floor(window.expected * 0.95)
      if (slow) this.source.slow_windows++
      if (slow !== this.slow) { this.slow = slow; this.warn() }
    }
    return { window, stages: this.stages,
      lifecycle: { ...this.lifecycle, ...this.options.recovery, visible: this.visible, focused: this.focused, frozen: this.frozen },
      source: { ...this.source, fallback: this.fallback, worker: !!this.worker, window_processor: !!this.processor, worker_starts: this.launches,
        live: track.readyState === 'live', muted: track.muted, paused: video.paused, encoding: this.busyAt !== null,
        read_age_ms: Math.max(0, now - this.lastRead), progress_age_ms: Math.max(0, now - this.lastProgress) } }
  }
}

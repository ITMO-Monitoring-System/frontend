import { CameraTrack } from './cameraTrack.ts'
import type { CameraSource, CameraStages } from './cameraTrack.ts'
import { JPEG_QUEUE_BUDGET, MAX_FRAME_AGE_MS } from './cameraFrames.ts'
export { canQueueJpeg, JPEG_QUEUE_BUDGET, JPEG_SINGLE_FRAME_LIMIT } from './cameraFrames.ts'

export type CameraStreamState = 'idle' | 'connecting' | 'sending' | 'error'

export const CAMERA_STREAM_CONNECT_TIMEOUT_MS = 10_000
export const CAMERA_SENDER_STATS_INTERVAL_MS = 10_000
const CAMERA_SOURCE_LOSS_TIMEOUT_MS = 3_000

export type CameraFrameResult = {
  sequence: number
  capturedAt: number
  markRendered: () => void
  markDiscardedByAge: () => void
}

// All times use the browser's monotonic clock; no clock synchronization is needed.
export class CameraFrameTiming {
  private pending = new Map<number, { capturedAt: number; sentAt: number }>()
  private transport: number[] = []
  private elapsed = { response_age_ms: 0, send_to_result_ms: 0, render_age_ms: 0 }
  private late = 0
  private rendered = 0
  private generation = 0
  private waiting = new Map<'visible' | 'focus' | 'resume', number>()

  private recovery = { visible: null as number | null, focus: null as number | null, resume: null as number | null }

  private results: number[] = []
  private renders: number[] = []
  private responsesReceived = 0
  private discardedByAge = 0
  private expired = 0
  private active = true
  private readonly limit = 256

  // Only unfinished return measurements may cross a transport reconnect.
  // Never reuse JPEG sequence numbers, pending responses or render callbacks.
  inheritReturns(previous: CameraFrameTiming) {
    this.waiting = new Map(previous.waiting)
  }

  returned(kind: 'visible' | 'focus' | 'resume') {
    this.waiting.set(kind, performance.now())
    this.recovery[kind] = null
  }

  sent(sequence: number, capturedAt: number): void {
    this.expire()
    while (this.pending.size >= this.limit) {
      this.pending.delete(this.pending.keys().next().value!)
      this.expired++
    }
    this.pending.set(sequence, { capturedAt, sentAt: performance.now() })
  }

  result(sequence: number): CameraFrameResult | undefined {
    this.expire()
    const pending = this.pending.get(sequence)
    if (!pending) return
    const { capturedAt, sentAt } = pending
    const now = performance.now()
    const generation = this.generation
    this.elapsed.response_age_ms += now - capturedAt
    this.elapsed.send_to_result_ms += now - sentAt
    this.sample(this.transport, now - sentAt)
    if (now - capturedAt >= MAX_FRAME_AGE_MS) this.late++
    else for (const [kind, start] of this.waiting) {
      if (capturedAt >= start) {
        this.recovery[kind] = now - start
        this.waiting.delete(kind)
      }
    }
    this.pending.delete(sequence)
    this.responsesReceived++
    this.sample(this.results, now - capturedAt)
    let recorded = false
    const record = (update: () => void) => {
      if (!this.active || generation !== this.generation || recorded) return
      recorded = true
      update()
    }
    return {
      sequence, capturedAt,
      markRendered: () => record(() => {
        this.rendered++
        const age = performance.now() - capturedAt
        this.elapsed.render_age_ms += age
        this.sample(this.renders, age)
      }),
      markDiscardedByAge: () => record(() => { this.discardedByAge++ }),
    }
  }

  flush(): void {
    this.generation++
    this.expired += this.pending.size
    this.pending.clear()
  }

  reset(): void { this.active = false; this.pending.clear() }

  report() {
    this.expire()
    const percentiles = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b)
      const at = (p: number) => sorted.length ? sorted[Math.ceil(sorted.length * p) - 1] : null
      return { samples: sorted.length, p50_ms: at(0.5), p95_ms: at(0.95), p99_ms: at(0.99) }
    }
    return { ...this.elapsed, result: percentiles(this.results), overlay: percentiles(this.renders),
      transport: percentiles(this.transport), late_responses: this.late, fresh_renders: this.rendered,
      first_fresh_visible_ms: this.recovery.visible, first_fresh_focus_ms: this.recovery.focus,
      first_fresh_resume_ms: this.recovery.resume,
      responses_received: this.responsesReceived, discarded_by_age: this.discardedByAge,
      frames_without_response: this.expired + this.pending.size,
      pending_results: this.pending.size, expired_results: this.expired }
  }

  private expire(): void {
    const now = performance.now()
    for (const [sequence, { capturedAt }] of this.pending) {
      if (now - capturedAt < 10_000) break
      this.pending.delete(sequence)
      this.expired++
    }
  }

  private sample(values: number[], value: number): void {
    values.push(value)
    if (values.length > 1024) values.shift()
  }
}

export type CameraCaptureStats = {
  capture_calls: number
  skipped_no_video: number
  skipped_video_not_ready: number
  skipped_source_changed: number
  skipped_socket_before_encode: number
  skipped_socket_after_encode: number
  skipped_queue_before_encode: number
  skipped_queue_after_encode: number
  skipped_aborted: number
  encode_attempts: number
  encode_completed: number
  encode_errors: number
  jpeg_empty: number
  jpeg_encoded: number
  jpeg_bytes_total: number
  jpeg_bytes_last: number
  jpeg_bytes_max: number
  encode_ms_total: number
  encode_ms_max: number
  frames_sent: number
  bytes_sent: number
  buffered_amount_max: number
  video_frame_callback_supported: boolean
  video_frame_callbacks: number
  video_frames_presented: number
  video_first_frame_at_ms: number | null
  video_last_frame_at_ms: number | null
}

function captureStats(): CameraCaptureStats {
  return {
    capture_calls: 0, skipped_no_video: 0, skipped_video_not_ready: 0, skipped_source_changed: 0,
    skipped_socket_before_encode: 0, skipped_socket_after_encode: 0,
    skipped_queue_before_encode: 0, skipped_queue_after_encode: 0, skipped_aborted: 0,
    encode_attempts: 0, encode_completed: 0, encode_errors: 0, jpeg_empty: 0,
    jpeg_encoded: 0, jpeg_bytes_total: 0, jpeg_bytes_last: 0, jpeg_bytes_max: 0,
    encode_ms_total: 0, encode_ms_max: 0, frames_sent: 0, bytes_sent: 0,
    buffered_amount_max: 0, video_frame_callback_supported: false,
    video_frame_callbacks: 0, video_frames_presented: 0,
    video_first_frame_at_ms: null, video_last_frame_at_ms: null,
  }
}

type StreamOptions = {
  prepare: () => Promise<void>
  getUrl: () => string
  getSourceState?: () => 'current' | 'replacement' | 'missing'
  getSource?: () => CameraSource | undefined
  onWarning?: (message: string) => void
  capture: (socket: WebSocket, signal: AbortSignal, stats: CameraCaptureStats, timing: CameraFrameTiming, stages?: CameraStages) => Promise<void>
  onMessage: (event: MessageEvent, frame?: CameraFrameResult) => void
  onStateChange: (state: CameraStreamState) => void
  onError: (message: string) => void
  createSocket?: (url: string) => WebSocket
  connectTimeoutMs?: number
  reconnectDelayMs?: number
}

type StreamSession = {
  url: string | null
  socket: WebSocket | null
  driver?: CameraTrack
  abort: AbortController
  interval: ReturnType<typeof setInterval> | null
  statsInterval: ReturnType<typeof setInterval> | null
  sourceLossTimer: ReturnType<typeof setTimeout> | null
  openedAt: number | null
  reportSeq: number
  scheduler: {
    ticks: number
    initial_capture_requests: number
    skipped_capture_busy: number
    skipped_socket_unavailable: number
    capture_started: number
    stats_send_errors: number
  }
  captureStats: CameraCaptureStats
  timing: CameraFrameTiming
  capturing: boolean
  detach: () => void
  serverError: string
}

const cancelled = () => new DOMException('Подключение видеопотока отменено', 'AbortError')

export const isCameraStreamCancelled = (error: unknown) =>
  error instanceof Error && error.name === 'AbortError'

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      reject(cancelled())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function describeClose(event: CloseEvent, serverError: string): string {
  const detail = event.reason || (event.code === 1008 ? serverError : '')
  return `Видеосоединение закрыто сервером (код ${event.code})${detail ? `: ${detail}` : ''}`
}

class SocketClosed extends Error {
  readonly recoverable: boolean

  constructor(event: CloseEvent, serverError: string) {
    super(describeClose(event, serverError))
    this.recoverable = event.code !== 1000 && event.code !== 1008
  }
}

function serverErrorFromMessage(event: MessageEvent): string {
  if (typeof event.data !== 'string') return ''
  try {
    const data = JSON.parse(event.data)
    if (data?.type !== 'error' || typeof data.error !== 'string') return ''
    if (data.error === 'lecture_not_started') return 'Лекция не запущена в сервисе обработки кадров'
    if (data.error === 'lecture_id_required') return 'Не указан номер лекции'
    return data.error
  } catch {
    return ''
  }
}

// Socket ownership, pending starts and capture timers share one cancellable session.
// In particular, an old close/encode callback cannot affect a subsequent start.
export class CameraStream {
  private options: StreamOptions
  private session: StreamSession | null = null
  private pending: Promise<void> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private state: CameraStreamState = 'idle'
  private fps = 5
  private retriedReceiver = false
  private recovery = { reconnects: 0, run_freezes: 0, run_resumes: 0, run_frozen_ms: 0 }
  private previousTiming?: CameraFrameTiming

  constructor(options: StreamOptions) {
    this.options = options
  }

  isRunning(): boolean {
    return this.state === 'sending'
  }

  setFps(fps: number): void {
    const next = Math.max(1, Math.min(15, Math.round(fps)))
    if (next === this.fps) return
    this.fps = next
    if (this.session?.driver) this.session.driver.setFps(next)
    else if (this.session && this.isRunning()) this.schedule(this.session)
  }

  start(): Promise<void> {
    this.clearReconnectTimer()
    return this.connect()
  }

  private connect(recoverUrl?: string): Promise<void> {
    if (this.pending) return this.pending
    if (this.isRunning()) return Promise.resolve()

    const session: StreamSession = {
      url: null,
      socket: null,
      abort: new AbortController(),
      interval: null,
      statsInterval: null,
      sourceLossTimer: null,
      openedAt: null,
      reportSeq: 0,
      scheduler: { ticks: 0, initial_capture_requests: 0, skipped_capture_busy: 0,
        skipped_socket_unavailable: 0, capture_started: 0, stats_send_errors: 0 },
      captureStats: captureStats(),
      timing: new CameraFrameTiming(),
      capturing: false,
      detach: () => {},
      serverError: '',
    }
    if (recoverUrl === undefined) {
      this.recovery = { reconnects: 0, run_freezes: 0, run_resumes: 0, run_frozen_ms: 0 }
      this.retriedReceiver = false
    } else if (this.previousTiming) {
      session.timing.inheritReturns(this.previousTiming)
    }
    this.previousTiming = undefined
    this.session = session
    this.setState('connecting')
    const pending = Promise.resolve().then(() => this.open(session, recoverUrl))
    this.pending = pending
    const clearPending = () => {
      if (this.pending === pending) this.pending = null
    }
    void pending.then(clearPending, clearPending)
    return pending
  }

  stop(): void {
    this.disconnect()
    this.previousTiming = undefined
    this.retriedReceiver = false
    this.setState('idle')
  }

  restartForSourceChange(): void {
    const url = this.session?.url
    if (!url || !this.isRunning()) return
    this.disconnect()
    this.setState('connecting')
    void this.connect(url).catch(() => { /* The connection reports terminal errors. */ })
  }

  private disconnect(): void {
    this.clearReconnectTimer()
    const session = this.session
    this.session = null
    this.pending = null
    if (session) this.release(session)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private setState(state: CameraStreamState): void {
    if (state === this.state) return
    this.state = state
    this.options.onStateChange(state)
  }

  private assertCurrent(session: StreamSession): void {
    if (this.session !== session || session.abort.signal.aborted) throw cancelled()
  }

  private async open(session: StreamSession, recoverUrl?: string): Promise<void> {
    try {
      this.assertCurrent(session)
      if (recoverUrl !== undefined && recoverUrl !== this.options.getUrl()) {
        this.stop()
        return
      }
      // Recovery reuses the already authorized source. It must not prompt again.
      if (recoverUrl !== undefined && this.options.getSource && !this.options.getSource()) {
        this.fail(session, new Error('Камера отключилась. Проверьте источник.'))
        return
      }
      if (recoverUrl === undefined || !this.options.getSource) await withAbort(Promise.resolve().then(() => {
        this.assertCurrent(session)
        return this.options.prepare()
      }), session.abort.signal)
      this.assertCurrent(session)

      const url = this.options.getUrl()
      if (recoverUrl !== undefined && recoverUrl !== url) {
        this.stop()
        return
      }
      session.url = url
      const socket = (this.options.createSocket ?? (address => new WebSocket(address)))(url)
      session.socket = socket
      socket.binaryType = 'arraybuffer'
      const onMessage = (event: MessageEvent) => {
        if (this.session !== session) return
        session.serverError = serverErrorFromMessage(event) || session.serverError
        let frame: CameraFrameResult | undefined
        try {
          const payload = JSON.parse(event.data)
          if (payload?.type === 'faces') {
            if (Number.isSafeInteger(payload.input_sequence)) frame = session.timing.result(payload.input_sequence)
            if (frame || (!('input_sequence' in payload) && Array.isArray(payload.faces))) {
              this.retriedReceiver = false
              session.driver?.response()
            }
          }
        } catch { /* Binary/legacy messages have no timing correlation. */ }
        this.options.onMessage(event, frame)
      }
      const onClose = (event: CloseEvent) => {
        const error = new SocketClosed(event, session.serverError)
        if (this.isRunning()) this.fail(session, error, error.recoverable)
      }
      const onError = () => {
        if (this.isRunning()) this.fail(session, new Error('Ошибка WebSocket видеопотока'), true)
      }
      socket.addEventListener('message', onMessage)
      socket.addEventListener('close', onClose)
      socket.addEventListener('error', onError)
      session.detach = () => {
        socket.removeEventListener('message', onMessage)
        socket.removeEventListener('close', onClose)
        socket.removeEventListener('error', onError)
      }

      await this.waitForOpen(session, socket)
      this.assertCurrent(session)
      if (recoverUrl !== undefined) this.recovery.reconnects++
      this.setState('sending')
      this.assertCurrent(session)
      session.statsInterval = setInterval(() => this.sendStats(session), CAMERA_SENDER_STATS_INTERVAL_MS)
      if (this.options.getSource && typeof globalThis.document?.addEventListener === 'function') {
        const source = this.options.getSource()
        if (!source) throw new Error('Камера отключилась до начала отправки')
        session.driver = new CameraTrack({
          fallbackCapture: (signal, stages) => this.options.capture(socket, signal, session.captureStats, session.timing, stages),
          recovery: this.recovery, source, socket, fps: this.fps, stats: session.captureStats, timing: session.timing,
          signal: session.abort.signal,
          valid: () => this.session === session && this.checkSource(session),
          error: error => this.fail(session, error),
          reconnect: () => {
            if (this.retriedReceiver || this.options.reconnectDelayMs === undefined) return
            this.retriedReceiver = true
            this.fail(session, new Error('Нет ответа видеосервиса'), true)
          },
          warning: message => this.options.onWarning?.(message),
          tick: busy => {
            session.scheduler.ticks++
            if (busy) session.scheduler.skipped_capture_busy++
          },
          started: () => { session.scheduler.capture_started++ },
        })
        session.driver.start()
      } else this.schedule(session, true)
    } catch (error) {
      if (this.session === session) {
        this.fail(session, error, recoverUrl !== undefined && (!(error instanceof SocketClosed) || error.recoverable))
      }
      throw error
    }
  }

  private waitForOpen(session: StreamSession, socket: WebSocket): Promise<void> {
    return new Promise((resolve, reject) => {
      const signal = session.abort.signal
      const timeoutMs = this.options.connectTimeoutMs ?? CAMERA_STREAM_CONNECT_TIMEOUT_MS
      const finish = (error?: Error) => {
        clearTimeout(timeout)
        socket.removeEventListener('open', onOpen)
        socket.removeEventListener('error', onError)
        socket.removeEventListener('close', onClose)
        signal.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else { session.openedAt = performance.now(); resolve() }
      }
      const onOpen = () => finish()
      const onError = () => finish(new Error('Не удалось открыть WebSocket видеопотока: ошибка соединения'))
      const onClose = (event: CloseEvent) => finish(new SocketClosed(event, session.serverError))
      const onAbort = () => finish(cancelled())
      const timeout = setTimeout(() => finish(new Error(
        `Сервер не открыл видеосоединение за ${timeoutMs / 1000} секунд`,
      )), timeoutMs)
      socket.addEventListener('open', onOpen)
      socket.addEventListener('error', onError)
      socket.addEventListener('close', onClose)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
      else if (socket.readyState === 1) onOpen()
      else if (socket.readyState !== 0) finish(new Error('Видеосоединение закрыто до начала отправки'))
    })
  }

  private schedule(session: StreamSession, immediately = false): void {
    if (session.interval !== null) clearInterval(session.interval)
    const tick = (fromTimer = true) => {
      if (this.session !== session || !this.isRunning()) return
      if (fromTimer) session.scheduler.ticks++
      else session.scheduler.initial_capture_requests++
      if (!this.checkSource(session)) { session.captureStats.skipped_source_changed++; return }
      if (session.capturing) { session.scheduler.skipped_capture_busy++; return }
      const socket = session.socket
      if (!socket || socket.readyState !== 1) { session.scheduler.skipped_socket_unavailable++; return }
      session.capturing = true
      session.scheduler.capture_started++
      void Promise.resolve().then(() => {
        this.assertCurrent(session)
        return this.options.capture(socket, session.abort.signal, session.captureStats, session.timing)
      }).catch(error => this.fail(session, error)).finally(() => { session.capturing = false })
    }
    session.interval = setInterval(tick, Math.round(1000 / this.fps))
    if (immediately) tick(false)
  }

  private checkSource(session: StreamSession, deadlineReached = false): boolean {
    const source = this.options.getSourceState?.()
    if (source !== 'missing') {
      this.clearSourceLossTimer(session)
      if (source !== 'replacement') return true
      // The new camera needs its own input sequence and server-side tracker.
      this.restartForSourceChange()
    } else if (deadlineReached) {
      this.fail(session, new Error('Камера отключилась. Подключите камеру и повторите запуск видео.'))
    } else if (session.sourceLossTimer === null) {
      const timer = setTimeout(() => {
        if (this.session !== session || session.sourceLossTimer !== timer) return
        session.sourceLossTimer = null
        this.checkSource(session, true)
      }, CAMERA_SOURCE_LOSS_TIMEOUT_MS)
      session.sourceLossTimer = timer
    }
    return false
  }

  private clearSourceLossTimer(session: StreamSession): void {
    if (session.sourceLossTimer !== null) clearTimeout(session.sourceLossTimer)
    session.sourceLossTimer = null
  }

  private sendStats(session: StreamSession, final = false): void {
    const socket = session.socket
    if ((!final && this.session !== session) || (!final && session.abort.signal.aborted) ||
        session.openedAt === null || !socket || socket.readyState !== 1) return
    const now = performance.now()
    const stats = session.captureStats
    stats.buffered_amount_max = Math.max(stats.buffered_amount_max, socket.bufferedAmount || 0)
    const videoElapsed = stats.video_first_frame_at_ms === null ? 0 : now - stats.video_first_frame_at_ms
    // A receiver that never drains must not accumulate text reports either.
    if (!final && socket.bufferedAmount >= JPEG_QUEUE_BUDGET) {
      session.scheduler.stats_send_errors++
      return
    }
    const latency = session.timing.report()
    const driver = session.driver?.report(final, latency)
    const report = {
      ...driver, final_window: final,
      type: 'camera_sender_stats', schema_version: driver ? 3 : 2, report_seq: session.reportSeq + 1,
      uptime_ms: now - session.openedAt, selected_fps: this.fps,
      scheduler: { ...session.scheduler, capture_in_progress: driver?.source.encoding ?? session.capturing },
      latency,
      capture: { ...stats,
        video_observation_ms: videoElapsed,
        video_fps: videoElapsed > 0 ? stats.video_frames_presented * 1000 / videoElapsed : null,
        video_last_frame_age_ms: stats.video_last_frame_at_ms === null ? null : now - stats.video_last_frame_at_ms,
      },
    }
    try {
      socket.send(JSON.stringify(report))
      session.reportSeq++
      stats.buffered_amount_max = Math.max(stats.buffered_amount_max, socket.bufferedAmount || 0)
    }
    catch { session.scheduler.stats_send_errors++ }
  }

  private fail(session: StreamSession, error: unknown, recover = false): void {
    if (this.session !== session) return
    this.session = null
    this.release(session)
    const url = session.url
    const delay = this.options.reconnectDelayMs
    if (recover && url !== null && delay !== undefined) {
      this.previousTiming = session.timing
      this.setState('connecting')
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        void this.connect(url).catch(() => { /* The connection reports terminal errors. */ })
      }, delay)
      return
    }
    this.setState('error')
    this.options.onError(error instanceof Error ? error.message : String(error))
  }

  private release(session: StreamSession): void {
    if (session.interval !== null) clearInterval(session.interval)
    if (session.statsInterval !== null) clearInterval(session.statsInterval)
    this.clearSourceLossTimer(session)
    session.detach()
    session.abort.abort()
    if (session.driver) {
      this.sendStats(session, true)
      this.options.onWarning?.('')
    }
    session.timing.reset()
    const socket = session.socket
    if (socket && socket.readyState < 2) {
      try { socket.close(1000) } catch { /* The transport may already be closing. */ }
    }
  }
}

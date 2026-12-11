import { useEffect, useRef, useState, useCallback, useImperativeHandle, forwardRef } from 'react'
import useCamera, { FULL_HD_HEIGHT, FULL_HD_WIDTH } from '../hooks/useCamera'
import { CameraStream, canQueueJpeg, JPEG_QUEUE_BUDGET, JPEG_SINGLE_FRAME_LIMIT, isCameraStreamCancelled } from '../services/cameraStream'
import type { CameraCaptureStats, CameraFrameTiming, CameraStreamState } from '../services/cameraStream'

export type CameraSenderHandle = {
  prepare: (preferredLabel?: string) => Promise<void>
  start: () => Promise<void>
  stop: () => void
  isRunning: () => boolean
}

export type FaceTrack = { id: number; bbox: [number, number, number, number] }

type Props = {
  getLectureId: () => number | null
  getRunId?: () => string | null
  frameWsBase?: string
  initialFps?: number
  onServerEvent?: (event: Record<string, unknown>) => void
  onLocalDetections?: (faces: [number, number, number, number][], frameWh: [number, number], timestamp: number | null, tracks?: FaceTrack[], markRendered?: () => void) => void
  onStream?: (stream: MediaStream | null) => void
  onStateChange?: (state: CameraStreamState) => void
  onDeviceSelect?: () => void
  active?: boolean
  showControls?: boolean
  disabled?: boolean
}

const DEFAULT_WS = (import.meta.env.VITE_WS_BASE?.trim() || (() => {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}/tracking`
})()).replace(/\/$/, '')

const CameraSender = forwardRef<CameraSenderHandle, Props>(function CameraSender({
  getLectureId,
  getRunId,
  frameWsBase = DEFAULT_WS,
  initialFps = 5,
  onServerEvent,
  onLocalDetections,
  onStream,
  onStateChange,
  onDeviceSelect,
  active,
  showControls = true,
  disabled = false,
}, ref) {
  const {
    videoRef, devices, activeDeviceId, setActiveDeviceId, cameraMode,
    openDevice, closeStream, ensurePermissionAndList,
    error: cameraError, getCurrentStream,
  } = useCamera()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const measuredSessionsRef = useRef(new WeakSet<AbortSignal>())
  const mountedRef = useRef(false)
  const [connectionState, setConnectionState] = useState<CameraStreamState>('idle')
  const [fps, setFps] = useState(initialFps)
  const [localError, setLocalError] = useState('')
  const running = connectionState === 'sending'
  const connecting = connectionState === 'connecting'

  const prepareCamera = useCallback(async (preferredLabel?: string) => {
    let deviceId = activeDeviceId || devices[0]?.deviceId
    if (preferredLabel) {
      const available = await navigator.mediaDevices?.enumerateDevices().catch(() => devices)
      const matching = (available ?? devices).filter(
        device => device.kind === 'videoinput' && device.label.trim() === preferredLabel
      )
      if (matching.length !== 1 || !matching[0].deviceId) {
        throw new Error(`Не удалось однозначно найти камеру «${preferredLabel}». Выберите камеру в списке и повторите запуск.`)
      }
      deviceId = matching[0].deviceId
    }
    if (!deviceId) throw new Error('Нет доступных камер')
    await openDevice(deviceId)
    if (deviceId !== activeDeviceId) setActiveDeviceId(deviceId)
    setLocalError('')
  }, [activeDeviceId, devices, openDevice, setActiveDeviceId])

  const captureFrame = useCallback(async (socket: WebSocket, signal: AbortSignal, stats: CameraCaptureStats, timing: CameraFrameTiming) => {
    stats.capture_calls++
    const video = videoRef.current
    if (signal.aborted) { stats.skipped_aborted++; return }
    if (!video) { stats.skipped_no_video++; return }
    const stream = getCurrentStream()
    const track = stream?.getVideoTracks()[0]
    const settings = track?.getSettings() as
      (MediaTrackSettings & { resizeMode?: string }) | undefined
    if (
      !stream?.active || track?.readyState !== 'live' || video.srcObject !== stream ||
      settings?.width !== FULL_HD_WIDTH || settings.height !== FULL_HD_HEIGHT ||
      settings.resizeMode !== 'none' ||
      video.videoWidth !== FULL_HD_WIDTH || video.videoHeight !== FULL_HD_HEIGHT
    ) throw new Error('Поток камеры перестал выдавать Full HD 1920×1080 без масштабирования')
    if (!measuredSessionsRef.current.has(signal)) {
      measuredSessionsRef.current.add(signal)
      stats.video_frame_callback_supported = typeof video.requestVideoFrameCallback === 'function'
      if (stats.video_frame_callback_supported) {
        let callbackId = 0
        let firstPresented: number | null = null
        const observeFrame = (now: number, metadata: VideoFrameCallbackMetadata) => {
          if (signal.aborted) return
          firstPresented ??= metadata.presentedFrames
          stats.video_frame_callbacks++
          stats.video_first_frame_at_ms ??= now
          stats.video_last_frame_at_ms = now
          stats.video_frames_presented = Math.max(0, metadata.presentedFrames - firstPresented)
          callbackId = video.requestVideoFrameCallback(observeFrame)
        }
        callbackId = video.requestVideoFrameCallback(observeFrame)
        signal.addEventListener('abort', () => video.cancelVideoFrameCallback?.(callbackId), { once: true })
      }
    }
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) { stats.skipped_video_not_ready++; return }
    stats.buffered_amount_max = Math.max(stats.buffered_amount_max, socket.bufferedAmount)
    if (socket.readyState !== WebSocket.OPEN) { stats.skipped_socket_before_encode++; return }
    if (!canQueueJpeg(socket.bufferedAmount, Math.min(stats.jpeg_bytes_last || JPEG_QUEUE_BUDGET, JPEG_SINGLE_FRAME_LIMIT))) { stats.skipped_queue_before_encode++; return }

    const canvas = canvasRef.current ?? document.createElement('canvas')
    canvasRef.current = canvas
    if (canvas.width !== video.videoWidth) canvas.width = video.videoWidth
    if (canvas.height !== video.videoHeight) canvas.height = video.videoHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Не удалось подготовить изображение камеры')
    let bytes: ArrayBuffer
    const capturedAt = performance.now()
    const encodeStarted = capturedAt
    stats.encode_attempts++
    try {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85))
      if (!blob) { stats.jpeg_empty++; return }
      stats.jpeg_encoded++
      stats.jpeg_bytes_total += blob.size
      stats.jpeg_bytes_last = blob.size
      stats.jpeg_bytes_max = Math.max(stats.jpeg_bytes_max, blob.size)
      if (signal.aborted) { stats.skipped_aborted++; return }
      bytes = await blob.arrayBuffer()
      stats.encode_completed++
    } catch (error) {
      stats.encode_errors++
      throw error
    } finally {
      const elapsed = performance.now() - encodeStarted
      stats.encode_ms_total += elapsed
      stats.encode_ms_max = Math.max(stats.encode_ms_max, elapsed)
    }
    // This socket belongs to this capture. Never send an old JPEG to a new lecture.
    if (signal.aborted) { stats.skipped_aborted++; return }
    stats.buffered_amount_max = Math.max(stats.buffered_amount_max, socket.bufferedAmount)
    if (socket.readyState !== WebSocket.OPEN) { stats.skipped_socket_after_encode++; return }
    if (!canQueueJpeg(socket.bufferedAmount, bytes.byteLength)) { stats.skipped_queue_after_encode++; return }
    socket.send(bytes)
    stats.frames_sent++
    timing.sent(stats.frames_sent, capturedAt)
    stats.bytes_sent += bytes.byteLength
    stats.buffered_amount_max = Math.max(stats.buffered_amount_max, socket.bufferedAmount)
  }, [getCurrentStream, videoRef])

  const callbacksRef = useRef({
    prepareCamera, captureFrame, getLectureId, getRunId, frameWsBase,
    onServerEvent, onLocalDetections, onStream, onStateChange,
  })
  callbacksRef.current = {
    prepareCamera, captureFrame, getLectureId, getRunId, frameWsBase,
    onServerEvent, onLocalDetections, onStream, onStateChange,
  }

  const [controller] = useState(() => new CameraStream({
    reconnectDelayMs: getRunId ? 1000 : undefined,
    prepare: () => callbacksRef.current.prepareCamera(),
    getUrl: () => {
      const lectureId = callbacksRef.current.getLectureId()
      if (!lectureId) throw new Error('Не выбрана лекция')
      const base = callbacksRef.current.frameWsBase.replace(/\/$/, '')
      const params = new URLSearchParams({ lecture_id: String(lectureId) })
      const runId = callbacksRef.current.getRunId?.()
      if (runId) params.set('run_id', runId)
      return `${base}/ws/stream?${params}`
    },
    capture: (socket, signal, stats, timing) => callbacksRef.current.captureFrame(socket, signal, stats, timing),
    onMessage: (event, markRendered) => {
      if (typeof event.data !== 'string') return
      try {
        const parsed = JSON.parse(event.data)
        if (parsed?.type === 'faces' && Array.isArray(parsed.faces)) {
          const frameWh: [number, number] = Array.isArray(parsed.frame_wh) ? parsed.frame_wh : [0, 0]
          const tracks: FaceTrack[] | undefined = Array.isArray(parsed.tracks)
            ? parsed.tracks.filter((value: unknown): value is FaceTrack => {
              if (!value || typeof value !== 'object') return false
              const track = value as Partial<FaceTrack>
              return Number.isSafeInteger(track.id) && Number(track.id) > 0 &&
                Array.isArray(track.bbox) && track.bbox.length === 4 &&
                track.bbox.every(Number.isFinite) && track.bbox[2] > 0 && track.bbox[3] > 0
            })
            : undefined
          callbacksRef.current.onLocalDetections?.(
            parsed.faces, frameWh, Number.isFinite(parsed.ts) ? parsed.ts : null, tracks, markRendered,
          )
        } else if (parsed && typeof parsed === 'object') {
          callbacksRef.current.onServerEvent?.(parsed)
        }
      } catch { /* Ignore messages outside the camera protocol. */ }
    },
    onStateChange: state => {
      if (!mountedRef.current) return
      setConnectionState(state)
      if (state === 'sending') callbacksRef.current.onStream?.(getCurrentStream())
      callbacksRef.current.onStateChange?.(state)
    },
    onError: message => {
      if (mountedRef.current) setLocalError(message)
    },
  }))

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      controller.stop()
      closeStream()
    }
  }, [controller, closeStream])

  useEffect(() => {
    callbacksRef.current.onStream?.(cameraMode ? getCurrentStream() : null)
    return () => callbacksRef.current.onStream?.(null)
  }, [cameraMode, getCurrentStream])

  useEffect(() => { controller.setFps(fps) }, [controller, fps])

  useEffect(() => {
    if (active === undefined) return
    if (active) void controller.start().catch(() => { /* Controller reports connection errors. */ })
    else controller.stop()
  }, [active, controller])

  useImperativeHandle(ref, () => ({
    prepare: prepareCamera,
    start: () => { setLocalError(''); return controller.start() },
    stop: () => controller.stop(),
    isRunning: () => controller.isRunning(),
  }), [controller, prepareCamera])

  const handleDeviceChange = (deviceId: string) => {
    onDeviceSelect?.()
    if (deviceId) setActiveDeviceId(deviceId)
    else closeStream()
    setLocalError('')
  }

  const handleStartClick = async () => {
    setLocalError('')
    try { await controller.start() } catch (error) {
      if (!isCameraStreamCancelled(error)) setLocalError(error instanceof Error ? error.message : String(error))
    }
  }

  const handleStopClick = () => { controller.stop(); setLocalError('') }

  const handleRequestPermission = async () => {
    try {
      const available = await ensurePermissionAndList()
      const deviceId = available.find(device => device.deviceId === activeDeviceId)?.deviceId || available[0]?.deviceId
      if (deviceId) await openDevice(deviceId)
      setLocalError('')
    } catch (error) {
      setLocalError(`Ошибка камеры: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const displayError = localError || cameraError

  return (
    <div style={{ padding: 8, borderRadius: 8, background: '#fff', boxShadow: '0 6px 18px rgba(0,0,0,0.06)' }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontSize: 12, color: '#374151' }}>Камера браузера</div>
          <select
            value={activeDeviceId}
            onChange={(e) => handleDeviceChange(e.target.value)}
            disabled={running || connecting || disabled}
          >
            <option value="">-- по умолчанию --</option>
            {devices.map(device => (
              <option key={device.deviceId} value={device.deviceId}>
                {device.label || `Камера ${device.deviceId.substring(0, 8)}`}
              </option>
            ))}
          </select>
        </div>

        <div>
          <div style={{ fontSize: 12, color: '#374151' }}>FPS</div>
          <input
            type="range"
            min={1}
            max={15}
            value={fps}
            onChange={(e) => setFps(Number(e.target.value))}
            disabled={connecting || disabled}
          />
          <div style={{ fontSize: 12 }}>{fps} fps</div>
        </div>

        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <button className="btn ghost" onClick={handleRequestPermission} disabled={running || connecting || disabled}>
            Обновить камеры
          </button>
          {showControls && (!running ? (
            <button className="btn" onClick={handleStartClick} disabled={!activeDeviceId || connecting || disabled}>
              {connecting ? 'Подключение…' : 'Начать отправку'}
            </button>
          ) : (
            <button className="btn" onClick={handleStopClick}>
              Остановить
            </button>
          ))}
        </div>
      </div>

      {/* Hidden video element for camera capture */}
      <video
        ref={videoRef}
        autoPlay
        muted
        playsInline
        style={{ width: 0, height: 0, position: 'absolute', opacity: 0 }}
      />

      {displayError && (
        <div style={{ marginTop: 8, fontSize: 12, color: '#dc2626' }}>
          {displayError}
        </div>
      )}

      {cameraMode && (
        <div style={{ marginTop: 4, fontSize: 11, color: '#374151' }}>
          Поток камеры: {cameraMode.width}×{cameraMode.height}
          {cameraMode.frameRate ? ` • ${cameraMode.frameRate} fps` : ''}
          {' • без масштабирования браузером'}
        </div>
      )}

      <div style={{ marginTop: 4, fontSize: 11, color: '#9ca3af' }}>
        {running ? `Отправка ${fps} fps` : connecting ? 'Подключение…' : 'Ожидание'}
        {cameraMode ? ' • камера готова' : ''}
        {running ? ' • WS подключён' : ''}
      </div>
    </div>
  )
})

export default CameraSender

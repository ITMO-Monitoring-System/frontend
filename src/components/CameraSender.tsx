import { useEffect, useRef, useState, useCallback, useImperativeHandle, forwardRef } from 'react'
import useCamera, { FULL_HD_HEIGHT, FULL_HD_WIDTH } from '../hooks/useCamera'
import { CameraStream, canQueueJpeg, JPEG_QUEUE_BUDGET, JPEG_SINGLE_FRAME_LIMIT, isCameraStreamCancelled } from '../services/cameraStream'
import type { CameraCaptureStats, CameraFrameResult, CameraFrameTiming, CameraStreamState } from '../services/cameraStream'
import type { CameraStages } from '../services/cameraTrack'

export type CameraSenderHandle = {
  prepare: (preferredLabel?: string) => Promise<void>
  start: () => Promise<void>
  stop: () => void
  isRunning: () => boolean
}

export type FaceTrack = { id: number; bbox: [number, number, number, number] }
export type CameraShift = { fromInputSequence: number; dx: number; dy: number }

type Props = {
  getLectureId: () => number | null
  getRunId?: () => string | null
  frameWsBase?: string
  initialFps?: number
  onServerEvent?: (event: Record<string, unknown>) => void
  onLocalDetections?: (
    faces: FaceTrack['bbox'][], frameWh: [number, number], timestamp: number | null,
    tracks?: FaceTrack[], frame?: CameraFrameResult, cameraShift?: CameraShift, cameraProjection?: CameraShift,
  ) => void
  onStream?: (stream: MediaStream | null) => void
  onStateChange?: (state: CameraStreamState) => void
  onDeviceSelect?: () => void
  active?: boolean
  showControls?: boolean
  autoPreview?: boolean
  disabled?: boolean
}

const DEFAULT_WS = (import.meta.env.VITE_WS_BASE?.trim() || (() => {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}/tracking`
})()).replace(/\/$/, '')

function readCameraShift(value: unknown, frame?: CameraFrameResult): CameraShift | undefined {
  if (!frame || frame.sequence <= 1 || !value || typeof value !== 'object') return
  const { from_input_sequence, dx, dy } = value as Record<string, unknown>
  if (from_input_sequence !== frame.sequence - 1 || typeof dx !== 'number' || typeof dy !== 'number') return
  if (!(Math.abs(dx) < 1 && Math.abs(dy) < 1) || (dx === 0 && dy === 0)) return
  return { fromInputSequence: from_input_sequence, dx, dy }
}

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
  autoPreview = true,
  disabled = false,
}, ref) {
  const {
    videoRef, devices, activeDeviceId, setActiveDeviceId, cameraMode,
    openDevice, closeStream, ensurePermissionAndList,
    error: cameraError, getCurrentStream,
  } = useCamera(autoPreview)
  const [warning, setWarning] = useState('')
  const socketSourceRef = useRef<MediaStream | null>(null)
  const mountedRef = useRef(false)
  const [connectionState, setConnectionState] = useState<CameraStreamState>('idle')
  const [fps, setFps] = useState(initialFps)
  const [localError, setLocalError] = useState('')
  const running = connectionState === 'sending'
  const connecting = connectionState === 'connecting'

  const preparation = useRef(0)
  const prepareCamera = useCallback(async (preferredLabel?: string) => {
    const generation = preparation.current
    let deviceId = activeDeviceId || devices[0]?.deviceId
    if (!deviceId) {
      const permitted = await ensurePermissionAndList()
      deviceId = permitted[0]?.deviceId
    }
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
    if (generation !== preparation.current) throw new Error('Открытие камеры отменено')
    await openDevice(deviceId)
    if (generation !== preparation.current) throw new Error('Открытие камеры отменено')
    if (deviceId !== activeDeviceId) setActiveDeviceId(deviceId)
    setLocalError('')
  }, [activeDeviceId, devices, ensurePermissionAndList, openDevice, setActiveDeviceId])

  // Compatibility path for browsers that cannot transfer track frames.
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const captureFrame = useCallback(async (socket: WebSocket, signal: AbortSignal, stats: CameraCaptureStats, timing: CameraFrameTiming, stages?: CameraStages) => {
    stats.capture_calls++
    const video = videoRef.current
    if (signal.aborted) { stats.skipped_aborted++; return }
    if (!video) { stats.skipped_no_video++; return }
    const stream = getCurrentStream()
    if (!stream?.active || stream !== socketSourceRef.current) { stats.skipped_source_changed++; return }
    const track = stream.getVideoTracks()[0]
    if (track?.readyState !== 'live') { stats.skipped_source_changed++; return }
    const settings = track.getSettings() as MediaTrackSettings & { resizeMode?: string }
    if (
      video.srcObject !== stream ||
      settings.width !== FULL_HD_WIDTH || settings.height !== FULL_HD_HEIGHT ||
      settings.resizeMode !== 'none' ||
      video.videoWidth !== FULL_HD_WIDTH || video.videoHeight !== FULL_HD_HEIGHT
    ) throw new Error('Поток камеры перестал выдавать Full HD 1920×1080 без масштабирования')
    if (video.paused || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) { stats.skipped_video_not_ready++; return }
    stats.buffered_amount_max = Math.max(stats.buffered_amount_max, socket.bufferedAmount)
    if (socket.readyState !== WebSocket.OPEN) { stats.skipped_socket_before_encode++; return }
    if (!canQueueJpeg(socket.bufferedAmount, Math.min(stats.jpeg_bytes_last || JPEG_QUEUE_BUDGET, JPEG_SINGLE_FRAME_LIMIT))) { stats.skipped_queue_before_encode++; return }

    const canvas = canvasRef.current ?? document.createElement('canvas')
    canvasRef.current = canvas
    if (canvas.width !== video.videoWidth) canvas.width = video.videoWidth
    if (canvas.height !== video.videoHeight) canvas.height = video.videoHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Не удалось подготовить изображение камеры')
    const captureInterrupted = () => {
      if (signal.aborted) { stats.skipped_aborted++; return true }
      if (!stream.active || track.readyState !== 'live' || getCurrentStream() !== stream ||
          video.srcObject !== stream || (stages && stream.getVideoTracks()[0] !== track)) {
        stats.skipped_source_changed++
        return true
      }
      return false
    }
    let bytes: ArrayBuffer
    const capturedAt = performance.now()
    const encodeStarted = capturedAt
    stats.encode_attempts++
    try {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const drawn = performance.now()
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85))
      if (captureInterrupted()) return
      if (!blob) { stats.jpeg_empty++; return }
      stats.jpeg_encoded++
      stats.jpeg_bytes_total += blob.size
      stats.jpeg_bytes_last = blob.size
      stats.jpeg_bytes_max = Math.max(stats.jpeg_bytes_max, blob.size)
      const encoded = performance.now()
      bytes = await blob.arrayBuffer()
      if (captureInterrupted()) return
      if (stages) {
        stages.draw_ms += drawn - capturedAt
        stages.jpeg_ms += encoded - drawn
        stages.buffer_ms += performance.now() - encoded
      }
      stats.encode_completed++
    } catch (error) {
      if (captureInterrupted()) return
      stats.encode_errors++
      throw error
    } finally {
      const elapsed = performance.now() - encodeStarted
      stats.encode_ms_total += elapsed
      stats.encode_ms_max = Math.max(stats.encode_ms_max, elapsed)
    }
    // This socket belongs to this capture. Never send an old JPEG to a new lecture.
    if (captureInterrupted()) return
    stats.buffered_amount_max = Math.max(stats.buffered_amount_max, socket.bufferedAmount)
    if (socket.readyState !== WebSocket.OPEN) { stats.skipped_socket_after_encode++; return }
    if (!canQueueJpeg(socket.bufferedAmount, bytes.byteLength)) { stats.skipped_queue_after_encode++; return }
    const sentAt = performance.now()
    socket.send(bytes)
    if (stages) stages.send_ms += performance.now() - sentAt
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
    getSourceState: () => {
      const stream = getCurrentStream()
      if (!stream?.active || stream.getVideoTracks()[0]?.readyState !== 'live') return 'missing'
      return stream === socketSourceRef.current ? 'current' : 'replacement'
    },
    getUrl: () => {
      const lectureId = callbacksRef.current.getLectureId()
      if (!lectureId) throw new Error('Не выбрана лекция')
      const base = callbacksRef.current.frameWsBase.replace(/\/$/, '')
      const params = new URLSearchParams({ lecture_id: String(lectureId) })
      const runId = callbacksRef.current.getRunId?.()
      if (runId) params.set('run_id', runId)
      return `${base}/ws/stream?${params}`
    },
    capture: (...args) => callbacksRef.current.captureFrame(...args),
    getSource: () => {
      const stream = getCurrentStream()
      const track = stream?.getVideoTracks()[0]
      const video = videoRef.current
      if (stream?.active && track?.readyState === 'live' && video?.srcObject === stream) {
        return { stream, track, video }
      }
    },
    onWarning: message => { if (mountedRef.current) setWarning(message) },
    onMessage: (event, frame) => {
      if (typeof event.data !== 'string') return
      try {
        const parsed = JSON.parse(event.data)
        if (parsed?.type === 'faces' && Array.isArray(parsed.faces)) {
          if (getCurrentStream() !== socketSourceRef.current) return
          if ('input_sequence' in parsed && !frame) return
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
            parsed.faces, frameWh, Number.isFinite(parsed.ts) ? parsed.ts : null, tracks, frame,
            readCameraShift(parsed.camera_shift, frame),
            readCameraShift(parsed.camera_projection, frame),
          )
        } else if (parsed && typeof parsed === 'object') {
          callbacksRef.current.onServerEvent?.(parsed)
        }
      } catch { /* Ignore messages outside the camera protocol. */ }
    },
    onStateChange: state => {
      if (!mountedRef.current) return
      setConnectionState(state)
      socketSourceRef.current = state === 'sending' ? getCurrentStream() : null
      if (state === 'sending') callbacksRef.current.onStream?.(socketSourceRef.current)
      callbacksRef.current.onStateChange?.(state)
    },
    onError: message => {
      if (mountedRef.current) setLocalError(message)
    },
  }))

  const stopCamera = useCallback(() => {
    preparation.current++
    controller.stop()
    canvasRef.current = null
    closeStream(false)
  }, [controller, closeStream])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      stopCamera()
    }
  }, [stopCamera])

  useEffect(() => {
    const stream = cameraMode ? getCurrentStream() : null
    callbacksRef.current.onStream?.(stream)
    return () => callbacksRef.current.onStream?.(null)
  }, [cameraMode, getCurrentStream])

  useEffect(() => { controller.setFps(fps) }, [controller, fps])

  useEffect(() => {
    if (active === undefined) return
    if (active) void controller.start().catch(() => { /* Controller reports connection errors. */ })
    else stopCamera()
  }, [active, controller, stopCamera])

  useImperativeHandle(ref, () => ({
    prepare: prepareCamera,
    start: () => { setLocalError(''); return controller.start() },
    stop: stopCamera,
    isRunning: () => controller.isRunning(),
  }), [controller, prepareCamera, stopCamera])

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

  const handleStopClick = () => { stopCamera(); setLocalError('') }

  const handleRequestPermission = async () => {
    const generation = preparation.current
    try {
      const available = await ensurePermissionAndList()
      const deviceId = available.find(device => device.deviceId === activeDeviceId)?.deviceId || available[0]?.deviceId
      if (generation !== preparation.current) return
      if (deviceId) await openDevice(deviceId)
      if (generation === preparation.current) setLocalError('')
    } catch (error) {
      if (generation !== preparation.current) return
      setLocalError(`Ошибка камеры: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const displayError = localError || cameraError

  return (
    <div className="camera-sender">
      <div className="camera-sender-row">
        <label className="camera-device-field">
          <span className="camera-field-label">
            Камера<span> браузера</span>
          </span>
          <select
            aria-label="Камера браузера"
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
        </label>

        <label className="camera-fps-field">
          <input
            type="range"
            aria-label="Частота кадров"
            min={1}
            max={15}
            value={fps}
            onChange={(e) => setFps(Number(e.target.value))}
            disabled={connecting || disabled}
          />
          <span className="camera-fps-value">{fps} fps</span>
        </label>

        <div className="camera-sender-buttons">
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
        aria-hidden="true"
        tabIndex={-1}
        autoPlay
        muted
        playsInline
        style={{ width: 0, height: 0, position: 'absolute', opacity: 0, pointerEvents: 'none' }}
      />

      {warning && <div className="camera-error" role="status">{warning}</div>}

      {displayError && (
        <div className="camera-error" role="alert">
          {displayError}
        </div>
      )}

      {cameraMode && (
        <div className="camera-mode">
          {cameraMode.width}×{cameraMode.height}
          {cameraMode.frameRate ? ` · ${cameraMode.frameRate} fps` : ''}
          {' · без масштабирования'}
        </div>
      )}

      <div className="camera-sender-status">
        {running ? `Цель отправки ${fps} fps` : connecting ? 'Подключение…' : 'Ожидание'}
        {cameraMode ? ' · камера готова' : ''}
        {running ? ' · WS подключён' : ''}
      </div>
    </div>
  )
})

export default CameraSender

import { useEffect, useLayoutEffect, useRef, useState, useContext, useCallback, useMemo, type ReactNode } from 'react'
import { AuthContext } from '../contexts/AuthContext'
import type { Detection, Lecture } from '../types'
import { exportAttendanceToXlsx, exportSessionsToXlsx, type SessionDetail } from '../utils/exportXlsx'
import './lecture.css'
import LectureWorkspace, { LectureVideoPlaceholder } from './LectureWorkspace'
import axios from 'axios'
import { AuthTokenStorage } from '../services/authToken'
import TeacherLectureList, { type StartIntent } from './TeacherLectureList'
import LectureForm from './LectureForm'
import { waitForLectureStatus } from '../utils/lectureStatusSync'
import TeacherAnalyticsDialog from './TeacherAnalyticsDialog'
import CameraSender from './CameraSender'
import type { CameraSenderHandle, CameraShift, FaceTrack } from './CameraSender'
import type { CameraFrameResult, CameraStreamState } from '../services/cameraStream'
import { isStreamHealthy } from '../utils/lecturePresence'
import { formatPresence } from '../utils/attendance'
import { formatSeen, timerLabel, siteZone } from '../utils/lectureTime'
import { liveJournal, mergeAttendance, observationTime, type AttendanceEntry, type AttendanceObservation, type LectureJournal } from '../utils/journal'
import { useLectureJournal } from '../hooks/useLectureJournal'
import LectureJournalTable from './LectureJournalTable'
import { lectureDraftKey } from '../utils/lectureForm'
import { deleteLecture, getCompletedJournal, getRunObservations, listLecturesByTeacher } from '../services/api'
import type { RunObservation } from '../services/api'

const trimTrailingSlash = (value: string) => value.replace(/\/$/, '')
const toWsOrigin = (value: string) => {
  const origin = trimTrailingSlash(value)
  if (origin.startsWith('https://')) return origin.replace(/^https:/, 'wss:')
  if (origin.startsWith('http://')) return origin.replace(/^http:/, 'ws:')
  return origin
}

const API_BASE = trimTrailingSlash(import.meta.env.VITE_API_BASE?.trim() || window.location.origin)
const FRAME_API_BASE = trimTrailingSlash(import.meta.env.VITE_FRAME_API_BASE?.trim() || `${window.location.origin}/tracking`)
const FRAME_WS_BASE = trimTrailingSlash(import.meta.env.VITE_WS_BASE?.trim() || toWsOrigin(FRAME_API_BASE))
const EVENTS_WS_BASE = trimTrailingSlash(import.meta.env.VITE_WS_EVENTS?.trim() || toWsOrigin(API_BASE))

const frameApi = axios.create({ baseURL: FRAME_API_BASE })
const lectureErrorMessage = (error: unknown) => {
  if (axios.isAxiosError(error)) {
    return error.response?.data?.detail ?? error.response?.data?.message ?? error.message
  }
  return error instanceof Error ? error.message : String(error)
}
frameApi.interceptors.request.use((cfg) => {
  const token = AuthTokenStorage.get()
  if (token) cfg.headers.set('Authorization', `Bearer ${token}`)
  if (cfg.data instanceof FormData) {
    if (cfg.headers) {
      delete cfg.headers['Content-Type']
    }
  }
  return cfg
})

const startLectureFrame = (lectureId: number, expectedRunId: string | null, signal: AbortSignal) =>
  frameApi.post<{ lecture_id: string | number; run_id: string; ok: boolean }>(
    `api/lectures/${lectureId}/start`,
    { durable: true, auto_delete: false, expected_run_id: expectedRunId },
    { signal, timeout: 22_000 },
  )

type LectureRun = { lectureId: number; runId: string | null }
type RunIntent = StartIntent | { action: 'open' } | { action: 'retry'; runId: string }
type Lookup = {
  lectureId: number
  request: AbortController
  phase: 'checking' | 'unavailable' | 'ready'
  resumeBlock?: 'archive_unavailable' | 'denied'
}

const isRunId = (id: unknown): id is string =>
  typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)

type ServerRun = {
  lecture_id: number
  run_id: string | null
  state: 'none' | 'running' | 'stopping' | 'cleanup_pending' | 'completed'
  cleanup_pending: boolean
  can_resume: boolean
  resume_block_reason?: 'archive_unavailable'
}

async function getServerRun(id: number, signal: AbortSignal) {
  const { data } = await frameApi.get<ServerRun>(`api/lectures/${id}/run-state`, { signal, timeout: 8000 })
  if (data.lecture_id !== id || !['none', 'running', 'stopping', 'cleanup_pending', 'completed'].includes(data.state)
    || (data.state === 'none' ? data.run_id !== null : !isRunId(data.run_id))
    || (data.can_resume && data.state !== 'running')
    || data.cleanup_pending !== (data.state === 'cleanup_pending') || typeof data.can_resume !== 'boolean') {
    throw new Error('Состояние запуска не подтверждено')
  }
  // Only an explicit, temporary block on a running lecture can preserve a live sender.
  const resume_block_reason = data.state === 'running' && !data.can_resume
    && data.resume_block_reason === 'archive_unavailable' ? data.resume_block_reason : undefined
  return { ...data, resume_block_reason }
}

const archiveRetry = 'Архив лекции временно недоступен. Для повторной проверки нажмите «Обновить».'

function rejectedWarning(n: number) {
  return n > 0 ? `Отклонено результатов распознавания: ${n}. По ним посещения не добавлены.` : ''
}


const STOP_REQUEST_TIMEOUT_MS = 22_000
const FINAL_OBSERVATIONS_TIMEOUT_MS = 15_000
const stopRetryMessage = 'Не удалось подтвердить сохранение последних отметок. Повторите остановку лекции.'

const endLectureFrame = (run: LectureRun) => frameApi.post<{ archive_error?: string | null; run_id?: string; lecture_id?: string | number }>(
  `api/lectures/${encodeURIComponent(String(run.lectureId))}/end`,
  { if_unused: false, if_empty: false, run_id: run.runId },
  { timeout: STOP_REQUEST_TIMEOUT_MS },
)

const sessionLabels = {
  idle: 'Ожидание', starting: 'Подключение', running: 'Идёт', stopping: 'Остановка',
  finalizing: 'Завершается', error: 'Ошибка', stopped: 'Остановлена', interrupted: 'Прервана',
}
type SessionStatus = keyof typeof sessionLabels

function toObservation(run: LectureRun, lastSeen: string, detection: Detection, requestId?: string): AttendanceObservation | null {
  const student = detection.user
  const observedAt = observationTime(lastSeen)
  const isu = student?.isu ?? (run.runId === null ? detection.id : undefined)
  if (typeof isu !== 'string' || !isu || !Number.isFinite(observedAt)) return null
  const fullName = [student?.last_name, student?.name].filter(Boolean).join(' ')
  return {
    ...run, observedAt, lastSeen, isu, requestId, name: fullName || detection.name, last_name: student?.last_name,
    patronymic: student?.patronymic, group: detection.group ?? undefined,
  }
}

function savedObservation(run: LectureRun, item: RunObservation) {
  if (item.lecture_id !== run.lectureId || item.run_id !== run.runId) {
    throw new Error('Сервер вернул наблюдение другого запуска')
  }
  return toObservation(run, item.observed_at, { user: item.user, group: item.group ?? undefined }, item.request_id ?? undefined)
}

const LOCAL_FACE_TTL_MS = 600
const LEGACY_FACE_TTL_MS = 350
const MOTION_HORIZON_MS = 200
const MAX_MOTION_GAP_MS = 450
const MAX_MOTION_OFFSET = 0.35
// Leave room for detection and rounding error when the camera changes zoom by 1.5×.
const MOTION_SCALE_RESET_RATIO = 1.4

type BoxMeasurement = { bbox: FaceTrack['bbox']; capturedAt: number }
type Projection = CameraShift & { capturedAt: number; intervalMs: number }
type ProjectionSource = {
  sequence: number
  capturedAt: number
  frameWh: [number, number]
  projection?: Projection
}
type LocalFace = {
  bbox: FaceTrack['bbox']
  expiresAt: number
  capturedAt?: number
  inputSequence?: number
  previous?: BoxMeasurement
  projection?: Projection
}

type LocalOverlay = {
  generation: number
  faces: LocalFace[]
  frameWh?: [number, number]
  frame?: CameraFrameResult
}

function freshProjection(
  previous: ProjectionSource | undefined, frame: CameraFrameResult | undefined,
  [width, height]: [number, number], shift?: CameraShift,
): Projection | undefined {
  if (!previous || !frame || !shift || previous.sequence !== shift.fromInputSequence ||
      frame.sequence !== previous.sequence + 1 || width <= 0 || height <= 0 ||
      previous.frameWh[0] !== width || previous.frameWh[1] !== height) return
  const intervalMs = frame.capturedAt - previous.capturedAt
  if (!(intervalMs > 0 && intervalMs <= MAX_MOTION_GAP_MS)) return
  const distance = Math.hypot(shift.dx, shift.dy)
  if (!(distance >= 0.004 && distance <= 0.12)) return
  const last = previous.projection
  if (last && last.dx * shift.dx + last.dy * shift.dy <= 0) return
  return { ...shift, capturedAt: frame.capturedAt, intervalMs }
}

function scaleChanged([, , w, h]: FaceTrack['bbox'], [, , pw, ph]: FaceTrack['bbox']) {
  return Math.max(w, pw) >= MOTION_SCALE_RESET_RATIO * Math.min(w, pw) ||
    Math.max(h, ph) >= MOTION_SCALE_RESET_RATIO * Math.min(h, ph)
}

function motionAxis(position: number, size: number, velocity: number) {
  const offset = velocity * MOTION_HORIZON_MS
  const limit = MAX_MOTION_OFFSET * size
  const end = Math.max(0, Math.min(1 - size, position + Math.max(-limit, Math.min(limit, offset))))
  return { velocity, end }
}

function faceMotion({ bbox: [x, y, w, h], capturedAt, previous }: LocalFace) {
  if (capturedAt === undefined || !previous) return
  const elapsed = capturedAt - previous.capturedAt
  if (elapsed <= 0 || elapsed > MAX_MOTION_GAP_MS) return
  const [px, py, pw, ph] = previous.bbox
  const minW = Math.min(w, pw), minH = Math.min(h, ph)
  const dx = (x - px) + (w - pw) / 2
  const dy = (y - py) + (h - ph) / 2
  const distance = Math.hypot(dx / minW, dy / minH)
  if (distance <= 0.06 || distance > 0.65) return
  return { capturedAt, x: motionAxis(x, w, dx / elapsed), y: motionAxis(y, h, dy / elapsed) }
}

function projectAxis(position: number, elapsed: number, { velocity, end }: ReturnType<typeof motionAxis>) {
  const projected = position + elapsed * velocity
  return velocity > 0 ? Math.min(projected, end) : Math.max(projected, end)
}

function overlayDuplicate(a: FaceTrack['bbox'], b: FaceTrack['bbox']): 'nested' | 'overlap' | undefined {
  const [small, large] = a[2] * a[3] < b[2] * b[3] ? [a, b] : [b, a]
  const [x, y, w, h] = small
  const [outerX, outerY, outerW, outerH] = large
  const insideWidth = Math.max(0, Math.min(x + w, outerX + outerW) - Math.max(x, outerX))
  const insideHeight = Math.max(0, Math.min(y + h, outerY + outerH) - Math.max(y, outerY))
  const overlap = insideWidth * insideHeight
  const dx = (x - outerX) + (w - outerW) / 2
  const dy = (y - outerY) + (h - outerH) / 2
  const smallArea = w * h, largeArea = outerW * outerH
  if (largeArea >= 1.6 * smallArea) {
    // The protocol sends no landmarks. Require near containment and tight center alignment.
    if (overlap >= 0.97 * smallArea && Math.abs(dx) <= 0.2 * w && Math.abs(dy) <= 0.2 * h) return 'nested'
  } else if (overlap / (smallArea + largeArea - overlap) >= 0.30 &&
             Math.hypot(dx / Math.min(w, outerW), dy / Math.min(h, outerH)) <= 0.65) {
    return 'overlap'
  }
}

export default function LectureView({ previewControls }: { previewControls?: ReactNode }) {
  const auth = useContext(AuthContext)
  const user = auth?.user ?? null
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const eventsSocketRef = useRef<WebSocket | null>(null)
  const cameraSenderRef = useRef<CameraSenderHandle | null>(null)
  const sessionActionRef = useRef<AbortController | 'retrying' | 'stopping' | null>(null)
  const mountedRef = useRef(false)

  const [hasFrame, setHasFrame] = useState<boolean>(false)
  const [detections, setDetections] = useState<Detection[]>([])
  // Локальные bbox-ы от face-tracking (нормализованные [x,y,w,h]) — все видимые лица, без user-инфы.
  // Boxes and their timing callback must be committed as one React snapshot.
  const [localOverlay, setLocalOverlay] = useState<LocalOverlay>({ generation: 0, faces: [] })
  const [videoLayoutVersion, setVideoLayoutVersion] = useState(0)
  const localFrameWh = useRef<[number, number] | undefined>(undefined)
  const measuredFrameRef = useRef<CameraFrameResult | undefined>(undefined)
  const localTracksRef = useRef(new Map<number, LocalFace>())
  const overlayGenerationRef = useRef(0)
  const lastVideoSourceRef = useRef<MediaStream | null>(null)
  const lastOverlaySequenceRef = useRef(0)
  const projectionSourceRef = useRef<ProjectionSource | undefined>(undefined)
  const drawnProgressRef = useRef(new WeakMap<Projection, number>())
  const highestSeenTrackIdRef = useRef(0)
  const faceExpiryTimerRef = useRef<number | null>(null)
  const overlayRafRef = useRef<number | null>(null)
  const [attendance, setAttendance] = useState<Record<string, AttendanceEntry>>({})
  const [runStatus, setRunStatus] = useState<SessionStatus>('idle')
  const [startAttempt, setStartAttempt] = useState<{ lectureId: number; status: 'starting' | 'error' } | null>(null)
  const preparingId = startAttempt?.status === 'starting' ? startAttempt.lectureId : null
  const status = preparingId === null ? runStatus : 'starting'
  const [stopError, setStopError] = useState('')
  const [archiveWarning, setArchiveWarning] = useState('')
  const [rejectionWarning, setRejectionWarning] = useState('')
  const [lookup, setLookup] = useState<Lookup | null>(null)
  const deferredLookup = useRef<(() => void) | null>(null)
  const [remoteRun, setRemoteRun] = useState<ServerRun | null>(null)
  const lookupRequest = useRef<AbortController | null>(null)
  // Keep the most recent session while browsing other lectures, including during final reconciliation.
  const [session, setSession] = useState<{ lectureId: number; active: boolean } | null>(null)
  const activeLectureId = session?.active ? session.lectureId : null
  const currentLectureId = useRef<number | null>(null)
  const currentRunId = useRef<string | null>(null)
  const lastStoppedRunRef = useRef<LectureRun | null>(null)
  const pendingStopRef = useRef<LectureRun | null>(null)
  const summaryRunsRef = useRef(new Map<string, LectureRun>())
  const lastFrameTimestamp = useRef<number | null>(null)
  const [lastFrameReceivedAt, setLastFrameReceivedAt] = useState<number | null>(null)
  const [reconciledRun, setReconciledRun] = useState<string | null>(null)
  const [readError, setReadError] = useState(false)
  const refreshAfterReconnect = useRef(false)
  const idleTimer = useRef<number | null>(null)
  const recoverySequence = useRef(0)
  const [eventsConnected, setEventsConnected] = useState(false)
  const sessionAttendanceRef = useRef<Record<number, Set<string>>>({})
  const usersByIdRef = useRef<Record<string, string>>({})

  const [lectures, setLectures] = useState<Lecture[]>([])
  const [selectedLectureId, setSelectedLectureId] = useState<number | ''>('')
  const [form, setForm] = useState<{ lecture?: Lecture } | null>(null)
  const [deletingId, setDeletingId] = useState<number | null>(null)
  const [deleteError, setDeleteError] = useState('')
  const [cameraOverrideFor, setCameraOverrideFor] = useState<number | null>(null)
  const [catalogOpen, setCatalogOpen] = useState(true)
  const pageRef = useRef<HTMLDivElement>(null)
  const catalogReturn = useRef<{ scrollY: number; lectureId: number; trigger: Element | null } | null>(null)
  const [listError, setListError] = useState('')
  const [loading, setLoading] = useState(true)
  const listRequest = useRef(0)
  const statusSync = useRef<AbortController | null>(null)
  const statusTarget = useRef<{ id: number; status: Lecture['status'] } | null>(null)
  const [syncingLectureId, setSyncingLectureId] = useState<number | null>(null)
  const [statusSyncError, setStatusSyncError] = useState('')
  const teacherIsu = String(user?.isu ?? user?.id ?? '')
  const [analytics, setAnalytics] = useState<'period' | { lecture: Lecture; lectures: Lecture[]; runId?: string } | null>(null)
  const sessionExport = useRef<AbortController | null>(null)
  const lecturesExport = useRef<AbortController | null>(null)

  useLayoutEffect(() => {
    const page = pageRef.current
    const origin = catalogReturn.current
    if (!catalogOpen) {
      window.scrollTo(0, 0)
      page?.querySelector<HTMLButtonElement>('.workspace-back')?.focus({ preventScroll: true })
      return () => sessionExport.current?.abort()
    }
    if (!origin || !page) return
    catalogReturn.current = null
    window.scrollTo(0, origin.scrollY)
    const card = page.querySelector(`article[data-lecture-id="${origin.lectureId}"]`)
    const trigger = origin.trigger
    const target = trigger instanceof HTMLButtonElement && card?.contains(trigger) && !trigger.disabled
      ? trigger
      : card?.querySelector<HTMLButtonElement>('.catalog-title')
        ?? page.querySelector<HTMLButtonElement>('.catalog-session button')
    if (target) {
      target.focus({ preventScroll: true })
      const bounds = target.getBoundingClientRect()
      if (bounds.bottom <= 0 || bounds.top >= window.innerHeight) target.scrollIntoView({ block: 'nearest' })
    } else {
      page.querySelector<HTMLInputElement>('.catalog-search input')?.focus()
    }
  }, [catalogOpen])

  const subscriptionsRef = useRef<Set<number>>(new Set())
  const reconnectTimerRef = useRef<number | null>(null)
  const subscriptionRef = useRef<{ id: string; run: LectureRun; confirmed?: boolean } | null>(null)
  const subscriptionSequence = useRef(0)
  const observationSync = useRef<AbortController | null>(null)
  const observationTimer = useRef<number | null>(null)
  const observationDeadline = useRef<number | null>(null)

  // Keep the entire timeline in a run-bound store. Even if animation frames are
  // suspended, no more than one small batch waits to be merged into that store.
  const stored = useRef<Record<string, AttendanceEntry>>({})
  const replaceAttendance = (value: Record<string, AttendanceEntry>) => {
    stored.current = value
    setAttendance(value)
  }
  const pendingDetectionsRef = useRef<Detection[] | null>(null)
  const pendingUpsertsRef = useRef<AttendanceObservation[]>([])
  const rafIdRef = useRef<number | null>(null)

  const cancelObservationSync = useCallback(() => {
    observationSync.current?.abort()
    observationSync.current = null
    if (observationTimer.current !== null) window.clearTimeout(observationTimer.current)
    observationTimer.current = null
    if (observationDeadline.current !== null) window.clearTimeout(observationDeadline.current)
    observationDeadline.current = null
  }, [])

  const closeEventsWs = useCallback(() => {
    cancelObservationSync()
    subscriptionRef.current = null
    if (mountedRef.current) setEventsConnected(false)
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    if (idleTimer.current !== null) window.clearTimeout(idleTimer.current)
    idleTimer.current = null
    const socket = eventsSocketRef.current
    eventsSocketRef.current = null
    if (socket) {
      socket.onopen = null
      socket.onmessage = null
      socket.onclose = null
      socket.onerror = null
      try { socket.close(1000) } catch { /* Already closing. */ }
    }
  }, [cancelObservationSync])

  const clearLocalFaces = useCallback((resetTracking = true) => {
    const generation = ++overlayGenerationRef.current
    if (resetTracking) {
      lastOverlaySequenceRef.current = 0
      highestSeenTrackIdRef.current = 0
    }
    measuredFrameRef.current = undefined
    projectionSourceRef.current = undefined
    localTracksRef.current.clear()
    localFrameWh.current = undefined
    if (faceExpiryTimerRef.current !== null) window.clearTimeout(faceExpiryTimerRef.current)
    faceExpiryTimerRef.current = null
    if (overlayRafRef.current !== null) window.cancelAnimationFrame(overlayRafRef.current)
    overlayRafRef.current = null
    if (mountedRef.current) setLocalOverlay({ generation, faces: [] })
  }, [])

  const refreshLocalFaces = useCallback(function refresh(frame?: CameraFrameResult, untracked: LocalFace[] = []) {
    const now = performance.now()
    const frameExpired = frame && now - frame.capturedAt >= LOCAL_FACE_TTL_MS
    if (frameExpired && measuredFrameRef.current !== frame) {
      measuredFrameRef.current = frame
      frame.markDiscardedByAge()
    }
    const freshFrame = frameExpired ? undefined : frame
    for (const [id, track] of localTracksRef.current) {
      if (track.expiresAt <= now) localTracksRef.current.delete(id)
    }
    const faces = [...localTracksRef.current.values(), ...untracked.filter(face => face.expiresAt > now)]
    setLocalOverlay({
      generation: overlayGenerationRef.current,
      faces,
      frameWh: localFrameWh.current,
      frame: freshFrame,
    })
    if (faceExpiryTimerRef.current !== null) window.clearTimeout(faceExpiryTimerRef.current)
    const nextExpiry = faces.reduce((earliest, face) => Math.min(earliest, face.expiresAt), Infinity)
    faceExpiryTimerRef.current = Number.isFinite(nextExpiry)
      ? window.setTimeout(() => refresh(freshFrame, untracked), Math.max(0, Math.ceil(nextExpiry - now)))
      : null
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      lookupRequest.current?.abort()
      deferredLookup.current = null
      sessionExport.current?.abort()
      clearLocalFaces()
      closeEventsWs()
      lecturesExport.current?.abort()
      if (rafIdRef.current !== null) { window.cancelAnimationFrame(rafIdRef.current); rafIdRef.current = null }
    }
  }, [closeEventsWs, clearLocalFaces])

  useEffect(() => {
    const video = videoRef.current
    const canvas = canvasRef.current
    if (!video || !canvas) return
    const updateLayout = () => setVideoLayoutVersion(version => version + 1)
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(updateLayout)
    observer?.observe(video)
    observer?.observe(canvas)
    video.addEventListener('loadedmetadata', updateLayout)
    video.addEventListener('resize', updateLayout)
    window.addEventListener('resize', updateLayout)
    return () => {
      observer?.disconnect()
      video.removeEventListener('loadedmetadata', updateLayout)
      video.removeEventListener('resize', updateLayout)
      window.removeEventListener('resize', updateLayout)
    }
  }, [])

  useEffect(() => {
    const video = videoRef.current
    const canvas = canvasRef.current
    if (!canvas) return
    if (!video || !hasFrame) {
      canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
      return
    }
    const videoRect = video.getBoundingClientRect()
    const canvasRect = canvas.getBoundingClientRect()
    if (videoRect.width <= 0 || videoRect.height <= 0 || canvasRect.width <= 0 || canvasRect.height <= 0) return
    const sourceWidth = video.videoWidth || localOverlay.frameWh?.[0] || videoRect.width
    const sourceHeight = video.videoHeight || localOverlay.frameWh?.[1] || videoRect.height
    const scale = Math.min(videoRect.width / sourceWidth, videoRect.height / sourceHeight)
    const imageWidth = sourceWidth * scale
    const imageHeight = sourceHeight * scale
    const imageX = videoRect.left - canvasRect.left + (videoRect.width - imageWidth) / 2
    const imageY = videoRect.top - canvasRect.top + (videoRect.height - imageHeight) / 2
    const dpr = window.devicePixelRatio || 1
    const bitmapWidth = Math.max(1, Math.round(canvasRect.width * dpr))
    const bitmapHeight = Math.max(1, Math.round(canvasRect.height * dpr))
    if (canvas.width !== bitmapWidth) canvas.width = bitmapWidth
    if (canvas.height !== bitmapHeight) canvas.height = bitmapHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(bitmapWidth / canvasRect.width, 0, 0, bitmapHeight / canvasRect.height, 0, 0)
    const faces = localOverlay.faces.map(face => ({ ...face, motion: faceMotion(face) }))
    const draw = () => {
      overlayRafRef.current = null
      ctx.clearRect(0, 0, canvasRect.width, canvasRect.height)
      ctx.font = '14px sans-serif'
      ctx.lineWidth = 1.5
      ctx.strokeStyle = '#00FF66'
      let moving = false
      if (localOverlay.generation === overlayGenerationRef.current) {
        const drawnAt = performance.now()
        let drewFace = false
        for (const { bbox: [rx, ry, rw, rh], expiresAt, motion, projection, inputSequence } of faces) {
          if (expiresAt <= drawnAt) continue
          let x = rx, y = ry
          if (projection) {
            // A held face keeps its last displayed offset, even after an empty reply.
            // Never feed that display position back into ID matching or velocity.
            let progress = drawnProgressRef.current.get(projection) ?? 0
            if (inputSequence === lastOverlaySequenceRef.current) {
              const horizon = Math.min(projection.intervalMs, MOTION_HORIZON_MS)
              const elapsed = Math.max(0, Math.min(horizon, drawnAt - projection.capturedAt))
              progress = elapsed / projection.intervalMs
              drawnProgressRef.current.set(projection, progress)
              moving ||= elapsed < horizon
            }
            x = Math.max(0, Math.min(1 - rw, rx + projection.dx * progress))
            y = Math.max(0, Math.min(1 - rh, ry + projection.dy * progress))
          } else if (motion) {
            const elapsed = Math.max(0, Math.min(MOTION_HORIZON_MS, drawnAt - motion.capturedAt))
            x = projectAxis(rx, elapsed, motion.x)
            y = projectAxis(ry, elapsed, motion.y)
            moving ||= elapsed < MOTION_HORIZON_MS && (x !== motion.x.end || y !== motion.y.end)
          }
          ctx.strokeRect(imageX + x * imageWidth, imageY + y * imageHeight, rw * imageWidth, rh * imageHeight)
          drewFace = true
        }
        const { frame } = localOverlay
        if (frame && measuredFrameRef.current !== frame) {
          measuredFrameRef.current = frame
          if (drawnAt - frame.capturedAt >= LOCAL_FACE_TTL_MS) frame.markDiscardedByAge()
          else if (drewFace) frame.markRendered()
        }
      }

      // Backend detections поверх — толстая рамка с user-меткой.
      detections.forEach(d => {
        if (!d.bbox) return
        const [rx, ry, rw, rh] = d.bbox
        const x = imageX + rx * imageWidth
        const y = imageY + ry * imageHeight
        const w = rw * imageWidth
        const h = rh * imageHeight
        ctx.lineWidth = 2
        ctx.strokeStyle = '#00FF66'
        ctx.strokeRect(x, y, w, h)
        const label = d.user?.isu ? `${d.user.isu}${d.user.name ? ` ${d.user.name}` : ''}` : d.name ? `${d.name}${d.score ? ` (${(d.score*100).toFixed(0)}%)` : ''}` : d.id ?? 'unknown'
        const padding = 6
        const metrics = ctx.measureText(label)
        const lh = 18
        ctx.fillStyle = 'rgba(0,0,0,0.6)'
        ctx.fillRect(x, Math.max(0, y - lh), metrics.width + padding, lh)
        ctx.fillStyle = 'white'
        ctx.fillText(label, x + 4, y - 4)
      })
      if (moving) overlayRafRef.current = window.requestAnimationFrame(draw)
    }

    draw()
    return () => {
      if (overlayRafRef.current !== null) window.cancelAnimationFrame(overlayRafRef.current)
      overlayRafRef.current = null
    }
  }, [detections, localOverlay, hasFrame, videoLayoutVersion])

  const loadTeacherLectures = useCallback(async (signal?: AbortSignal) => {
    if (!teacherIsu) return
    const request = ++listRequest.current
    setLoading(true)
    try {
      const res = await listLecturesByTeacher(teacherIsu, undefined, undefined, signal)
      if (!mountedRef.current || signal?.aborted || request !== listRequest.current) return
      const items = res.data || []
      setLectures(items)
      setListError('')
      const target = statusTarget.current
      if (target && items.some(lecture => lecture.id === target.id && lecture.status === target.status)) {
        statusTarget.current = null
        setStatusSyncError('')
      }
      return items
    } catch {
      if (mountedRef.current && !signal?.aborted && request === listRequest.current) setListError('Не удалось загрузить лекции.')
    } finally {
      if (mountedRef.current && request === listRequest.current) setLoading(false)
    }
  }, [teacherIsu])

  useEffect(() => {
    if (!teacherIsu) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let refreshing = false
    const refresh = async () => {
      if (refreshing) return
      refreshing = true
      clearTimeout(timer)
      if (!statusSync.current) await loadTeacherLectures(controller.signal)
      refreshing = false
      if (!controller.signal.aborted) timer = setTimeout(refresh, 5_000)
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      controller.abort()
      clearTimeout(timer)
      statusSync.current?.abort()
      statusSync.current = null
      statusTarget.current = null
      window.removeEventListener('focus', refresh)
    }
  }, [teacherIsu, loadTeacherLectures])

  const synchronizeLectureStatus = async (id: number, expected: Lecture['status']) => {
    statusSync.current?.abort()
    const controller = new AbortController()
    statusSync.current = controller
    statusTarget.current = { id, status: expected }
    setSyncingLectureId(id)
    setStatusSyncError('')
    try {
      const confirmed = await waitForLectureStatus(loadTeacherLectures, id, expected, controller.signal)
      if (!controller.signal.aborted && !confirmed) {
        setStatusSyncError('Сервер пока не подтвердил изменение статуса лекции. Список продолжит обновляться автоматически.')
      }
    } finally {
      if (statusSync.current === controller) {
        statusSync.current = null
        if (mountedRef.current) setSyncingLectureId(null)
      }
    }
  }

  const onLectureSaved = (lecture: Lecture) => {
    setLectures(previous => [lecture, ...previous.filter(item => item.id !== lecture.id)])
    setSelectedLectureId(lecture.id)
    setCameraOverrideFor(previous => previous === lecture.id ? null : previous)
    setForm(null)
    void loadTeacherLectures()
  }

  const removeLecture = async (lecture: Lecture) => {
    if (deletingId !== null || !window.confirm(`Удалить лекцию «${lecture.subject_name}»?`)) return
    setDeletingId(lecture.id)
    setDeleteError('')
    try {
      await deleteLecture(lecture.id)
      try { window.localStorage.removeItem(lectureDraftKey(teacherIsu, lecture.id)) } catch { /* Storage may be unavailable. */ }
      setLectures(previous => previous.filter(item => item.id !== lecture.id))
      setSelectedLectureId(previous => previous === lecture.id ? '' : previous)
      setCameraOverrideFor(previous => previous === lecture.id ? null : previous)
      void loadTeacherLectures()
    } catch (err) {
      const message = axios.isAxiosError<{ error?: string }>(err) && (err.response?.status ?? 500) < 500
        ? err.response?.data?.error
        : undefined
      setDeleteError(message || 'Не удалось удалить лекцию. Повторите попытку.')
      void loadTeacherLectures()
    } finally {
      setDeletingId(null)
    }
  }

  const trackedRun = (): LectureRun | null => currentLectureId.current === null
    ? lastStoppedRunRef.current
    : { lectureId: currentLectureId.current, runId: currentRunId.current }

  const isTrackedRun = (run: LectureRun) => {
    const tracked = trackedRun()
    return mountedRef.current && tracked?.lectureId === run.lectureId && tracked.runId === run.runId
  }

  // Keep only the identity. Summary export independently verifies completion and reads final data.
  const rememberForSummary = (run: LectureRun) => {
    if (run.runId) summaryRunsRef.current.set(`${run.lectureId}:${run.runId}`, run)
  }

  const storePending = () => {
    const observations = pendingUpsertsRef.current.filter(isTrackedRun)
    pendingUpsertsRef.current = []
    for (const observation of observations) {
      if (observation.name) usersByIdRef.current[observation.isu] = observation.name
    }
    stored.current = mergeAttendance(stored.current, observations)
  }

  const flushPending = () => {
    rafIdRef.current = null
    const detections = pendingDetectionsRef.current
    pendingDetectionsRef.current = null
    if (detections && currentRunId.current === null && currentLectureId.current !== null) {
      setDetections(detections)
    }
    storePending()
    setAttendance(stored.current)
  }

  const scheduleFlush = () => {
    if (rafIdRef.current === null) rafIdRef.current = window.requestAnimationFrame(flushPending)
  }

  const queueObservation = (lectureId: number, runId: string | null, observedAt: string, detection: Detection, requestId?: string) => {
    const observation = toObservation({ lectureId, runId }, observedAt, detection, requestId)
    if (!observation || !isTrackedRun(observation) || pendingStopRef.current) return
    pendingUpsertsRef.current.push(observation)
    if (pendingUpsertsRef.current.length >= 128) storePending()
    scheduleFlush()
  }

  const readSaved = async (run: LectureRun, signal?: AbortSignal) => {
    if (run.runId === null) return { observations: [], state: null, rejected: 0 }
    const { data } = await getRunObservations(run.lectureId, run.runId, signal)
    if (data.lecture_id !== run.lectureId || data.run_id !== run.runId) {
      throw new Error('Сервер вернул данные другого запуска')
    }
    const observations = data.observations.map(item => {
      const observation = savedObservation(run, item)
      if (!observation) throw new Error('В ответе недопустимое наблюдение')
      return observation
    })
    return { observations, state: data.state, rejected: data.rejected_count ?? 0 }
  }

  // A stop belongs to its run even after navigation. Only the latest workspace may
  // take over the shared camera and attendance state once that stop has settled.
  const resumeLookup = () => {
    if (sessionActionRef.current || (pendingStopRef.current && observationSync.current)) return
    const resume = deferredLookup.current
    deferredLookup.current = null
    resume?.()
  }

  const reconcileObservations = (run: LectureRun, waitForCompletion = false) => {
    cancelObservationSync()
    if (run.runId === null) return
    const controller = new AbortController()
    observationSync.current = controller
    const failFinalization = (state: 'error' | 'interrupted') => {
      if (controller.signal.aborted || pendingStopRef.current !== run || !isTrackedRun(run)) return
      cancelObservationSync()
      setRunStatus(state)
      setStopError(stopRetryMessage)
      resumeLookup()
    }
    if (waitForCompletion) {
      observationDeadline.current = window.setTimeout(
        () => failFinalization('error'), FINAL_OBSERVATIONS_TIMEOUT_MS,
      )
    }
    const refresh = async () => {
      observationTimer.current = null
      if (controller.signal.aborted || !isTrackedRun(run)) return
      try {
        const { observations, state, rejected } = await readSaved(run, controller.signal)
        if (controller.signal.aborted || !isTrackedRun(run)) return
        if (!waitForCompletion || state === 'interrupted') {
          const pending = pendingUpsertsRef.current.filter(isTrackedRun)
          pendingUpsertsRef.current = []
          replaceAttendance(mergeAttendance(stored.current, [...observations, ...pending]))
          setReconciledRun(run.runId)
          setRejectionWarning(rejectedWarning(rejected))
          setReadError(false)
          if (waitForCompletion) failFinalization('interrupted')
          return
        }
        if (state === 'completed' && pendingStopRef.current === run) {
          cancelObservationSync()
          pendingUpsertsRef.current = []
          rememberForSummary(run)
          pendingStopRef.current = null
          replaceAttendance(mergeAttendance({}, observations))
          setReconciledRun(run.runId)
          setReadError(false)
          setRejectionWarning(rejectedWarning(rejected))
          setRunStatus('stopped')
          void synchronizeLectureStatus(run.lectureId, 'completed')
          resumeLookup()
          return
        }
      } catch {
        // A subscription can be acknowledged before the backend registers its run.
        if (!controller.signal.aborted && isTrackedRun(run)) setReadError(true)
      }
      if (!controller.signal.aborted && isTrackedRun(run)) {
        observationTimer.current = window.setTimeout(() => { void refresh() }, 2000)
      }
    }
    void refresh()
  }

  const handleEventsRaw = async (raw: unknown, socket: WebSocket) => {
    try {
      let text: string
      if (typeof raw === 'string') text = raw
      else if (raw instanceof ArrayBuffer) text = new TextDecoder().decode(raw)
      else if (raw instanceof Blob) text = await raw.text()
      else return
      if (eventsSocketRef.current !== socket) return
      const lectureId = currentLectureId.current
      if (lectureId === null) return
      const runId = currentRunId.current
      const parsed = JSON.parse(text)
      if (!parsed) return
      if (parsed.lecture_id != null && Number(parsed.lecture_id) !== lectureId) return
      if (parsed.type === 'subscribed') {
        if (parsed.run_id != null && parsed.run_id !== runId) {
          recover.current()
          return
        }
        const subscription = subscriptionRef.current
        if (subscription && parsed.request_id === subscription.id && isTrackedRun(subscription.run)) {
          if (refreshAfterReconnect.current) recover.current(true)
          refreshAfterReconnect.current = false
          subscription.confirmed = true
          watchEvents(socket)
          setEventsConnected(true)
          reconcileObservations(subscription.run)
        }
        return
      }
      if ((parsed.run_id ?? null) !== runId || (runId && Number(parsed.lecture_id) !== lectureId)) return
      if (parsed.user) {
        if (runId && typeof parsed.observed_at !== 'string') return
        if (subscriptionRef.current?.confirmed) watchEvents(socket)
        queueObservation(lectureId, runId, parsed.observed_at ?? new Date().toISOString(), {
          user: parsed.user,
          group: parsed.group ?? parsed.user.group,
        }, typeof parsed.request_id === 'string' ? parsed.request_id : undefined)
        return
      }
      const batch = Array.isArray(parsed) ? parsed : parsed.detections
      if (runId === null && Array.isArray(batch)) {
        pendingDetectionsRef.current = batch
        const observedAt = new Date().toISOString()
        for (const detection of batch) queueObservation(lectureId, null, observedAt, detection)
        scheduleFlush()
      }
    } catch {
      // Ignore messages outside the events protocol.
    }
  }

  // MediaStream от CameraSender — кладём в локальный <video> для отображения.
  const handleStream = useCallback((stream: MediaStream | null) => {
    const v = videoRef.current
    const sourceChanged = stream !== null && stream !== lastVideoSourceRef.current
    if (stream) lastVideoSourceRef.current = stream
    if (!stream || sourceChanged) {
      // The preview may vanish while the same WebSocket is waiting for its camera.
      clearLocalFaces(sourceChanged)
      setDetections([])
    }
    if (!v) return
    if (v.srcObject !== stream) {
      v.srcObject = stream
    }
    setHasFrame(Boolean(stream))
  }, [clearLocalFaces])

  // Локальные bbox-ы лиц от face-tracking — рисуются canvas-overlay поверх <video>.
  const handleLocalDetections = useCallback((
    faces: FaceTrack['bbox'][],
    frameWh: [number, number],
    timestamp: number | null,
    tracks?: FaceTrack[],
    frame?: CameraFrameResult,
    cameraShift?: CameraShift,
    cameraProjection?: CameraShift,
  ) => {
    const previousHighestId = highestSeenTrackIdRef.current
    if (tracks) {
      for (const { id } of tracks) {
        highestSeenTrackIdRef.current = Math.max(highestSeenTrackIdRef.current, id)
      }
    }
    const now = performance.now()
    const expiresAt = frame ? frame.capturedAt + LOCAL_FACE_TTL_MS : now + LEGACY_FACE_TTL_MS
    if (frame) {
      if (expiresAt <= now) {
        frame.markDiscardedByAge()
        return
      }
      if (frame.sequence <= lastOverlaySequenceRef.current) return
      lastOverlaySequenceRef.current = frame.sequence
    }
    if (timestamp !== null && timestamp !== lastFrameTimestamp.current) {
      lastFrameTimestamp.current = timestamp
      setLastFrameReceivedAt(now)
      if (videoRef.current?.srcObject) setHasFrame(true)
    }
    const projection = freshProjection(projectionSourceRef.current, frame, frameWh, cameraProjection)
    projectionSourceRef.current = frame && tracks
      ? { sequence: frame.sequence, capturedAt: frame.capturedAt, frameWh, projection }
      : undefined
    if (tracks === undefined) {
      localTracksRef.current.clear()
      localFrameWh.current = frameWh[0] > 0 && frameWh[1] > 0 ? frameWh : undefined
      refreshLocalFaces(faces.length ? frame : undefined,
        faces.map(bbox => ({ bbox, expiresAt: frame ? expiresAt : Infinity })))
      return
    }
    if (frameWh[0] > 0 && frameWh[1] > 0) localFrameWh.current = frameWh
    if (frame && !tracks.length) return
    if (tracks.length) {
      const currentIds = new Set(tracks.map(track => track.id))
      const held = [...localTracksRef.current].filter(([id, track]) => !currentIds.has(id) && track.expiresAt > now)
      const pairs = held.map(([id, track]) => {
        // A shift covers one pair of JPEGs. Use it only for a box measured in its origin frame.
        const shift = track.inputSequence === cameraShift?.fromInputSequence ? cameraShift : undefined
        const [x, y, w, h] = track.bbox
        const bbox: FaceTrack['bbox'] = shift ? [x + shift.dx, y + shift.dy, w, h] : track.bbox
        return {
          id,
          compensated: shift !== undefined,
          matches: tracks.flatMap(fresh => {
            const kind = overlayDuplicate(bbox, fresh.bbox)
            return kind ? [{ id: fresh.id, kind }] : []
          }),
        }
      })
      for (const { id, compensated, matches } of pairs) {
        if (matches.length !== 1) continue
        const [match] = matches
        // IDs increase within a WebSocket and remain known after their boxes expire.
        if ((compensated || match.kind === 'overlap') && match.id <= previousHighestId) continue
        if (!pairs.some(other => other.id !== id && other.matches.some(candidate => candidate.id === match.id))) {
          localTracksRef.current.delete(id)
        }
      }
    }
    for (const { id, bbox } of tracks) {
      const last = localTracksRef.current.get(id)
      const previous = frame && last?.capturedAt !== undefined && last.expiresAt > now
        ? { bbox: last.bbox, capturedAt: last.capturedAt }
        : undefined
      const zoomed = previous && scaleChanged(bbox, previous.bbox)
      localTracksRef.current.set(id, {
        bbox, expiresAt, capturedAt: frame?.capturedAt, inputSequence: frame?.sequence,
        projection: zoomed ? undefined : projection,
        previous: zoomed || projection ? undefined : previous,
      })
    }
    refreshLocalFaces(frame)
  }, [refreshLocalFaces])

  // JSON events from face-tracking via CameraSender WebSocket
  const handleServerEvent = useCallback((event: Record<string, unknown>) => {
    if (!event) return
    if (event.type === 'auto_publish' || event.type === 'recognize_result') {
      // These are acknowledgements from face-tracking, not detections
      return
    }
    if (event.type === 'error') {
      console.warn('face-tracking error:', event.error)
      return
    }
  }, [])

  const handleCameraState = useCallback((state: CameraStreamState) => {
    if (state !== 'sending') {
      clearLocalFaces()
      pendingDetectionsRef.current = null
      setDetections([])
      lastFrameTimestamp.current = null
      if (mountedRef.current) setLastFrameReceivedAt(null)
    }
    if (sessionActionRef.current || currentLectureId.current === null) return
    if (state === 'error' || state === 'idle' || (state === 'connecting' && lookup?.resumeBlock)) {
      setRunStatus('error')
    }
  }, [clearLocalFaces, lookup?.resumeBlock])

  // A quiet lecture and a half-open connection look alike. Ask the same socket
  // to acknowledge its idempotent subscription before opening another one.
  const watchEvents = (socket: WebSocket, awaitingAck = false) => {
    if (idleTimer.current !== null) window.clearTimeout(idleTimer.current)
    idleTimer.current = window.setTimeout(() => {
      if (eventsSocketRef.current !== socket || currentLectureId.current === null || pendingStopRef.current) return
      setEventsConnected(false)
      refreshAfterReconnect.current = true
      if (awaitingAck || socket.readyState !== WebSocket.OPEN) {
        socket.close()
        return
      }
      subscribeOnSocket(socket, currentLectureId.current)
    }, awaitingAck ? 12_000 : 300_000)
  }

  const subscribeOnSocket = (socket: WebSocket, lectureId: number) => {
    const id = String(++subscriptionSequence.current)
    subscriptionRef.current = { id, run: { lectureId, runId: currentRunId.current } }
    watchEvents(socket, true)
    socket.send(JSON.stringify({ action: 'subscribe', lecture_id: lectureId.toString(), request_id: id }))
  }

  const connectEventsWs = () => {
    if (!mountedRef.current || subscriptionsRef.current.size === 0) return null
    if (eventsSocketRef.current && (eventsSocketRef.current.readyState === WebSocket.OPEN || eventsSocketRef.current.readyState === WebSocket.CONNECTING)) return eventsSocketRef.current
    try {
      const wsUrl = `${EVENTS_WS_BASE}/api/ws`
      const socket = new WebSocket(wsUrl)
      eventsSocketRef.current = socket
      socket.onopen = () => {
        if (eventsSocketRef.current !== socket) return
        subscriptionsRef.current.forEach(id => {
          subscribeOnSocket(socket, id)
        })
      }
      socket.onmessage = (ev: MessageEvent) => {
        if (eventsSocketRef.current !== socket) return
        void handleEventsRaw(ev.data, socket)
      }
      socket.onerror = () => {}
      socket.onclose = (event) => {
        if (eventsSocketRef.current !== socket) return
        eventsSocketRef.current = null
        if (idleTimer.current !== null) window.clearTimeout(idleTimer.current)
        idleTimer.current = null
        subscriptionRef.current = null
        cancelObservationSync()
        setEventsConnected(false)
        refreshAfterReconnect.current = true
        if (event?.code === 4401 || event?.code === 4403 || event?.code === 1008) {
          recover.current()
          return
        }
        if (subscriptionsRef.current.size > 0 && mountedRef.current) {
          if (reconnectTimerRef.current) window.clearTimeout(reconnectTimerRef.current)
          reconnectTimerRef.current = window.setTimeout(() => {
            reconnectTimerRef.current = null
            connectEventsWs()
          }, 2000)
        }
      }
      return socket
    } catch {
      return null
    }
  }

  const sendSubscribe = (lectureId: number) => {
    subscriptionsRef.current.add(lectureId)
    const socket = connectEventsWs()
    if (!socket) return
    if (socket.readyState === WebSocket.OPEN) subscribeOnSocket(socket, lectureId)
  }

  const sendUnsubscribe = (lectureId: number) => {
    subscriptionsRef.current.delete(lectureId)
    const socket = eventsSocketRef.current
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    try {
      socket.send(JSON.stringify({ action: 'unsubscribe', lecture_id: lectureId.toString() }))
    } catch { /* Closing a socket must not prevent the lecture stop request. */ }
  }

  const getLectureId = useCallback(() => currentLectureId.current, [])
  const getRunId = useCallback(() => currentRunId.current, [])

  const isCurrent = (request: AbortController) =>
    mountedRef.current && lookupRequest.current === request && !request.signal.aborted

  const cancelLookup = () => {
    if (sessionActionRef.current === 'retrying') {
      cameraSenderRef.current?.stop()
      sessionActionRef.current = null
      setRunStatus('error')
    }
    if (lookupRequest.current && sessionActionRef.current === lookupRequest.current && currentLectureId.current === null) {
      // A permission prompt can stay open indefinitely. It must not keep the next card busy.
      sessionActionRef.current = null
      setStartAttempt(null)
    }
    lookupRequest.current?.abort()
    lookupRequest.current = null
    deferredLookup.current = null
    sessionExport.current?.abort()
    lecturesExport.current?.abort()
  }

  const applyLocalResume = (server: ServerRun, request: AbortController) => {
    const resumeBlock = server.can_resume ? undefined : server.resume_block_reason ?? 'denied'
    setLookup({ lectureId: server.lecture_id, request, phase: 'ready', resumeBlock })
  }

  const checkRun = async (lectureId: number, intent: RunIntent) => {
    cancelLookup()
    const request = new AbortController()
    lookupRequest.current = request
    const update = (phase: Lookup['phase']) => {
      if (isCurrent(request)) setLookup({ lectureId, request, phase })
    }
    update('checking')
    setRemoteRun(null)
    if (sessionActionRef.current || (pendingStopRef.current && observationSync.current)) {
      // Navigation remains available. A deferred check never replays a start command.
      deferredLookup.current = () => {
        if (isCurrent(request)) void checkRun(lectureId, { action: 'open' })
      }
      return
    }

    let server: ServerRun
    try {
      server = await getServerRun(lectureId, request.signal)
    } catch {
      update('unavailable')
      return
    }
    if (!isCurrent(request)) return
    const tracked = trackedRun()
    const same = tracked?.lectureId === lectureId && tracked.runId === server.run_id
    const pending = pendingStopRef.current
    if (tracked && tracked.lectureId !== lectureId && (pending || currentLectureId.current !== null)) {
      // A failed stop remains attached to its original card, including its retry.
      update('ready')
      return
    }
    if (same && server.state === 'running' && currentLectureId.current !== null) {
      applyLocalResume(server, request)
      if (server.can_resume && intent.action === 'retry' && intent.runId === server.run_id && !pending) {
        await reconnectVideo(lectureId, request)
      }
      return
    }
    const alreadyFinalized = same && !pending && currentLectureId.current === null
    if (pending && !same && server.run_id === null) {
      // With no replacement run, preserve the pending stop until its result is confirmed.
      try {
        const { state } = await readSaved(pending, request.signal)
        if (!isCurrent(request)) return
        if (state !== 'completed' || !pending.runId) throw new Error(stopRetryMessage)
      } catch {
        update('unavailable')
        return
      }
    }
    if (tracked?.lectureId === lectureId && (currentLectureId.current !== null || pending)) {
      // A different tab can stop this run and start the next without a local /end.
      if (!same) rememberForSummary(tracked)
      subscriptionsRef.current.delete(lectureId)
      closeEventsWs()
      currentLectureId.current = null
      currentRunId.current = null
      pendingStopRef.current = null
      cameraSenderRef.current?.stop()
      setSession(null)
      setStopError('')
      setRunStatus('idle')
    }

    const join = intent.action === 'join' && server.state === 'running' && server.can_resume
      && (intent.runId === null || intent.runId === server.run_id)
    const create = intent.action === 'create' && (server.state === 'none' || server.state === 'completed')
    if (!pending && (join || create)) {
      update('ready')
      await startSession(lectureId, join ? server.run_id : null, request)
      return
    }

    update('ready')
    if (intent.action !== 'open') void loadTeacherLectures()
    if (server.state === 'none' || server.state === 'running') {
      if (tracked?.lectureId === lectureId) {
        setSession(null)
        lastStoppedRunRef.current = null
      }
      if (server.state === 'running') setRemoteRun(server)
      return
    }
    if (alreadyFinalized && server.state === 'completed') return
    // Restore a detached run without a video socket, /start, or a call to getUserMedia.
    const run = { lectureId, runId: server.run_id }
    lastStoppedRunRef.current = run
    pendingStopRef.current = run
    pendingUpsertsRef.current = []
    setStartAttempt(null)
    setSession({ lectureId, active: false })
    setReconciledRun(null)
    setReadError(false)
    replaceAttendance({})
    setArchiveWarning('')
    setRejectionWarning('')
    if (server.state === 'completed') {
      setStopError('')
      setRunStatus('finalizing')
      reconcileObservations(run, true)
    } else {
      setRunStatus('error')
      setStopError(server.cleanup_pending
        ? 'Отметки сохранены. Повторите остановку для завершения очистки и закрытия архива.'
        : 'Остановка ещё не подтверждена. Повторите остановку лекции.')
    }
  }

  const startSession = async (lectureId: number, expectedRunId: string | null, request: AbortController) => {
    if (sessionActionRef.current || currentLectureId.current !== null || pendingStopRef.current) return
    sessionActionRef.current = request
    let submitted = false
    let recheck = false
    let startedLectureId: number | null = null
    try {
      setStartAttempt({ lectureId, status: 'starting' })
      const sender = cameraSenderRef.current
      if (!sender) throw new Error('Камера ещё не готова к запуску')
      const preferredCamera = cameraOverrideFor === lectureId
        ? undefined
        : lectures.find(lecture => lecture.id === lectureId)?.camera
      await sender.prepare(preferredCamera)
      if (!isCurrent(request)) return
      submitted = true
      const { data } = await startLectureFrame(lectureId, expectedRunId, request.signal)
      if (!isCurrent(request)) return
      if ((data.lecture_id !== lectureId && data.lecture_id !== String(lectureId))
        || data.ok !== true || !isRunId(data.run_id) || (expectedRunId && data.run_id !== expectedRunId)) {
        throw new Error('Сервер вернул другой запуск')
      }
      const finalId = lectureId
      startedLectureId = finalId
      cancelObservationSync()
      currentLectureId.current = finalId
      currentRunId.current = data.run_id
      pendingUpsertsRef.current = []
      pendingDetectionsRef.current = null
      lastFrameTimestamp.current = null
      setLastFrameReceivedAt(null)
      setReconciledRun(null)
      setReadError(false)
      refreshAfterReconnect.current = false
      void synchronizeLectureStatus(finalId, 'running')
      setStartAttempt(null)
      setRunStatus('starting')
      setStopError('')
      setArchiveWarning('')
      setRejectionWarning('')
      setRemoteRun(null)
      setSession({ lectureId: finalId, active: true })
      lastStoppedRunRef.current = null

      // Connect events WebSocket (backend → frontend for recognition results)
      sendSubscribe(finalId)

      replaceAttendance({})
      setDetections([])
      await sender.start()
      if (!mountedRef.current) return
      if (!sender.isRunning()) throw new Error('Видеопоток прервался при запуске')
      setRunStatus('running')
    } catch (err: unknown) {
      if (!isCurrent(request) && startedLectureId === null) return
      if (!mountedRef.current) return
      cameraSenderRef.current?.stop()
      setStartAttempt(startedLectureId === null && !submitted ? { lectureId, status: 'error' } : null)
      if (startedLectureId !== null) {
        subscriptionsRef.current.delete(startedLectureId)
        closeEventsWs()
        setRunStatus('error')
      } else if (submitted) {
        recheck = axios.isAxiosError(err) && err.response?.status === 409
        if (!recheck) setLookup({ lectureId, request, phase: 'unavailable' })
        return
      }
      alert((startedLectureId === null ? 'Не удалось запустить лекцию: ' : 'Не удалось запустить видеопоток: ') + lectureErrorMessage(err) +
        (startedLectureId !== null ? '. Нажмите «Подключить видео повторно» или «Остановить лекцию».' : ''))
    } finally {
      if (sessionActionRef.current === request) {
        sessionActionRef.current = null
        if (recheck && isCurrent(request)) void checkRun(lectureId, { action: 'open' })
        else resumeLookup()
      }
    }
  }

  const currentLookup = () => !catalogOpen && lookup?.lectureId === selectedLectureId && isCurrent(lookup.request)
  const ready = () => currentLookup() && lookup?.phase === 'ready'
  const reconnectVideo = async (lectureId: number, request: AbortController) => {
    sessionActionRef.current = 'retrying'
    setRunStatus('starting')
    try {
      const sender = cameraSenderRef.current
      if (!sender) throw new Error('Камера ещё не готова к запуску')
      sendSubscribe(lectureId)
      await sender.start()
      if (!isCurrent(request)) return
      if (!sender.isRunning()) throw new Error('Видеопоток прервался при подключении')
      setRunStatus('running')
    } catch (err: unknown) {
      if (!isCurrent(request)) return
      cameraSenderRef.current?.stop()
      setRunStatus('error')
      alert('Не удалось подключить видео: ' + lectureErrorMessage(err))
    } finally {
      if (isCurrent(request)) {
        sessionActionRef.current = null
        resumeLookup()
      }
    }
  }

  const stopSession = async (displayed: LectureRun | null, remote = false) => {
    if (!ready() || sessionActionRef.current || !displayed || displayed.lectureId !== selectedLectureId) return
    if (remote) {
      if (pendingStopRef.current || currentLectureId.current !== null || displayed.runId !== remoteRun?.run_id) return
      lastStoppedRunRef.current = displayed
      pendingStopRef.current = displayed
      setRemoteRun(null)
      setSession({ lectureId: displayed.lectureId, active: false })
      setReconciledRun(null)
      setReadError(false)
      replaceAttendance({})
      setArchiveWarning('')
      setRejectionWarning('')
    }
    const pending = pendingStopRef.current
    if (pending ? observationSync.current !== null : currentLectureId.current === null) return
    const run = pending ?? trackedRun()
    if (!run || run.lectureId !== selectedLectureId || run.runId !== displayed.runId || !isTrackedRun(run)) return
    storePending()
    setAttendance(stored.current)
    pendingStopRef.current = run
    sessionActionRef.current = 'stopping'
    sessionExport.current?.abort()
    lecturesExport.current?.abort()
    setStopError('')
    statusSync.current?.abort()
    setRunStatus('stopping')
    try {
      cameraSenderRef.current?.stop()
      sendUnsubscribe(run.lectureId)
      closeEventsWs()
      const { data } = await endLectureFrame(run)
      if ((data.run_id !== undefined && data.run_id !== run.runId)
        || (data.lecture_id !== undefined && Number(data.lecture_id) !== run.lectureId)) {
        throw new Error('Сервер подтвердил другой запуск')
      }
      if (!isTrackedRun(run)) return
      setArchiveWarning(data.archive_error ? 'Не удалось завершить архивацию лекции.' : '')
      lastStoppedRunRef.current = run
      currentLectureId.current = null
      currentRunId.current = null
      setSession({ lectureId: run.lectureId, active: false })
      if (run.runId === null) {
        const presentIds = sessionAttendanceRef.current[run.lectureId] ??= new Set<string>()
        for (const isu of Object.keys(stored.current)) presentIds.add(isu)
        for (const observation of pendingUpsertsRef.current.filter(isTrackedRun)) {
          presentIds.add(observation.isu)
          if (observation.name) usersByIdRef.current[observation.isu] = observation.name
        }
        pendingStopRef.current = null
        setRunStatus('stopped')
        void synchronizeLectureStatus(run.lectureId, 'completed')
      } else {
        setRunStatus('finalizing')
        reconcileObservations(run, true)
      }
    } catch (err: unknown) {
      if (!isTrackedRun(run)) return
      setRunStatus('error')
      setStopError(String(lectureErrorMessage(err)))
    } finally {
      sessionActionRef.current = null
      if (isTrackedRun(run)) {
        setDetections([])
        clearLocalFaces()
        lastFrameTimestamp.current = null
        setLastFrameReceivedAt(null)
        if (videoRef.current) videoRef.current.srcObject = null
        setHasFrame(false)
      }
      resumeLookup()
    }
  }

  const showSession = session?.lectureId === selectedLectureId && preparingId === null
  const stopping = status === 'stopping' || status === 'finalizing' || Boolean(stopError)
  const remote = remoteRun?.lecture_id === selectedLectureId ? remoteRun : null
  const displayedRun = showSession ? trackedRun() : null
  const resumeBlock = showSession && activeLectureId !== null && !stopping ? lookup?.resumeBlock : undefined
  useLayoutEffect(() => {
    if (!resumeBlock) return
    const sender = cameraSenderRef.current
    // A disconnected socket can schedule an automatic retry even after the archive check.
    if (resumeBlock === 'archive_unavailable' && runStatus === 'running' && sender?.isRunning()) return
    sender?.stop()
  }, [resumeBlock, runStatus])
  const retryVideo = () => {
    if (!ready() || resumeBlock || sessionActionRef.current || pendingStopRef.current ||
      !displayedRun?.runId || displayedRun.lectureId !== currentLectureId.current || !isTrackedRun(displayedRun)) return
    return checkRun(displayedRun.lectureId, { action: 'retry', runId: displayedRun.runId })
  }
  const canExport = () => ready() && !sessionActionRef.current && !pendingStopRef.current &&
    currentLectureId.current === null && status !== 'starting' && !stopping && !remote
  const exportBlocked = !canExport()
  const pendingExportMessage = 'Сервер ещё завершает запуск. Повторите выгрузку после завершения.'

  const exportRows = (entries: Record<string, AttendanceEntry>, journal?: LectureJournal) => {
    const saved = new Map(journal?.items.map(item => [item.isu, item]))
    return Object.values(entries).map(({ isu, name, patronymic, lastSeen, history }) => {
      const row = saved.get(isu)
      return {
        id: isu, name: [name || isu, patronymic].filter(Boolean).join(' '),
        presentUs: row?.present_us ?? history.totalUs,
        count: row?.detection_count ?? history.times.length, lastSeen: row?.last_seen_at ?? lastSeen,
      }
    })
  }
  const exportInfo = async (run: LectureRun, rejected: number, signal: AbortSignal) => {
    const journal = run.runId ? await getCompletedJournal(run.lectureId, run.runId, signal) : undefined
    return {
      ...run, journal, rejected: Math.max(rejected, journal?.rejected_count ?? 0),
      zone: journal?.time_zone ?? lectures.find(l => l.id === run.lectureId)?.time_zone ?? siteZone,
    }
  }

  const exportCurrentSession = async () => {
    const run = trackedRun()
    if (!canExport() || !showSession || !run || run.lectureId !== selectedLectureId) return
    sessionExport.current?.abort()
    const controller = new AbortController()
    sessionExport.current = controller
    const stillSelected = () => canExport() && !controller.signal.aborted && isTrackedRun(run)
    try {
      const { observations: saved, state, rejected } = await readSaved(run, controller.signal)
      if (!stillSelected()) return
      if (run.runId && lastStoppedRunRef.current?.runId === run.runId && state !== 'completed') {
        alert(pendingExportMessage)
        return
      }
      const entries = run.runId && lastStoppedRunRef.current?.runId === run.runId
        ? mergeAttendance({}, saved)
        : mergeAttendance(attendance, [...pendingUpsertsRef.current.filter(isTrackedRun), ...saved])
      const info = await exportInfo(run, rejected, controller.signal)
      if (stillSelected()) exportAttendanceToXlsx(exportRows(entries, info.journal), 'lecture_session.csv', info)
    } catch (error) {
      if (stillSelected()) alert('Не удалось получить наблюдения для выгрузки: ' + lectureErrorMessage(error))
    } finally {
      if (sessionExport.current === controller) sessionExport.current = null
    }
  }

  const exportByLectures = async () => {
    if (!canExport()) return
    lecturesExport.current?.abort()
    const controller = new AbortController()
    lecturesExport.current = controller
    const stillSelected = () => canExport() && !controller.signal.aborted
    try {
      const sessions = Object.fromEntries(Object.entries(sessionAttendanceRef.current)
        .map(([id, students]) => [id, new Set(students)]))
      const names = { ...usersByIdRef.current }
      const details: SessionDetail[] = []
      for (const run of summaryRunsRef.current.values()) {
        const { observations: saved, state, rejected } = await readSaved(run, controller.signal)
        if (!stillSelected()) return
        if (state !== 'completed') {
          alert(`Лекция №${run.lectureId}. ${pendingExportMessage}`)
          return
        }
        const students = sessions[run.lectureId] ??= new Set<string>()
        const info = await exportInfo(run, rejected, controller.signal)
        if (!stillSelected()) return
        const rows = exportRows(mergeAttendance({}, saved), info.journal)
        details.push({ ...info, rows })
        for (const row of rows) {
          students.add(row.id)
          names[row.id] = row.name
        }
      }
      if (stillSelected()) {
        exportSessionsToXlsx(sessions, names, 'attendance_by_lecture.csv', details)
      }
    } catch (error) {
      if (stillSelected()) {
        alert(`Не удалось получить наблюдения для сводки: ${lectureErrorMessage(error)}. Повторите выгрузку.`)
      }
    } finally {
      if (lecturesExport.current === controller) lecturesExport.current = null
    }
  }

  const selected = lectures.find(l => l.id === selectedLectureId)
  const busy = activeLectureId !== null || status === 'starting' || stopping
  const visibleStatus = startAttempt?.lectureId === selectedLectureId
    ? startAttempt.status
    : showSession ? runStatus : remote?.can_resume ? 'running' : 'idle'
  const lectureId = !catalogOpen && selectedLectureId !== '' ? selectedLectureId : undefined
  const runId = ready() ? (displayedRun?.runId ?? remote?.run_id ?? undefined) : undefined
  const phase = !showSession ? 'watch' : stopError ? 'retry' : stopping ? 'stopping' :
    runStatus === 'stopped' ? 'final' : 'watch'
  const { data: snapshot, error: journalError, tick, now, elapsedUs, refresh: refreshJournal } =
    useLectureJournal(lectureId, runId, phase)
  const exact = !!runId && runId === reconciledRun && showSession && !stopping
  const merged = useMemo(() => {
    if (!snapshot || !showSession || !runId) return snapshot
    const live = liveJournal(snapshot, attendance, exact)
    // The journal can finish before the final saved-events read has succeeded.
    return phase === 'stopping' && live.state === 'completed' ? { ...live, state: 'stopping' as const } : live
  }, [snapshot, attendance, exact, showSession, runId, phase])
  const journal = useMemo(() => {
    if (!merged) return undefined
    const active = phase === 'watch' && merged.state === 'running' && !merged.run?.drain_requested_at
    const duration = merged.actual_duration_us
    const actual_duration_us = active && duration != null ? duration + elapsedUs : duration
    const incompleteRead = journalError || (showSession && (readError || !!rejectionWarning)) ||
      (phase !== 'final' && stopping && merged.assessment === 'final')
    if (incompleteRead) return {
      ...merged, actual_duration_us, assessment: 'incomplete' as const,
      issues: [...new Set([...merged.issues, rejectionWarning ? 'rejected' : 'unsynced'])],
    }
    return actual_duration_us === duration ? merged : { ...merged, actual_duration_us }
  }, [merged, elapsedUs, phase, showSession, readError, rejectionWarning, journalError, stopping])
  const verified = lookup?.phase === 'ready' && preparingId === null
  const healthy = isStreamHealthy(lastFrameReceivedAt, eventsConnected, tick) && Number.isFinite(now)
  const incomplete = !!journalError || !verified || (showSession && (readError || !!rejectionWarning ||
    stopping || status === 'interrupted'))
  const timer = lookup?.phase === 'unavailable' ? 'Время —' : !verified ? 'Уточняем время…'
    : timerLabel(journal, now, phase, !!runId, selected?.status)

  // No camera or start action on visibility changes. Revalidate the identity before
  // resuming a detached workspace, and never interrupt a pending final read.
  const recover = useRef<(subscribed?: boolean) => void>(() => {})
  const refreshWorkspace = useCallback(() => recover.current(), [])
  useLayoutEffect(() => {
    recover.current = (subscribed = false) => {
      if (lectureId === undefined || !lookup || !isCurrent(lookup.request)) return
      if (sessionActionRef.current || pendingStopRef.current) {
        refreshJournal()
        return
      }
      if (lookup.phase === 'unavailable') {
        void checkRun(lectureId, { action: 'open' })
        return
      }
      if (!ready()) return
      const request = lookup.request
      const sequence = ++recoverySequence.current
      void getServerRun(lectureId, request.signal).then(result => {
        if (sequence !== recoverySequence.current || !isCurrent(request) || sessionActionRef.current || pendingStopRef.current) return
        if ((result.run_id ?? undefined) !== runId ||
            (result.state === 'running' && phase === 'final') ||
            (runId && result.state !== 'running' && phase !== 'final')) {
          void checkRun(lectureId, { action: 'open' })
          return
        }
        if (result.state === 'running') {
          if (remote) setRemoteRun(result)
          else if (currentLectureId.current === lectureId && currentRunId.current === result.run_id) {
            applyLocalResume(result, request)
          }
        }
        refreshJournal()
        if (!subscribed && runId && currentRunId.current === runId) reconcileObservations({ lectureId, runId })
      }).catch(() => {
        if (sequence === recoverySequence.current && isCurrent(request)) {
          setReadError(true)
          refreshJournal()
        }
      })
    }
  })
  useEffect(() => {
    let scheduled: number | undefined
    const resume = () => {
      if (scheduled !== undefined) return
      scheduled = window.setTimeout(() => {
        scheduled = undefined
        recover.current()
      }, 0)
      if (currentLectureId.current !== null && !pendingStopRef.current) {
        clearLocalFaces(false)
        setDetections([])
        setLastFrameReceivedAt(null)
        setHasFrame(false)
        const canvas = canvasRef.current
        canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
      }
    }
    const visible = () => { if (!document.hidden) resume() }
    const restored = (event: PageTransitionEvent) => { if (event.persisted) resume() }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('online', resume)
    window.addEventListener('pageshow', restored)
    document.addEventListener('resume', visible)
    return () => {
      window.clearTimeout(scheduled)
      document.removeEventListener('resume', visible)
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('online', resume)
      window.removeEventListener('pageshow', restored)
    }
  }, [clearLocalFaces])

  const dialog = useMemo(() => {
    if (!analytics) return null
    if (analytics === 'period') return <TeacherAnalyticsDialog onClose={() => setAnalytics(null)} />
    const sameRun = analytics.runId === runId && analytics.lecture.id === lectureId
    const live = sameRun ? journal : undefined
    return <TeacherAnalyticsDialog
      onClose={() => setAnalytics(null)}
      previewControls={previewControls}
      context={{
        ...analytics, live, incomplete: !sameRun || incomplete,
        streaming: sameRun && eventsConnected && phase === 'watch',
        onRefresh: refreshWorkspace,
        active: sameRun && !!runId && phase !== 'final' && live?.state !== 'completed' && live?.state !== 'interrupted',
      }}
    />
  }, [analytics, runId, lectureId, journal, phase, incomplete, eventsConnected, previewControls, refreshWorkspace])

  const fallback = useMemo(() => {
    if (journal && !journalError && (verified || lookup?.phase === 'unavailable')) return null
    const known = new Map<string, { isu: string; name: string; last: string; duration: string }>()
    if (verified && journal) {
      for (const row of journal.items) {
        if (row.last_seen_at) known.set(row.isu, {
          isu: row.isu, name: [row.last_name, row.first_name, row.patronymic].filter(Boolean).join(' '),
          last: row.last_seen_at, duration: formatPresence(row.present_us, row.detection_count),
        })
      }
    }
    if (showSession && runId) {
      for (const entry of Object.values(attendance)) {
        if (!known.has(entry.isu)) known.set(entry.isu, {
          isu: entry.isu, name: [entry.name || entry.isu, entry.patronymic].filter(Boolean).join(' '),
          last: entry.lastSeen, duration: formatPresence(entry.history.totalUs, entry.history.times.length),
        })
      }
    }
    const students = [...known.values()]
    return (
      <div className="workspace-attendance-empty">
        <strong>{journalError || 'Загружаем журнал…'}</strong>
        <span role="status">{journalError ? 'Состав групп не подтверждён.' : 'Уточняем состав и состояние занятия.'}</span>
        {journalError && <button className="btn" onClick={runId ? refreshWorkspace : refreshJournal}>Повторить</button>}
        <section aria-label="Известные отметки">
          Известные отметки <span className="badge">{students.length}</span>
          {students.map(student => (
            <p key={student.isu}>
              <strong>{student.name} · ИСУ {student.isu}</strong>
              <br />{formatSeen(student.last, selected?.date || student.last, journal?.time_zone)}
              {' · '}{student.duration}
            </p>
          ))}
        </section>
      </div>
    )
  }, [journal, journalError, showSession, runId, attendance, refreshJournal, refreshWorkspace, selected?.date, verified, lookup?.phase])
  const otherPending = pendingStopRef.current && pendingStopRef.current.lectureId !== selectedLectureId
    ? lectures.find(item => item.id === pendingStopRef.current?.lectureId) : null

  const openLecture = (lecture: Lecture, intent: RunIntent) => {
    catalogReturn.current = { scrollY: window.scrollY, lectureId: lecture.id, trigger: document.activeElement }
    setSelectedLectureId(lecture.id)
    setCatalogOpen(false)
    void checkRun(lecture.id, intent)
  }

  return (
    <div ref={pageRef} className="lecture-page layout-wide">
      {statusSyncError && <p role="alert">{statusSyncError}</p>}
      <TeacherLectureList
        hidden={!catalogOpen}
        lectures={lectures}
        error={listError}
        deleteError={deleteError}
        loading={loading}
        busy={busy || deletingId !== null}
        canBrowseWhileBusy={stopping && deletingId === null}
        deletingId={deletingId}
        activeId={preparingId ?? activeLectureId}
        syncingId={syncingLectureId}
        onRetry={() => { void loadTeacherLectures() }}
        onCreate={() => setForm({})}
        onAnalytics={lecture => setAnalytics(lecture ? { lecture, lectures } : 'period')}
        onEdit={lecture => setForm({ lecture })}
        onDelete={lecture => { void removeLecture(lecture) }}
        onOpen={lecture => openLecture(lecture, { action: 'open' })}
        onStart={openLecture}
      />
      <LectureWorkspace
        hidden={catalogOpen}
        lecture={selected}
        timer={timer}
        timeZone={journal?.time_zone ?? selected?.time_zone}
        syncing={syncingLectureId === selected?.id}
        onBack={() => {
          cancelLookup()
          setLookup(null)
          if (currentLectureId.current === null) cameraSenderRef.current?.stop()
          setCatalogOpen(true)
          void loadTeacherLectures()
        }}
        camera={
          <CameraSender
            ref={cameraSenderRef}
            getLectureId={getLectureId}
            getRunId={getRunId}
            frameWsBase={FRAME_WS_BASE}
            onLocalDetections={handleLocalDetections}
            onServerEvent={handleServerEvent}
            onStream={handleStream}
            onStateChange={handleCameraState}
            onDeviceSelect={() => setCameraOverrideFor(selected?.id ?? null)}
            autoPreview={false}
            showControls={false}
            disabled={!ready() || !!resumeBlock || remote?.can_resume === false || status === 'starting' || stopping}
          />
        }
        actions={<>
          {otherPending && stopError && (
            <p role="status">
              Не удалось завершить лекцию «{otherPending.subject_name}».
              <button className="btn secondary" onClick={() => openLecture(otherPending, { action: 'open' })}>
                Вернуться к остановке
              </button>
            </p>
          )}
          {lookup?.phase === 'unavailable' && selectedLectureId !== '' ? (
            <>
              <p role="alert">Не удалось проверить запуск. Повторите проверку перед продолжением.</p>
              <button className="btn secondary" onClick={() => currentLookup() && checkRun(selectedLectureId, { action: 'open' })}>Повторить проверку</button>
            </>
          ) : showSession && (activeLectureId !== null || stopping) ? (
            <button className="btn secondary" onClick={() => stopSession(displayedRun)}
              disabled={!ready() || status === 'starting' || status === 'stopping' || status === 'finalizing'}>
              {stopError ? 'Повторить остановку' : 'Остановить лекцию'}
            </button>
          ) : (
            <button
              className="btn primary"
              onClick={() => {
                if (!ready() || busy || selectedLectureId === '' || syncingLectureId === selectedLectureId
                  || pendingStopRef.current || sessionActionRef.current || remote?.can_resume === false) return
                void checkRun(selectedLectureId, remote
                  ? { action: 'join', runId: remote.run_id }
                  : { action: 'create' })
              }}
              disabled={!ready() || busy || !selected || syncingLectureId === selected.id || remote?.can_resume === false}
            >
              {remote ? 'Подключиться' : 'Начать лекцию'}
            </button>
          )}
          {lookup?.phase === 'checking' && <p role="status">Проверяем состояние запуска…</p>}
          {remote && (
            <>
              <p role="status">{remote.can_resume
                ? 'Лекция уже идёт. Можно подключиться или остановить её без камеры.'
                : remote.resume_block_reason === 'archive_unavailable' ? archiveRetry
                : 'Съёмка прервана. Завершите текущий запуск перед новым.'}</p>
              <button className="btn secondary" disabled={!ready() || busy}
                onClick={() => stopSession({ lectureId: remote.lecture_id, runId: remote.run_id }, true)}>
                Остановить лекцию
              </button>
            </>
          )}
          {showSession && rejectionWarning && <p role="alert">{rejectionWarning}</p>}
          {resumeBlock === 'archive_unavailable' && (
            <p role="status">{runStatus === 'running'
              ? 'Архив лекции временно недоступен. Съёмка продолжается.'
              : archiveRetry}</p>
          )}
          {resumeBlock === 'denied' && (
            <p role="status">Съёмка прервана. Сервер не разрешает подключить видео повторно. Остановите лекцию.</p>
          )}
          {showSession && visibleStatus === 'error' && activeLectureId !== null && !stopError && !resumeBlock && (
            <button className="btn primary" disabled={!ready()} onClick={retryVideo}>Подключить видео повторно</button>
          )}
          <div className="lecture-status">Статус: <strong>{sessionLabels[visibleStatus]}</strong></div>
          {showSession && (stopError || archiveWarning) && (
            <p role="alert">{stopError || archiveWarning}</p>
          )}
        </>}
        analytics={
          <button
            className="btn primary workspace-analytics"
            disabled={!selected || lookup?.phase === 'checking' || preparingId !== null}
            aria-haspopup="dialog"
            onClick={event => {
              event.currentTarget.focus({ preventScroll: true })
              if (selected) setAnalytics({ lecture: selected, lectures, runId })
            }}
          >Аналитика</button>
        }
        reports={<>
          <small className="workspace-export-note">Все распознанные без фильтров. Сводка по лекциям включает завершённые запуски этой вкладки.</small>
          <button
            className="btn"
            onClick={exportCurrentSession}
            disabled={exportBlocked || !showSession}
            title={!showSession ? 'Сначала запустите лекцию или подключитесь к ней' : undefined}
          >Скачать .csv (сессия)</button>
          <button className="btn" onClick={exportByLectures} disabled={exportBlocked}>Скачать .csv (по лекциям)</button>
        </>}
        video={<>
          <video
            ref={videoRef}
            className="video-img"
            aria-label="Трансляция с камеры"
            tabIndex={-1}
            autoPlay
            muted
            playsInline
            style={{ display: hasFrame ? '' : 'none' }}
          />
          <canvas ref={canvasRef} className="video-canvas" />
          {!hasFrame && <LectureVideoPlaceholder />}
        </>}
        attendance={<>
          {fallback}
          {journal && (
            <div className="workspace-journal" hidden={!!fallback}>
              <LectureJournalTable
                key={journal.lecture_id}
                journal={journal}
                now={now}
                healthy={healthy}
                onRefresh={refreshWorkspace}
                incomplete={incomplete}
              />
            </div>
          )}
        </>}
      />

      {form && teacherIsu && (
        <LectureForm
          key={lectureDraftKey(teacherIsu, form.lecture?.id)}
          teacherIsu={teacherIsu}
          lecture={form.lecture}
          onClose={() => {
            setForm(null)
            if (form.lecture) void loadTeacherLectures()
          }}
          onSaved={onLectureSaved}
        />
      )}

      {dialog}

    </div>
  )
}

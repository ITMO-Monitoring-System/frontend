import type { Lecture } from '../types'

export type LectureFormValues = {
  date: string
  duration: string
  subject: string
  room: string
  camera: string
  departmentIds: number[]
  groupOverrides: Partial<Record<number, string[]>>
}

type LectureDraft = {
  base: LectureFormValues | null
  values: LectureFormValues
}

const lectureFields = ['duration', 'subject', 'room', 'camera'] as const

export function lectureDraftKey(teacherIsu: string, lectureId?: number) {
  return `lecture-draft:v1:${encodeURIComponent(teacherIsu)}:${lectureId ?? 'new'}`
}

export function lectureFormValues(lecture?: Lecture): LectureFormValues {
  const start = lecture && new Date(lecture.date)
  const date = start
    ? new Date(start.getTime() - start.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
    : ''

  return {
    date,
    duration: String(lecture?.duration_minutes ?? 90),
    subject: lecture ? String(lecture.subject_id) : '',
    room: lecture?.room ?? '',
    camera: lecture?.camera ?? '',
    departmentIds: lecture?.department_ids ?? [],
    groupOverrides: lecture
      ? Object.fromEntries(lecture.department_ids.map(id => [id, lecture.group_ids]))
      : {},
  }
}

function isLectureFormValues(value: unknown): value is LectureFormValues {
  if (!value || typeof value !== 'object') return false
  const fields = value as Record<string, unknown>
  const { departmentIds, groupOverrides } = fields
  return typeof fields.date === 'string' &&
    lectureFields.every(field => typeof fields[field] === 'string') &&
    Array.isArray(departmentIds) &&
    departmentIds.every(id => Number.isSafeInteger(id) && id > 0) &&
    !!groupOverrides && typeof groupOverrides === 'object' && !Array.isArray(groupOverrides) &&
    Object.values(groupOverrides).every(
      codes => Array.isArray(codes) && codes.every(code => typeof code === 'string')
    )
}

export function readLectureDraft(stored: string | null): LectureDraft | null {
  if (!stored) return null
  try {
    const saved = JSON.parse(stored)
    if (isLectureFormValues(saved)) return { base: null, values: saved }
    if (isLectureFormValues(saved?.base) && isLectureFormValues(saved.values)) return saved
    return null
  } catch {
    return null
  }
}

export function lectureDraftNeedsReview(draft: LectureDraft, current: LectureFormValues) {
  return JSON.stringify(draft.base) !== JSON.stringify(current)
}

// Drafts store one local timestamp, but the day and start time are edited independently.
function mergeSchedule(base: string, draft: string, current: string) {
  const [baseDay, baseTime = ''] = base.split('T')
  const [draftDay, draftTime = ''] = draft.split('T')
  const [currentDay, currentTime = ''] = current.split('T')
  const day = draftDay === baseDay ? currentDay : draftDay
  const time = draftTime === baseTime ? currentTime : draftTime
  return day || time ? day + 'T' + time : ''
}

export function applyLectureDraft(draft: LectureDraft, current: LectureFormValues): LectureFormValues {
  const { base, values } = draft
  if (!base) return values

  const updated = { ...current, date: mergeSchedule(base.date, values.date, current.date) }
  for (const field of lectureFields) {
    if (values[field] !== base[field]) updated[field] = values[field]
  }
  if (
    JSON.stringify(values.departmentIds) !== JSON.stringify(base.departmentIds) ||
    JSON.stringify(values.groupOverrides) !== JSON.stringify(base.groupOverrides)
  ) {
    updated.departmentIds = values.departmentIds
    updated.groupOverrides = values.groupOverrides
  }
  return updated
}

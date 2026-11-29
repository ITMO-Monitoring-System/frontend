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

export function readLectureDraft(storage: Storage, key: string): LectureFormValues | null {
  const stored = storage.getItem(key)
  if (!stored) return null
  try {
    const values = JSON.parse(stored)
    if (
      !values ||
      !['date', 'duration', 'subject', 'room', 'camera'].every(key => typeof values[key] === 'string') ||
      !Array.isArray(values.departmentIds) ||
      !values.departmentIds.every((id: unknown) => Number.isSafeInteger(id) && Number(id) > 0) ||
      !values.groupOverrides ||
      typeof values.groupOverrides !== 'object' ||
      Array.isArray(values.groupOverrides) ||
      !Object.values(values.groupOverrides).every(
        codes => Array.isArray(codes) && codes.every(code => typeof code === 'string')
      )
    ) return null
    return values
  } catch {
    return null
  }
}

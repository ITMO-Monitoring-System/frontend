import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import axios from 'axios'
import './teacher-catalog.css'
import {
  createLecture, getGroupByCode, listDepartments, listGroupsByDepartment, listSubjects, updateLecture,
} from '../services/api'
import type { Department, Group, Lecture, Subject } from '../types'
import {
  applyLectureDraft, lectureDraftKey, lectureDraftNeedsReview, lectureFormValues, readLectureDraft, type LectureFormValues,
} from '../utils/lectureForm'
import { summarizeLectureGroups, toggleLectureGroup } from '../utils/lectureGroupSelection'
import { localDateTimeToISO } from '../utils/localDateTime'

async function loadOptions<T>(fetchPage: (offset: number) => Promise<T[]>) {
  const items: T[] = []
  for (;;) {
    const page = await fetchPage(items.length)
    items.push(...page)
    if (page.length < 200) return items
  }
}

type Props = {
  lecture?: Lecture
  teacherIsu: string
  onClose: () => void
  onSaved: (lecture: Lecture) => void
}

type Options = { departments: Department[]; subjects: Subject[] }
type GroupOptions = Partial<Record<number, Group[] | 'error'>>
type InvalidField = 'subject' | 'date' | 'duration' | 'groups'
type FormError = { message: string; field?: InvalidField }

const durations = ['45', '60', '90']

function schedulePreview(value: string, duration: string) {
  const minutes = Number(duration)
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) return 'Укажите длительность от 1 до 1440 минут'
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return 'Укажите дату и время начала'
  let start: Date
  try {
    start = new Date(localDateTimeToISO(value))
  } catch {
    return 'Проверьте дату и время начала'
  }
  const end = new Date(start.getTime() + minutes * 60_000)
  const day = start.toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'long' })
  const clock = (d: Date) => d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
  const nextDay = start.getDate() !== end.getDate() ? ' (+1 день)' : ''
  return `${day} · ${clock(start)} – ${clock(end)}${nextDay} · ${minutes} мин`
}

export default function LectureForm({ lecture, teacherIsu, onClose, onSaved }: Props) {
  const draftKey = lectureDraftKey(teacherIsu, lecture?.id)
  const [initial] = useState(() => lectureFormValues(lecture))
  const [restored] = useState(() => {
    try {
      const stored = window.localStorage.getItem(draftKey)
      return { draft: readLectureDraft(stored), stored, failed: false }
    } catch {
      return { draft: null, stored: null, failed: true }
    }
  })
  const savedDraft = useRef(restored.stored)
  const [pendingDraft, setPendingDraft] = useState(
    lecture && restored.draft && lectureDraftNeedsReview(restored.draft, initial) ? restored.draft : null,
  )
  const [form, setForm] = useState(pendingDraft ? initial : (restored.draft?.values ?? initial))
  const [storageFailed, setStorageFailed] = useState(restored.failed)
  const [options, setOptions] = useState<Options>()
  const [optionError, setOptionError] = useState(false)
  const [optionAttempt, setOptionAttempt] = useState(0)
  const [groupOptions, setGroupOptions] = useState<GroupOptions>({})
  const pendingGroups = useRef(new Set<number>())
  const mounted = useRef(false)
  const [expandedIds, setExpandedIds] = useState<number[]>(form.departmentIds)
  const [streamQuery, setStreamQuery] = useState('')
  const [lookup, setLookup] = useState<{ query: string; department?: number; failed?: boolean }>()
  const [customDuration, setCustomDuration] = useState(false)
  const [day, startTime = ''] = form.date.split('T')
  const [cameraLabels, setCameraLabels] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<FormError>()
  const dialog = useRef<HTMLDialogElement>(null)
  const groupsByDepartment = Object.fromEntries(
    Object.entries(groupOptions).filter((entry): entry is [string, Group[]] => Array.isArray(entry[1]))
  )
  const selected = summarizeLectureGroups(form.departmentIds, groupsByDepartment, form.groupOverrides)
  const selectedGroupIds = new Set(selected.groupIds)
  const dirty = JSON.stringify(form) !== JSON.stringify(initial)

  useLayoutEffect(() => {
    const element = dialog.current
    const opener = document.activeElement
    const catalog = opener?.closest('.lecture-catalog')
    element?.showModal()
    mounted.current = true
    return () => {
      mounted.current = false
      element?.close()
      // Wait until React has removed any row that no longer matches the filters.
      queueMicrotask(() => {
        if (document.activeElement !== document.body) return
        if (opener instanceof HTMLElement && opener.isConnected && !opener.matches(':disabled')) {
          opener.focus({ preventScroll: true })
        } else {
          catalog?.querySelector<HTMLInputElement>('input[type="search"]')?.focus()
        }
      })
    }
  }, [])

  useLayoutEffect(() => {
    if (error) {
      const target = error.field ? '[aria-invalid="true"]' : '#lecture-form-error'
      dialog.current?.querySelector<HTMLElement>(target)?.focus({ preventScroll: true })
    }
    // On narrow screens the draft action takes a second row after the first edit.
    const active = document.activeElement
    if (active && dialog.current?.contains(active)) active.scrollIntoView({ block: 'nearest' })
  }, [error, dirty])

  const validationProps = (field: InvalidField) => error?.field === field
    ? { 'aria-invalid': true, 'aria-describedby': 'lecture-form-error' }
    : {}

  useEffect(() => {
    let cancelled = false
    void Promise.all([
      loadOptions(async offset => (await listDepartments({ limit: 200, offset })).data.departments),
      loadOptions(async offset => (await listSubjects({ limit: 200, offset })).data),
    ]).then(([departments, subjects]) => {
      if (cancelled) return
      setOptions({ departments, subjects })
      if (departments.length) setExpandedIds(ids => ids.length ? ids : [departments[0].id])
    }).catch(() => {
      if (!cancelled) setOptionError(true)
    })
    return () => { cancelled = true }
  }, [optionAttempt])

  useEffect(() => {
    let cancelled = false
    const refresh = () => {
      void navigator.mediaDevices?.enumerateDevices().then(devices => {
        if (cancelled) return
        setCameraLabels([...new Set(devices
          .filter(device => device.kind === 'videoinput' && device.label)
          .map(device => device.label))])
      }).catch(() => {})
    }
    refresh()
    navigator.mediaDevices?.addEventListener('devicechange', refresh)
    return () => {
      cancelled = true
      navigator.mediaDevices?.removeEventListener('devicechange', refresh)
    }
  }, [])

  const departments = options?.departments
  const search = streamQuery.trim().toLocaleLowerCase('ru')
  const matchesGroup = (group: Group) => [group.code, group.name].some(value => value?.toLocaleLowerCase('ru').includes(search))
  const matchesDepartment = (department: Department) =>
    `${department.code} ${department.name}`.toLocaleLowerCase('ru').includes(search)
  const lookupCode = search.length >= 2 && /^[\p{L}\d_.-]+$/u.test(search) && !departments?.some(matchesDepartment)
    && !Object.values(groupsByDepartment).some(groups => groups.some(group => group.code.toLocaleLowerCase('ru') === search))
    ? streamQuery.trim() : ''
  // The API supports exact codes across departments. Filter already loaded groups locally.
  useEffect(() => {
    if (!lookupCode) return
    let cancelled = false
    const timer = window.setTimeout(async () => {
      try {
        const { data } = await getGroupByCode(lookupCode).catch(error => {
          const upper = lookupCode.toLocaleUpperCase('ru')
          if (upper === lookupCode || !axios.isAxiosError(error) || error.response?.status !== 404) throw error
          return getGroupByCode(upper)
        })
        if (!cancelled) setLookup({ query: lookupCode, department: data.department_id })
      } catch (error) {
        if (!cancelled) setLookup({ query: lookupCode, failed: !axios.isAxiosError(error) || error.response?.status !== 404 })
      }
    }, 350)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [lookupCode])
  const matchId = lookup?.query === lookupCode ? lookup.department : undefined

  useEffect(() => {
    if (!departments) return
    const available = new Set(departments.map(department => department.id))
    const requested = new Set([...expandedIds, ...form.departmentIds])
    if (matchId !== undefined) requested.add(matchId)
    for (const id of requested) {
      if (!available.has(id) || groupOptions[id] !== undefined || pendingGroups.current.has(id)) continue
      pendingGroups.current.add(id)
      void listGroupsByDepartment(id).then(({ data }) => {
        if (mounted.current) setGroupOptions(previous => ({ ...previous, [id]: data ?? [] }))
      }).catch(() => {
        if (mounted.current) setGroupOptions(previous => ({ ...previous, [id]: 'error' }))
      }).finally(() => pendingGroups.current.delete(id))
    }
  }, [departments, expandedIds, form.departmentIds, groupOptions, matchId])

  const storeDraft = (storage: Storage, values: LectureFormValues) => {
    const stored = JSON.stringify({ base: initial, values })
    storage.setItem(draftKey, stored)
    savedDraft.current = stored
  }

  const forgetDraft = (storage: Storage) => {
    if (storage.getItem(draftKey) === savedDraft.current) storage.removeItem(draftKey)
    savedDraft.current = null
  }

  const close = () => {
    if (dirty) {
      try {
        const storage = window.localStorage
        // A save in another tab may have cleared the shared draft while this form was open.
        if (storage.getItem(draftKey) === null) storeDraft(storage, form)
      } catch { /* Storage may be unavailable. */ }
    }
    onClose()
  }

  const change = (values: LectureFormValues) => {
    setForm(values)
    setError(undefined)
    try {
      const storage = window.localStorage
      if (JSON.stringify(values) === JSON.stringify(initial)) forgetDraft(storage)
      else storeDraft(storage, values)
      setStorageFailed(false)
    } catch {
      setStorageFailed(true)
    }
  }

  const resolveDraft = (values: LectureFormValues) => {
    setPendingDraft(null)
    setExpandedIds(values.departmentIds)
    change(values)
  }

  const pickGroups = (departmentId: number, codes?: string[]) => {
    const departmentIds = form.departmentIds.filter(id => id !== departmentId)
    const groupOverrides = { ...form.groupOverrides }
    delete groupOverrides[departmentId]
    if (codes?.length !== 0) {
      departmentIds.push(departmentId)
      if (codes) groupOverrides[departmentId] = codes
    }
    change({ ...form, departmentIds, groupOverrides })
  }

  const setSchedule = (date: string, time: string) => {
    change({ ...form, date: date || time ? date + 'T' + time : '' })
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving || pendingDraft || !options) return
    if (!options.subjects.some(subject => String(subject.id) === form.subject)) {
      setError({ field: 'subject', message: 'Выберите доступный предмет.' })
      return
    }
    let date: string
    try {
      date = lecture && form.date === initial.date ? lecture.date : localDateTimeToISO(form.date)
    } catch {
      setError({ field: 'date', message: 'Укажите корректные дату и время начала.' })
      return
    }
    const duration = Number(form.duration)
    if (!/^\d+$/.test(form.duration) || duration < 1 || duration > 1440) {
      setError({ field: 'duration', message: 'Укажите длительность от 1 до 1440 минут.' })
      return
    }
    if (!selected.complete) {
      setError({ field: 'groups', message: 'Дождитесь загрузки выбранных групп или повторите загрузку.' })
      return
    }
    if (!selected.groupIds.length) {
      setError({ field: 'groups', message: 'Выберите хотя бы одну группу или целый поток.' })
      return
    }
    setSaving(true)
    setError(undefined)
    try {
      const payload = {
        date,
        duration_minutes: duration,
        subject_id: Number(form.subject),
        group_ids: selected.groupIds,
        room: form.room.trim(),
        camera: form.camera.trim(),
      }
      const { data } = lecture ? await updateLecture(lecture.id, payload, lecture.revision) : await createLecture(payload)
      try { forgetDraft(window.localStorage) } catch { /* Storage may be unavailable. */ }
      onSaved(data)
    } catch (err) {
      const message = axios.isAxiosError<{ error?: string }>(err) && (err.response?.status ?? 500) < 500
        ? err.response?.data?.error
        : undefined
      setError({ message: message || 'Не удалось сохранить лекцию. Повторите попытку.' })
    } finally {
      if (mounted.current) setSaving(false)
    }
  }

  const unavailableDepartments = options
    ? form.departmentIds.filter(id => !options.departments.some(department => department.id === id))
    : []
  const visibleDepartments = departments?.filter(department =>
    matchesDepartment(department) || department.id === matchId || groupsByDepartment[department.id]?.some(matchesGroup)
  )
  const waiting = lookupCode && lookup?.query !== lookupCode

  return (
    <dialog
      className="modal-content lecture-form-dialog"
      ref={dialog}
      aria-labelledby="lecture-form-title"
      onCancel={event => {
        event.preventDefault()
        if (!saving) close()
      }}
    >
      <header className="modal-header">
        <h3 id="lecture-form-title">{lecture ? 'Редактировать лекцию' : 'Создать лекцию'}</h3>
        <button className="modal-close" type="button" aria-label="Закрыть" disabled={saving} onClick={close}>×</button>
      </header>
      <form onSubmit={submit} noValidate>
        <div className="modal-body">
          {optionError ? (
            <p role="alert">
              Не удалось загрузить предметы и потоки.{' '}
              <button className="selection-retry" type="button" onClick={() => {
                setOptionError(false)
                setOptionAttempt(previous => previous + 1)
              }}>Повторить</button>
            </p>
          ) : !options && <p role="status">Загрузка предметов и потоков…</p>}
          {pendingDraft && (
            <div className="lecture-draft-review">
              <p role="alert">
                {pendingDraft.base
                  ? 'Лекция изменилась после сохранения черновика. Можно перенести свои правки и проверить их перед сохранением.'
                  : 'У черновика нет исходной версии лекции. Если восстановите его, проверьте все поля перед сохранением.'}
              </p>
              <button type="button" className="btn" onClick={() => resolveDraft(applyLectureDraft(pendingDraft, initial))}>
                {pendingDraft.base ? 'Перенести правки из черновика' : 'Восстановить старый черновик'}
              </button>
              <button type="button" className="btn" onClick={() => resolveDraft(initial)}>
                Удалить черновик
              </button>
            </div>
          )}
          <fieldset className="lecture-form-fields" disabled={saving || pendingDraft !== null}>
            <section className="lecture-schedule" aria-labelledby="schedule-title">
              <h4 id="schedule-title" className="lecture-form-wide">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5H20V21H4ZM8 3V7M16 3V7M4 10H20"/></svg>
                Занятие
              </h4>
              <label className="form-group lecture-form-wide">
                Предмет
                <select
                  className="form-input"
                  {...validationProps('subject')}
                  required
                  value={form.subject}
                  disabled={!options}
                  onChange={e => change({ ...form, subject: e.target.value })}
                >
                  <option value="">Выберите предмет</option>
                  {options?.subjects.map(subject => <option key={subject.id} value={subject.id}>{subject.name}</option>)}
                </select>
              </label>
              <label className="form-group">
                Дата
                <input className="form-input" type="date" required value={day}
                  {...(!day || startTime ? validationProps('date') : {})}
                  onChange={e => setSchedule(e.target.value, startTime)} />
              </label>
              <label className="form-group">
                Начало
                <input className="form-input" type="time" required value={startTime}
                  {...(day && !startTime ? validationProps('date') : {})}
                  onChange={e => setSchedule(day, e.target.value)} />
              </label>
              <div className="form-group lecture-form-wide">
                <label htmlFor="lecture-duration">Длительность, мин</label>
                <div className="lecture-duration">
                  {durations.map(value => (
                    <button type="button" className="btn" key={value} aria-pressed={form.duration === value}
                      onClick={() => { setCustomDuration(false); change({ ...form, duration: value }) }}>
                      {value} мин
                    </button>
                  ))}
                  <input id="lecture-duration" className="form-input" {...validationProps('duration')}
                    type="number" min={1} max={1440} placeholder="Своя"
                    value={customDuration || !durations.includes(form.duration) ? form.duration : ''}
                    onChange={e => { setCustomDuration(true); change({ ...form, duration: e.target.value }) }} />
                </div>
              </div>
              <output className="lecture-form-wide schedule-preview">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6v6l4 2M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0"/></svg>
                {schedulePreview(form.date, form.duration)}
              </output>
              <div className="lecture-form-wide lecture-location">Место и оборудование <small>Необязательно</small></div>
              <label className="form-group">
                Аудитория
                <input className="form-input" maxLength={120} value={form.room} placeholder="Корпус и номер" onChange={e => change({ ...form, room: e.target.value })} />
              </label>
              <label className="form-group">
                Камера
                <input className="form-input" maxLength={120} list="lecture-camera-options" value={form.camera} placeholder="Название камеры" onChange={e => change({ ...form, camera: e.target.value })} />
                <datalist id="lecture-camera-options">
                  {cameraLabels.map(label => <option key={label} value={label} />)}
                </datalist>
              </label>
            </section>
            <section className="lecture-form-audience" aria-labelledby="lecture-groups-title">
              <h4 id="lecture-groups-title" tabIndex={-1} {...validationProps('groups')}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 20v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M12 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0M16 4a3.4 3.4 0 0 1 0 6.5M18 14a4 4 0 0 1 4 4v2"/></svg>
                Потоки и группы
              </h4>
              {!!departments?.length && (
                <label className="audience-search">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
                  <input className="form-input" type="search" aria-label="Поиск потока или группы" value={streamQuery}
                    placeholder="Название направления или код группы" onChange={e => setStreamQuery(e.target.value)} />
                </label>
              )}
              {unavailableDepartments.map(id => (
                <p key={id} role="alert">
                  Одно из выбранных направлений больше недоступно.{' '}
                  <button className="selection-retry" type="button" onClick={() => pickGroups(id, [])}>Убрать из выбора</button>
                </p>
              ))}
              <div className="lecture-form-departments">
                {visibleDepartments?.length === 0 && <p role="status">{!search ? 'Доступных направлений нет.' : waiting ? 'Поиск группы…' : lookupCode && lookup?.failed ? 'Не удалось проверить код группы.' : 'Потоки и группы не найдены.'}</p>}
                {visibleDepartments?.map(department => {
                  const id = department.id
                  const groups = groupOptions[id]
                  const active = form.departmentIds.includes(id)
                  const groupMatch = !matchesDepartment(department)

                  return (
                    <details
                      className="lecture-form-department"
                      key={id}
                      open={groupMatch || expandedIds.includes(id)}
                      onToggle={event => {
                        if (groupMatch) return
                        const open = event.currentTarget.open
                        setExpandedIds(previous => previous.includes(id) === open
                          ? previous
                          : open ? [...previous, id] : previous.filter(value => value !== id))
                      }}
                    >
                      <summary>{department.code} · {department.name}{active && <span> · выбрано</span>}</summary>
                      {groups === 'error' ? (
                        <button className="selection-retry" type="button" onClick={() => {
                          setGroupOptions(previous => ({ ...previous, [id]: undefined }))
                        }}>Не удалось загрузить группы. Повторить</button>
                      ) : groups === undefined ? (
                        <span className="selection-empty">Загрузка групп…</span>
                      ) : groups.length === 0 ? (
                        <span className="selection-empty">В направлении нет групп</span>
                      ) : (
                        <div className="lecture-form-group-options">
                          {!groupMatch && <label className="selection-option">
                            <input
                              type="checkbox"
                              ref={element => {
                                if (element) element.indeterminate = !element.checked && groups.some(group => selectedGroupIds.has(group.code))
                              }}
                              checked={groups.every(group => selectedGroupIds.has(group.code))}
                              onChange={event => pickGroups(id, event.target.checked ? undefined : [])}
                            />
                            Весь поток <small>{groups.length} гр.</small>
                          </label>}
                          {groups.filter(group => !groupMatch || matchesGroup(group)).map(group => (
                            <label className="selection-option" key={group.code}>
                              <input
                                type="checkbox"
                                checked={selectedGroupIds.has(group.code)}
                                onChange={() => pickGroups(id, toggleLectureGroup(groups, active ? form.groupOverrides[id] : [], group.code))}
                              />
                              {group.name || group.code}
                              {Number.isInteger(group.student_count) && <small>{group.student_count} чел.</small>}
                            </label>
                          ))}
                        </div>
                      )}
                      {active && (groups === 'error' || groups?.length === 0) && (
                        <button className="selection-retry" type="button" onClick={() => pickGroups(id, [])}>Убрать из выбора</button>
                      )}
                    </details>
                  )
                })}
              </div>
              <div className="lecture-selection-summary">
                <span role="status">Групп выбрано: {selected.groupIds.length} · Студентов: {selected.complete ? selected.studentCount ?? '—' : '—'}</span>
                {!!form.departmentIds.length && <button className="selection-retry" type="button"
                  onClick={() => change({ ...form, departmentIds: [], groupOverrides: {} })}>Очистить</button>}
              </div>
              <div className="lecture-tokens">
                {form.departmentIds.flatMap(id => (groupsByDepartment[id] ?? []).filter(group => selectedGroupIds.has(group.code))
                  .map(group => (
                    <button key={group.code} type="button" aria-label={'Убрать ' + group.code}
                      onClick={() => pickGroups(id, toggleLectureGroup(groupsByDepartment[id], form.groupOverrides[id], group.code))}>
                      {group.code} ×
                    </button>
                  )))}
              </div>
            </section>
          </fieldset>
        </div>
        {error && (
          <p className="lecture-form-error" id="lecture-form-error" role="alert" tabIndex={-1}>
            {error.message}
          </p>
        )}
        <div className="modal-actions">
          {(storageFailed || dirty) && <small role="status">
            {storageFailed ? 'Браузер не дал сохранить черновик.' : form === restored.draft?.values ? 'Черновик восстановлен из браузера.' : 'Черновик сохранён в браузере.'}
          </small>}
          {dirty && (
            <button className="btn lecture-form-reset" type="button" disabled={saving} onClick={() => {
              setStreamQuery('')
              setCustomDuration(false)
              setExpandedIds(initial.departmentIds.length || !departments?.length ? initial.departmentIds : [departments[0].id])
              change(initial)
              dialog.current?.querySelector('select')?.focus()
            }}>Сбросить черновик</button>
          )}
          <button className="btn" type="button" disabled={saving} onClick={close}>Закрыть</button>
          <button className="btn primary" type="submit" disabled={saving || pendingDraft !== null || !options}>
            {saving ? 'Сохранение…' : lecture ? 'Сохранить лекцию' : 'Создать лекцию'}
          </button>
        </div>
      </form>
    </dialog>
  )
}

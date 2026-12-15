import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import axios from 'axios'
import './teacher-catalog.css'
import {
  createLecture, listDepartments, listGroupsByDepartment, listSubjects, updateLecture,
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
      // Wait until React has removed any card that no longer matches the filters.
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
      if (!cancelled) setOptions({ departments, subjects })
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
  useEffect(() => {
    if (!departments) return
    const available = new Set(departments.map(department => department.id))
    for (const id of new Set([...expandedIds, ...form.departmentIds])) {
      if (!available.has(id) || groupOptions[id] !== undefined || pendingGroups.current.has(id)) continue
      pendingGroups.current.add(id)
      void listGroupsByDepartment(id).then(({ data }) => {
        if (mounted.current) setGroupOptions(previous => ({ ...previous, [id]: data ?? [] }))
      }).catch(() => {
        if (mounted.current) setGroupOptions(previous => ({ ...previous, [id]: 'error' }))
      }).finally(() => pendingGroups.current.delete(id))
    }
  }, [departments, expandedIds, form.departmentIds, groupOptions])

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
  const search = streamQuery.trim().toLocaleLowerCase('ru')
  const visibleDepartments = options?.departments.filter(department =>
    `${department.code} ${department.name}`.toLocaleLowerCase('ru').includes(search)
  )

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
        <div>
          <span className="catalog-eyebrow">{lecture ? 'Параметры занятия' : 'Новое занятие'}</span>
          <h3 id="lecture-form-title">{lecture ? 'Редактировать лекцию' : 'Создать лекцию'}</h3>
        </div>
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
            <legend className="lecture-form-section-title">Основная информация</legend>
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
              Дата и время начала
              <input
                className="form-input"
                {...validationProps('date')}
                type="datetime-local"
                required
                value={form.date}
                onChange={e => change({ ...form, date: e.target.value })}
              />
            </label>
            <label className="form-group">
              Длительность, мин
              <input
                className="form-input"
                {...validationProps('duration')}
                type="number"
                min={1}
                max={1440}
                required
                value={form.duration}
                onChange={e => change({ ...form, duration: e.target.value })}
              />
            </label>
            <label className="form-group">
              Аудитория (необязательно)
              <input className="form-input" maxLength={120} value={form.room} placeholder="Корпус и номер" onChange={e => change({ ...form, room: e.target.value })} />
            </label>
            <label className="form-group">
              Камера (необязательно)
              <input className="form-input" maxLength={120} list="lecture-camera-options" value={form.camera} placeholder="Название камеры" onChange={e => change({ ...form, camera: e.target.value })} />
              <datalist id="lecture-camera-options">
                {cameraLabels.map(label => <option key={label} value={label} />)}
              </datalist>
            </label>
            <section className="lecture-form-wide lecture-form-audience" aria-labelledby="lecture-groups-title">
              <h4 id="lecture-groups-title" tabIndex={-1} {...validationProps('groups')}>Потоки и группы</h4>
              <p>Откройте направление, чтобы выбрать весь поток или отдельные группы.</p>
              {!!options?.departments.length && (
                <label className="form-group">
                  Поиск потока
                  <input className="form-input" type="search" value={streamQuery} placeholder="Код или название направления" onChange={e => setStreamQuery(e.target.value)} />
                </label>
              )}
              {visibleDepartments?.length === 0 && <p>{search ? 'Потоки не найдены.' : 'Доступных направлений нет.'}</p>}
              {unavailableDepartments.map(id => (
                <p key={id} role="alert">
                  Одно из выбранных направлений больше недоступно.{' '}
                  <button className="selection-retry" type="button" onClick={() => pickGroups(id, [])}>Убрать из выбора</button>
                </p>
              ))}
              <div className="lecture-form-departments">
                {visibleDepartments?.map(department => {
                  const id = department.id
                  const groups = groupOptions[id]
                  const active = form.departmentIds.includes(id)
                  return (
                    <details
                      className="lecture-form-department"
                      key={id}
                      open={expandedIds.includes(id)}
                      onToggle={event => {
                        const open = event.currentTarget.open
                        setExpandedIds(previous => previous.includes(id) === open
                          ? previous
                          : open ? [...previous, id] : previous.filter(value => value !== id))
                      }}
                    >
                      <summary>{department.code} · {department.name}{active && ' · выбрано'}</summary>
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
                          <label className="selection-option">
                            <input
                              type="checkbox"
                              checked={groups.every(group => selectedGroupIds.has(group.code))}
                              onChange={event => pickGroups(id, event.target.checked ? undefined : [])}
                            />
                            Весь поток
                          </label>
                          {groups.map(group => (
                            <label className="selection-option" key={group.code}>
                              <input
                                type="checkbox"
                                checked={selectedGroupIds.has(group.code)}
                                onChange={() => pickGroups(id, toggleLectureGroup(groups, active ? form.groupOverrides[id] : [], group.code))}
                              />
                              {group.name || group.code}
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
              <p className="lecture-selection-summary" role="status">
                Групп выбрано: {selected.groupIds.length} · Студентов: {selected.complete ? selected.studentCount ?? '—' : '—'}
              </p>
            </section>
          </fieldset>
          {storageFailed ? (
            <p role="status">Браузер не дал сохранить черновик.</p>
          ) : dirty && (
            <p role="status">{form === restored.draft?.values ? 'Черновик восстановлен из браузера.' : 'Черновик сохранён в браузере.'}</p>
          )}
        </div>
        {error && (
          <p className="lecture-form-error" id="lecture-form-error" role="alert" tabIndex={-1}>
            {error.message}
          </p>
        )}
        <div className="modal-actions">
          {dirty && (
            <button className="btn lecture-form-reset" type="button" disabled={saving} onClick={() => {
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

import { isAxiosError } from 'axios'
import { useContext, useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { AuthContext } from '../contexts/AuthContext'
import StudentPasswordSettings from './StudentPasswordSettings'

const nameFields = [
  { key: 'last_name', label: 'Фамилия', autoComplete: 'family-name', required: true },
  { key: 'first_name', label: 'Имя', autoComplete: 'given-name', required: true },
  { key: 'patronymic', label: 'Отчество', autoComplete: 'additional-name', required: false },
] as const

type NameForm = Record<(typeof nameFields)[number]['key'], string>

export default function StudentPersonalDetails() {
  const auth = useContext(AuthContext)
  const headingId = useId()
  const editButtonRef = useRef<HTMLButtonElement>(null)
  const firstFieldRef = useRef<HTMLInputElement>(null)
  const restoreFocus = useRef(false)
  const [draft, setDraft] = useState<NameForm | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const editing = draft !== null

  useEffect(() => {
    if (editing) {
      firstFieldRef.current?.focus()
    } else if (restoreFocus.current) {
      editButtonRef.current?.focus()
      restoreFocus.current = false
    }
  }, [editing])

  const user = auth?.user
  if (!auth || !user) return null

  const currentName = {
    last_name: user.last_name ?? '',
    first_name: user.first_name ?? '',
    patronymic: user.patronymic ?? '',
  }
  const fullName = nameFields.map(({ key }) => currentName[key]).filter(Boolean).join(' ')
  const hasProfile = user.first_name !== undefined && user.last_name !== undefined
  const hasChanges = draft && nameFields.some(({ key }) => draft[key].trim() !== currentName[key])

  function closeEditor() {
    restoreFocus.current = true
    setDraft(null)
    setError('')
  }

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving || !draft || !hasChanges) return

    const firstName = draft.first_name.trim()
    const lastName = draft.last_name.trim()
    const patronymic = draft.patronymic.trim()
    if (!firstName || !lastName) {
      setError('Укажите имя и фамилию.')
      return
    }
    if ([firstName, lastName, patronymic].some((value) => [...value].length > 125)) {
      setError('В каждом поле должно быть не больше 125 символов.')
      return
    }

    setError('')
    setSaving(true)
    try {
      await auth.updateProfile({
        first_name: firstName,
        last_name: lastName,
        patronymic: patronymic || null,
      })
      setSaved(true)
      closeEditor()
    } catch (requestError) {
      const message = isAxiosError<{ error?: string }>(requestError) &&
        requestError.response?.status === 400
        ? requestError.response.data?.error?.replace(/^invalid input:\s*/, '')
        : undefined
      setError(message || 'Не удалось сохранить ФИО. Попробуйте ещё раз.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="student-personal-details" aria-labelledby={headingId}>
      <div className="student-personal-header">
        <div>
          <h3 id={headingId}>Личные данные</h3>
          {fullName && <p className="student-full-name">{fullName}</p>}
        </div>
        {hasProfile && !editing && (
          <button
            ref={editButtonRef}
            className="btn ghost"
            type="button"
            onClick={() => {
              setSaved(false)
              setDraft(currentName)
            }}
          >
            Редактировать ФИО
          </button>
        )}
      </div>

      <dl className="student-personal-meta">
        <div>
          <dt>ИСУ</dt>
          <dd>{user.isu ?? user.id}</dd>
        </div>
        <div>
          <dt>Группа</dt>
          <dd>{user.group || 'Не указана'}</dd>
        </div>
      </dl>

      {draft && (
        <form
          className="student-name-form"
          aria-labelledby={headingId}
          aria-busy={saving}
          onSubmit={save}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !saving) {
              event.preventDefault()
              closeEditor()
            }
          }}
        >
          <fieldset disabled={saving}>
            <div className="student-profile-fields">
              {nameFields.map(({ key, label, autoComplete, required }) => (
                <label key={key}>
                  <span>{label}{!required && <small>необязательно</small>}</span>
                  <input
                    ref={key === 'last_name' ? firstFieldRef : undefined}
                    className="input"
                    name={key}
                    autoComplete={autoComplete}
                    required={required}
                    value={draft[key]}
                    onChange={(event) => {
                      setDraft({ ...draft, [key]: event.target.value })
                      setError('')
                    }}
                  />
                </label>
              ))}
            </div>
            {error && <p className="student-profile-error" role="alert">{error}</p>}
            <div className="student-profile-actions">
              <button className="btn ghost" type="button" onClick={closeEditor}>Отмена</button>
              <button className="btn primary" type="submit" disabled={!hasChanges}>
                {saving ? 'Сохраняем…' : 'Сохранить'}
              </button>
            </div>
          </fieldset>
        </form>
      )}
      <div role="status">
        {saved && <p className="student-profile-status">ФИО обновлено.</p>}
        {!hasProfile && <p className="student-name-unavailable">Не удалось загрузить ФИО.</p>}
      </div>
      <StudentPasswordSettings />
    </section>
  )
}

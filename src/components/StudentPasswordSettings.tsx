import { isAxiosError } from 'axios'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { changePassword } from '../services/api'

const passwordFields = [
  { key: 'current', label: 'Текущий пароль', autoComplete: 'current-password' },
  { key: 'next', label: 'Новый пароль', autoComplete: 'new-password' },
  { key: 'confirmation', label: 'Повторите пароль', autoComplete: 'new-password' },
] as const

type PasswordField = (typeof passwordFields)[number]['key']
type FormError = { message: string; field?: PasswordField }

const emptyPasswords = { current: '', next: '', confirmation: '' }

export default function StudentPasswordSettings() {
  const headingId = useId()
  const hintId = useId()
  const errorId = useId()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const currentPasswordRef = useRef<HTMLInputElement>(null)
  const restoreFocus = useRef(false)
  const [editing, setEditing] = useState(false)
  const [passwords, setPasswords] = useState(emptyPasswords)
  const [visible, setVisible] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<FormError>()

  useEffect(() => {
    if (editing) {
      currentPasswordRef.current?.focus()
    } else if (restoreFocus.current) {
      buttonRef.current?.focus()
      restoreFocus.current = false
    }
  }, [editing])

  function closeEditor() {
    restoreFocus.current = true
    setEditing(false)
    setVisible(false)
    setPasswords(emptyPasswords)
    setError(undefined)
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return

    if ([...passwords.next].length < 6) {
      setError({ field: 'next', message: 'Новый пароль должен содержать не менее 6 символов.' })
      return
    }
    if (new TextEncoder().encode(passwords.next).length > 72) {
      setError({ field: 'next', message: 'Новый пароль слишком длинный. Максимум 72 байта.' })
      return
    }
    if (passwords.next !== passwords.confirmation) {
      setError({ field: 'confirmation', message: 'Новый пароль и подтверждение не совпадают.' })
      return
    }

    setError(undefined)
    setSaving(true)
    try {
      await changePassword(passwords.current, passwords.next)
      setSaved(true)
      closeEditor()
    } catch (requestError) {
      const status = isAxiosError(requestError) ? requestError.response?.status : undefined
      if (status === 422) {
        setError({ field: 'current', message: 'Неверный текущий пароль.' })
      } else if (status === 409) {
        setError({ field: 'current', message: 'Пароль уже изменился. Введите актуальный пароль.' })
      } else {
        setError({ message: 'Не удалось изменить пароль. Попробуйте ещё раз.' })
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="student-password-settings" aria-labelledby={headingId}>
      <div className="student-password-header">
        <h4 id={headingId}>Пароль</h4>
        {!editing && (
          <button
            ref={buttonRef}
            className="btn ghost"
            type="button"
            onClick={() => {
              setSaved(false)
              setEditing(true)
            }}
          >
            Изменить пароль
          </button>
        )}
      </div>

      {editing && (
        <form
          className="student-password-form"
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
              {passwordFields.map(({ key, label, autoComplete }) => (
                <label key={key}>
                  <span>{label}</span>
                  <input
                    ref={key === 'current' ? currentPasswordRef : undefined}
                    className="input"
                    name={key}
                    type={visible ? 'text' : 'password'}
                    autoComplete={autoComplete}
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    aria-invalid={error?.field === key ? true : undefined}
                    aria-describedby={key === 'next' ? hintId : undefined}
                    aria-errormessage={error?.field === key ? errorId : undefined}
                    value={passwords[key]}
                    onChange={(event) => {
                      setPasswords({ ...passwords, [key]: event.target.value })
                      setError(undefined)
                    }}
                  />
                </label>
              ))}
            </div>
            <p id={hintId} className="student-password-hint">Новый пароль должен содержать от 6 символов и занимать до 72 байт.</p>
            {error && <p id={errorId} className="student-profile-error" role="alert">{error.message}</p>}
            <div className="student-profile-actions">
              <label className="student-password-visibility">
                <input type="checkbox" checked={visible} onChange={(event) => setVisible(event.target.checked)} />
                Показать пароли
              </label>
              <button className="btn ghost" type="button" onClick={closeEditor}>Отмена</button>
              <button className="btn primary" type="submit">
                {saving ? 'Сохраняем…' : 'Сохранить пароль'}
              </button>
            </div>
          </fieldset>
        </form>
      )}
      <div role="status">
        {saved && <p className="student-profile-status">Пароль изменён.</p>}
      </div>
    </section>
  )
}

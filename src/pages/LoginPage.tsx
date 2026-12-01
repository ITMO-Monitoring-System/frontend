import { isAxiosError } from 'axios'
import { useState, useContext, useRef, type FormEvent } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { login as apiLogin } from '../services/api'
import { AuthContext } from '../contexts/AuthContext'
import './login.css'

export default function LoginPage() {
  const [isu, setIsu] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState('student')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<{ message: string; credentials?: boolean } | null>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const auth = useContext(AuthContext)
  const nav = useNavigate()

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!auth || submitting) return

    setError(null)
    setSubmitting(true)

    try {
      const res = await apiLogin(isu, password, role)
      const token = res.data.access_token
      if (!token) {
        setError({ message: 'Сервер не подтвердил вход. Попробуйте ещё раз.' })
        return
      }
      await auth.login(token)
      nav('/')
    } catch (requestError) {
      if (isAxiosError(requestError) && requestError.response?.status === 401) {
        setError({ message: 'Проверьте ИСУ, пароль и выбранную роль.', credentials: true })
        passwordRef.current?.focus()
        passwordRef.current?.select()
      } else if (isAxiosError(requestError) && !requestError.response) {
        setError({ message: 'Не удалось связаться с сервером. Проверьте подключение и повторите попытку.' })
      } else {
        setError({ message: 'Не удалось выполнить вход. Попробуйте ещё раз.' })
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="login-page">
      <div className="login-card">
        <h2 className="login-title">Вход</h2>
        <p className="login-sub">Система учёта посещаемости</p>

        <form onSubmit={submit} className="login-form">
          <input
            className="input"
            placeholder="Номер ISU"
            autoComplete="username"
            value={isu}
            onChange={e => setIsu(e.target.value.replace(/\D/g, ''))}
          />

          <input
            ref={passwordRef}
            className="input"
            type="password"
            placeholder="Пароль"
            autoComplete="current-password"
            aria-invalid={error?.credentials || undefined}
            aria-describedby={error?.credentials ? 'login-error' : undefined}
            value={password}
            onChange={e => setPassword(e.target.value)}
          />

          <select className="input" value={role} onChange={e => setRole(e.target.value)}>
            <option value="student">student</option>
            <option value="teacher">teacher</option>
            <option value="admin">admin</option>
          </select>

          {error && <p id="login-error" className="login-error" role="alert">{error.message}</p>}

          <button className="login-submit" type="submit" disabled={submitting}>
            {submitting ? 'Входим...' : 'Войти'}
          </button>
        </form>

        <div className="login-info">
          Нет аккаунта? <Link to="/register">Зарегистрироваться</Link>
        </div>
      </div>
    </div>
  )
}

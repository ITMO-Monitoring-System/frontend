import React, { useContext, useEffect } from 'react'
import { Routes, Route, Navigate } from 'react-router-dom'
import { AuthProvider, AuthContext } from './contexts/AuthContext'
import { AuthTokenStorage } from './services/authToken'
import LoginPage from './pages/LoginPage'
import RegisterPage from './pages/RegisterPage'
import ConsentPage from './pages/ConsentPage'
import LectureView from './components/LectureView'
import StudentProfile from './components/StudentProfile'
import HeaderBar from './components/HeaderBar'
import './components/header-bar.css'
import AdminPanel from './pages/AdminPanel'
import AdminUserProfile from './pages/AdminUserProfile'

const RequireAuth: React.FC<{ children: JSX.Element; adminOnly?: boolean }> = ({ children, adminOnly }) => {
  const ctx = useContext(AuthContext)
  if (!ctx) return <div>Loading...</div>
  const { user, loading } = ctx
  if (loading) return <div>Загрузка...</div>
  if (!user) return <Navigate to="/login" replace />
  if (adminOnly && user.role !== 'admin') return <div className="no-access">Нет доступа</div>
  return children
}

function Root() {
  const auth = useContext(AuthContext)
  const user = auth?.user
  useEffect(() => {
    if (!user || user.role === 'admin') return
    // A login/logout in another tab must release the old role's component,
    // pending requests and sockets before new data is displayed.
    const changed = (event: StorageEvent) => {
      if ((event.key === 'token' || event.key === null) && AuthTokenStorage.get() !== auth.token) {
        window.location.reload()
      }
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [auth, user])
  if (!user) return null
  if (user.role === 'teacher') return <LectureView key={user.id} />
  if (user.role === 'admin') return <AdminPanel />
  return <StudentProfile key={user.id} />
}

export default function App() {
  return (
    <AuthProvider>
      <HeaderBar />
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/consent" element={<ConsentPage />} />
        <Route
          path="/"
          element={
            <RequireAuth>
              <Root />
            </RequireAuth>
          }
        />
        <Route
          path="/admin/users/profile"
          element={
            <RequireAuth adminOnly>
              <AdminUserProfile />
            </RequireAuth>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AuthProvider>
  )
}

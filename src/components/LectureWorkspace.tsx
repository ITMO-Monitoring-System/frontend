import type { ReactNode } from 'react'
import { lectureStatus, type Lecture } from '../types'
import './lecture-workspace.css'

type Props = {
  hidden?: boolean
  lecture?: Lecture
  syncing?: boolean
  onBack: () => void
  camera: ReactNode
  actions: ReactNode
  reports: ReactNode
  video: ReactNode
  attendance: ReactNode
  attendanceCount: number
  onClear: () => void
}

export function LectureVideoPlaceholder() {
  return <div className="video-placeholder">
    <span className="lecture-video-symbol" aria-hidden="true">▷</span>
    <strong>Видеопоток не запущен</strong>
    <span>Нажмите «Начать лекцию», чтобы подключить камеру.</span>
  </div>
}

export function LectureAttendanceItem({ name, patronymic, isu, group, duration, presence, lastSeen }: {
  name: string; patronymic?: string; isu: string; group?: string
  duration: string; presence: string; lastSeen: string
}) {
  return <div className="detected-item">
    <div className="detected-person">
      <div className="detected-avatar" aria-hidden="true">{name.trim().charAt(0).toUpperCase()}</div>
      <div><strong>{name}</strong>{patronymic && <span className="detected-patronymic">{patronymic}</span>}
        <p>ИСУ {isu} <span>·</span> {group ?? 'Группа не указана'}</p>
      </div>
    </div>
    <div className="detected-presence"><strong>{duration}</strong><span>{presence}</span></div>
    <p className="detected-last-seen">Последнее появление: {lastSeen}</p>
  </div>
}

export default function LectureWorkspace({ hidden, lecture, syncing, onBack, camera, actions, reports, video, attendance, attendanceCount, onClear }: Props) {
  return <section className="lecture-workspace" hidden={hidden} aria-label="Открытая лекция">
    <button className="btn workspace-back" onClick={onBack}><span aria-hidden="true">←</span> К списку лекций</button>
    <header className="workspace-overview">
      <div className="workspace-summary">
        <span className="workspace-eyebrow">Кабинет преподавателя · Лекция</span>
        <div className="workspace-title-row">
          <h1>{lecture?.subject_name ?? 'Лекция не выбрана'}</h1>
          {lecture && <span className={'workspace-badge ' + lecture.status}>{syncing ? 'Обновляем статус…' : lectureStatus[lecture.status]}</span>}
        </div>
        {lecture && <>
          <p className="workspace-date">{new Date(lecture.date).toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' })} <span>·</span> {lecture.duration_minutes ?? 90} мин</p>
          <dl className="workspace-details">
            {lecture.room && <div><dt>Аудитория</dt><dd>{lecture.room}</dd></div>}
            {lecture.camera && <div><dt>Камера</dt><dd>{lecture.camera}</dd></div>}
            <div><dt>Направления</dt><dd>{lecture.department_codes.join(', ') || '—'}</dd></div>
            <div><dt>Группы</dt><dd>{lecture.group_ids.join(', ') || '—'}</dd></div>
          </dl>
        </>}
      </div>
    </header>
    <section className="workspace-controls" aria-label="Камера и управление лекцией">
      <div className="workspace-camera">
        <h2>Камера</h2>
        {camera}
      </div>
      <div className="workspace-session">
        <h2>Управление лекцией</h2>
        <div className="lecture-actions unified">{actions}</div>
      </div>
    </section>
    <section className="workspace-reports" aria-label="Отчёты и аналитика">
      <h2>Отчёты и аналитика</h2>
      <div className="workspace-report-actions">{reports}</div>
    </section>
    <div className="workspace-monitor">
      <section className="workspace-video" aria-label="Видеопоток">
        <div className="workspace-panel-heading"><h2>Видеопоток</h2><span>Камера браузера</span></div>
        <div className="video-frame large">{video}</div>
      </section>
      <aside className="detected-panel" aria-label="Распознанные студенты">
        <div className="detected-header">
          <div><h2>Распознанные <span className="badge">{attendanceCount}</span></h2><p>За текущий запуск лекции</p></div>
          <button className="btn ghost" onClick={onClear}>Очистить</button>
        </div>
        <div className="detected-list">{attendance}</div>
      </aside>
    </div>
  </section>
}

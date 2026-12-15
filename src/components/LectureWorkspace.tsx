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
  return (
    <div className="video-placeholder">
      <svg
        width="32"
        height="32"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="2" y="5" width="14" height="14" rx="3" />
        <path d="M16 10l6-3v10l-6-3" />
      </svg>
      <strong>Видеопоток не запущен</strong>
      <span>Изображение появится после подключения камеры.</span>
    </div>
  )
}

export function LectureAttendanceItem({
  name,
  patronymic,
  isu,
  group,
  duration,
  presence,
  lastSeen,
}: {
  name: string
  patronymic?: string
  isu: string
  group?: string
  duration: string
  presence: string
  lastSeen: string
}) {
  return (
    <div className="detected-item">
      <div className="detected-person">
        <div className="detected-avatar" aria-hidden="true">
          {name.trim().charAt(0).toUpperCase()}
        </div>
        <div>
          <strong>
            {name}
            {patronymic && <span className="detected-patronymic"> {patronymic}</span>}
          </strong>
          <p>
            ИСУ {isu} <span>·</span> {group ?? 'Группа не указана'}
          </p>
        </div>
      </div>
      <div className="detected-presence">
        <strong>{duration}</strong>
        <span>{presence}</span>
      </div>
      <p className="detected-last-seen">Последнее появление: {lastSeen}</p>
    </div>
  )
}

export default function LectureWorkspace({
  hidden,
  lecture,
  syncing,
  onBack,
  camera,
  actions,
  reports,
  video,
  attendance,
  attendanceCount,
  onClear,
}: Props) {
  return (
    <section className="lecture-workspace" hidden={hidden} aria-label="Открытая лекция">
      <header className="workspace-overview">
        <button className="btn workspace-back" onClick={onBack}>
          <span aria-hidden="true">←</span> К списку лекций
        </button>
        <div className="workspace-summary">
          <div className="workspace-title-row">
            <h1 title={lecture?.subject_name}>{lecture?.subject_name ?? 'Лекция не выбрана'}</h1>
            {lecture && (
              <span className={'workspace-badge ' + lecture.status}>
                {syncing ? 'Обновляем статус…' : lectureStatus[lecture.status]}
              </span>
            )}
          </div>
          {lecture && (
            <details key={lecture.id} className="workspace-info">
              <summary>
                <span className="workspace-date">
                  {new Date(lecture.date).toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' })}
                  {' · '}
                  {lecture.duration_minutes ?? 90} мин
                </span>
                {lecture.room && <span className="workspace-room">Ауд. {lecture.room}</span>}
                <span className="workspace-more">О лекции</span>
              </summary>
              <dl className="workspace-details">
                {lecture.room && (
                  <div>
                    <dt>Аудитория</dt>
                    <dd>{lecture.room}</dd>
                  </div>
                )}
                {lecture.camera && (
                  <div>
                    <dt>Камера</dt>
                    <dd>{lecture.camera}</dd>
                  </div>
                )}
                <div>
                  <dt>Направления</dt>
                  <dd>{lecture.department_codes.join(', ') || '—'}</dd>
                </div>
                <div>
                  <dt>Группы</dt>
                  <dd>{lecture.group_ids.join(', ') || '—'}</dd>
                </div>
              </dl>
            </details>
          )}
        </div>
      </header>

      <section className="workspace-controls" aria-label="Камера и управление лекцией">
        <div className="workspace-camera">{camera}</div>
        <div className="lecture-actions unified">{actions}</div>
      </section>

      <div className="workspace-monitor">
        <section className="workspace-video" aria-label="Видеопоток">
          <div className="video-frame large">{video}</div>
        </section>
        <aside className="detected-panel" aria-label="Распознанные студенты">
          <div className="detected-header">
            <div>
              <h2>
                Распознанные <span className="badge">{attendanceCount}</span>
              </h2>
              <p>За текущий запуск лекции</p>
            </div>
            <button className="btn ghost" onClick={onClear} disabled={attendanceCount === 0}>
              Очистить
            </button>
          </div>
          <div
            className="detected-list"
            tabIndex={attendanceCount ? 0 : undefined}
            role="region"
            aria-label="Список распознанных студентов"
          >
            {attendance}
          </div>
        </aside>
      </div>

      <section className="workspace-reports" aria-label="Отчёты и аналитика">
        <h2>Отчёты и аналитика</h2>
        <div className="workspace-report-actions">{reports}</div>
      </section>
    </section>
  )
}

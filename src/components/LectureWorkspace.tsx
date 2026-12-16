import type { ReactNode } from 'react'
import type { Lecture } from '../types'
import { formatSchedule } from '../utils/lectureTime'
import './lecture-workspace.css'

type Props = {
  hidden?: boolean
  lecture?: Lecture
  syncing?: boolean
  onBack: () => void
  camera: ReactNode
  actions: ReactNode
  reports: ReactNode
  analytics: ReactNode
  video: ReactNode
  attendance: ReactNode
  timer: string
  timeZone?: string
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

export default function LectureWorkspace({
  hidden,
  lecture,
  syncing,
  onBack,
  camera,
  actions,
  reports,
  analytics,
  video,
  attendance,
  timer,
  timeZone,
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
              <span className={'workspace-badge ' + lecture.status} role="timer">
                {timer}
              </span>
            )}
            {syncing && <small role="status">Обновляем статус…</small>}
          </div>
          {lecture && (
            <details key={lecture.id} className="workspace-info">
              <summary>
                <span className="workspace-date">
                  По расписанию · {formatSchedule(lecture.date, timeZone)}
                  {' · '}
                  {lecture.duration_minutes ? lecture.duration_minutes + ' мин' : '—'}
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
        {analytics}
      </header>

      <section className="workspace-controls" aria-label="Камера и управление лекцией">
        <div className="workspace-camera">{camera}</div>
        <div className="lecture-actions unified">{actions}</div>
      </section>

      <div className="workspace-monitor">
        <section className="workspace-video" aria-label="Видеопоток">
          <div className="video-frame large">{video}</div>
        </section>
        <aside className="detected-panel" aria-label="Журнал лекции">
          {attendance}
        </aside>
      </div>

      <section className="workspace-reports" aria-label="Выгрузка CSV">
        <h2>Выгрузка CSV</h2>
        <div className="workspace-report-actions">{reports}</div>
      </section>
    </section>
  )
}

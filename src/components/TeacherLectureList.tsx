import { useRef, useState } from 'react';
import './teacher-catalog.css';
import { lectureStatus, type Lecture } from '../types';

const sortLabels: Record<string, string> = {
  newest: 'Сначала новые',
  oldest: 'Сначала ранние',
  subject: 'По предмету',
};

export type StartIntent = { action: 'create' } | { action: 'join'; runId: string | null };

type Props = {
  hidden: boolean;
  lectures: Lecture[];
  loading: boolean;
  error: string;
  deleteError: string;
  busy: boolean;
  canBrowseWhileBusy?: boolean;
  deletingId: number | null;
  activeId: number | null;
  syncingId: number | null;
  onRetry: () => void;
  onCreate: () => void;
  onOpen: (lecture: Lecture) => void;
  onEdit: (lecture: Lecture) => void;
  onDelete: (lecture: Lecture) => void;
  onStart: (lecture: Lecture, intent: StartIntent) => void;
};

export default function TeacherLectureList(props: Props) {
  const [query, setQuery] = useState('');
  const [subject, setSubject] = useState('');
  const [day, setDay] = useState('');
  const [order, setOrder] = useState('newest');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterToggle = useRef<HTMLButtonElement>(null);
  const openForm = (button: HTMLButtonElement, lecture?: Lecture) => {
    // Safari doesn't focus buttons on pointer clicks. Give the dialog a return target.
    button.focus({ preventScroll: true });
    if (lecture) props.onEdit(lecture);
    else props.onCreate();
  };
  const searchTerm = query.trim().toLocaleLowerCase('ru');
  const subjects = new Map(
    props.lectures.map((lecture) => [lecture.subject_id, lecture.subject_name])
  );
  const activeFilters = [
    {
      key: 'subject',
      label: subject && (subjects.get(Number(subject)) || 'Недоступный предмет'),
      clear: () => setSubject(''),
    },
    { key: 'day', label: day.split('-').reverse().join('.'), clear: () => setDay('') },
    {
      key: 'order',
      label: order !== 'newest' && sortLabels[order],
      clear: () => setOrder('newest'),
    },
  ].filter((filter) => filter.label);
  const rows = props.lectures
    .filter((lecture) => {
      const date = new Date(lecture.date);
      const localDay = [
        date.getFullYear(),
        String(date.getMonth() + 1).padStart(2, '0'),
        String(date.getDate()).padStart(2, '0'),
      ].join('-');
      const searchable = [
        lecture.subject_name,
        lecture.room,
        lecture.camera,
        ...lecture.group_ids,
        ...lecture.department_codes,
        lectureStatus[lecture.status],
        date.toLocaleDateString('ru-RU'),
      ]
        .join(' ')
        .toLocaleLowerCase('ru');
      return (
        (!day || day === localDay) &&
        (!subject || String(lecture.subject_id) === subject) &&
        searchable.includes(searchTerm)
      );
    })
    .sort((a, b) => {
      if (order === 'subject') {
        const byName = a.subject_name.localeCompare(b.subject_name, 'ru');
        if (byName) return byName;
      }
      const byDate = Date.parse(b.date) - Date.parse(a.date) || b.id - a.id;
      return order === 'oldest' ? -byDate : byDate;
    });

  return (
    <section className="lecture-catalog" hidden={props.hidden}>
      <header className="catalog-heading">
        <div>
          <span className="catalog-eyebrow">Кабинет преподавателя</span>
          <h2>Мои лекции</h2>
        </div>
        <button
          className="btn primary"
          disabled={props.busy}
          onClick={(event) => openForm(event.currentTarget)}
        >
          Создать лекцию
        </button>
      </header>
      <div className="catalog-filters">
        <label className="catalog-search">
          <span>Поиск</span>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Предмет, группа, аудитория"
          />
        </label>
        <button
          ref={filterToggle}
          type="button"
          className="btn catalog-filter-toggle"
          aria-expanded={filtersOpen}
          aria-controls="catalog-extra-filters"
          onClick={() => setFiltersOpen((open) => !open)}
        >
          Фильтры
          {!!activeFilters.length && <span>{activeFilters.length}</span>}
        </button>
        <div className="catalog-extra-filters" id="catalog-extra-filters">
          <label>
            Предмет
            <select value={subject} onChange={(e) => setSubject(e.target.value)}>
              <option value="">Все предметы</option>
              {subject && !subjects.has(Number(subject)) && (
                <option value={subject}>Недоступный предмет</option>
              )}
              {[...subjects]
                .sort((a, b) => a[1].localeCompare(b[1], 'ru'))
                .map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
            </select>
          </label>
          <label>
            Дата
            <input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
          </label>
          <label>
            Сортировка
            <select value={order} onChange={(e) => setOrder(e.target.value)}>
              {Object.entries(sortLabels).map(([value, name]) => (
                <option key={value} value={value}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {!!activeFilters.length && !filtersOpen && (
          <div className="catalog-applied">
            {activeFilters.map(({ key, label, clear }) => (
              <button
                key={key}
                type="button"
                aria-label={`Снять фильтр «${label}»`}
                onClick={() => {
                  clear();
                  filterToggle.current?.focus({ preventScroll: true });
                }}
              >
                <span>{label}</span>
                <span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
        )}
      </div>
      {props.error && (
        <p role="alert">
          {props.error}{' '}
          <button className="btn" onClick={props.onRetry}>
            Повторить
          </button>
        </p>
      )}
      {props.deleteError && (
        <p className="lecture-form-error" role="alert">
          {props.deleteError}
        </p>
      )}
      {!rows.length && !props.error && (
        <p className="catalog-empty" role="status">
          {props.loading
            ? 'Загрузка лекций…'
            : props.lectures.length
              ? 'По заданным условиям лекций нет'
              : 'Лекций пока нет'}
        </p>
      )}
      {!!rows.length && <p className="catalog-result-count">Показано лекций: {rows.length}</p>}
      <div className="catalog-grid">
        {rows.map((lecture) => (
          <article key={lecture.id} data-lecture-id={lecture.id}>
            <header>
              <h3>{lecture.subject_name}</h3>
              <time dateTime={lecture.date}>
                {new Date(lecture.date).toLocaleString('ru-RU', {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                })}
              </time>
              <span className={'catalog-status ' + lecture.status}>
                {props.syncingId === lecture.id
                  ? 'Обновляем статус…'
                  : lectureStatus[lecture.status]}
              </span>
            </header>
            <dl>
              <dt>Длительность</dt>
              <dd>{lecture.duration_minutes ?? 90} мин</dd>
              {lecture.room && (
                <>
                  <dt>Аудитория</dt>
                  <dd>{lecture.room}</dd>
                </>
              )}
              {lecture.camera && (
                <>
                  <dt>Камера</dt>
                  <dd>{lecture.camera}</dd>
                </>
              )}
              <dt>Направления</dt>
              <dd>{lecture.department_codes.join(', ') || '—'}</dd>
              <dt>Группы</dt>
              <dd>{lecture.group_ids.join(', ') || '—'}</dd>
            </dl>
            {lecture.has_attendance && (
              <p className="lecture-delete-reason" id={`lecture-delete-reason-${lecture.id}`}>
                Удаление недоступно: есть отметки посещаемости.
              </p>
            )}
            <footer>
              <button
                className="btn catalog-open"
                disabled={props.busy && !props.canBrowseWhileBusy && props.activeId !== lecture.id}
                onClick={() => props.onOpen(lecture)}
              >
                Открыть
              </button>
              <button
                className="btn"
                disabled={
                  props.busy || props.syncingId === lecture.id || lecture.status === 'running'
                }
                onClick={(event) => openForm(event.currentTarget, lecture)}
              >
                Редактировать
              </button>
              <button
                className="btn primary"
                disabled={props.busy || props.syncingId === lecture.id}
                onClick={() => props.onStart(lecture, lecture.status === 'running'
                  ? { action: 'join', runId: null }
                  : { action: 'create' })}
              >
                {lecture.status === 'running' ? 'Подключиться' : 'Запустить'}
              </button>
              <button
                className="btn lecture-delete"
                disabled={
                  props.busy ||
                  props.syncingId === lecture.id ||
                  lecture.status === 'running' ||
                  lecture.has_attendance
                }
                aria-describedby={
                  lecture.has_attendance ? `lecture-delete-reason-${lecture.id}` : undefined
                }
                onClick={() => props.onDelete(lecture)}
              >
                {props.deletingId === lecture.id ? 'Удаление…' : 'Удалить'}
              </button>
            </footer>
          </article>
        ))}
      </div>
    </section>
  );
}

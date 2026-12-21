import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import './teacher-catalog.css';
import { dateKey, formatTime, siteZone } from '../utils/lectureTime';
import { lectureStatus, type Lecture } from '../types';

const sortLabels: Record<string, string> = {
  schedule: 'По расписанию',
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
  onAnalytics: (lecture?: Lecture) => void;
  onCreate: () => void;
  onOpen: (lecture: Lecture) => void;
  onEdit: (lecture: Lecture) => void;
  onDelete: (lecture: Lecture) => void;
  onStart: (lecture: Lecture, intent: StartIntent) => void;
};

const tabs = ['Все', 'Сегодня', 'Предстоящие', 'Прошедшие'] as const;
const pageSize = 7;

export default function TeacherLectureList(props: Props) {
  const [query, setQuery] = useState('');
  const [subject, setSubject] = useState('');
  const [day, setDay] = useState('');
  const [order, setOrder] = useState('schedule');
  const [tab, setTab] = useState<(typeof tabs)[number]>('Все');
  const [page, setPage] = useState(1);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [menu, setMenu] = useState<{
    id: number;
    status: Lecture['status'];
    above: boolean;
  } | null>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  // The standalone demo mounts the catalog without the application header.
  const attach = useCallback((element: HTMLElement | null) => {
    if (element) setHost(element.ownerDocument.getElementById('teacher-navigation'));
  }, []);
  const filterToggle = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (menu || !menuButton.current) return;
    // A refresh can remove the focused menu item before the next key press.
    const trigger = menuButton.current;
    if (
      document.activeElement === document.body ||
      trigger.parentElement?.contains(document.activeElement)
    )
      trigger.focus({ preventScroll: true });
    menuButton.current = null;
  }, [menu]);
  useEffect(() => {
    if (!menu) return;
    const dismiss = (e: PointerEvent) => {
      if (!menuButton.current?.parentElement?.contains(e.target as Node)) setMenu(null);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [menu]);
  const resetPage = () => {
    setPage(1);
    setExpanded(null);
    setMenu(null);
  };
  const reset = () => {
    resetPage();
    setTab('Все');
    setQuery('');
    setSubject('');
    setDay('');
    setOrder('schedule');
  };
  const subjects = new Map(
    props.lectures.map((lecture) => [lecture.subject_id, lecture.subject_name])
  );
  const search = query.trim().toLocaleLowerCase('ru');
  const now = new Date();
  const localDays = new Map<string, string>();
  const rows = props.lectures
    .flatMap((lecture) => {
      if (subject && String(lecture.subject_id) !== subject) return [];
      const zone = lecture.time_zone || siteZone;
      const date = dateKey(lecture.date, zone);
      if (day && date !== day) return [];
      const today = localDays.get(zone) ?? dateKey(now, zone);
      localDays.set(zone, today);
      const start = Date.parse(lecture.date);
      const past =
        lecture.status === 'completed' ||
        (lecture.status === 'scheduled' &&
          start + lecture.duration_minutes * 60000 <= now.getTime());
      const rank = lecture.status === 'running' ? 0 : past ? 2 : 1;
      if (
        (tab === 'Сегодня' && date !== today) ||
        (tab === 'Прошедшие' && !past) ||
        (tab === 'Предстоящие' && rank !== 1)
      )
        return [];
      const fullDate = date.split('-').reverse().join('.');
      if (
        search &&
        ![
          lecture.subject_name,
          lecture.room,
          lecture.camera,
          ...lecture.group_ids,
          ...lecture.department_codes,
          lectureStatus[lecture.status],
          fullDate,
          date,
        ]
          .join(' ')
          .toLocaleLowerCase('ru')
          .includes(search)
      )
        return [];
      return [{ lecture, rank, start, zone, date, today, fullDate }];
    })
    .sort((a, b) => {
      const byDate = a.start - b.start || a.lecture.id - b.lecture.id;
      if (order === 'schedule') return a.rank - b.rank || (a.rank === 2 ? -byDate : byDate);
      if (order === 'subject')
        return a.lecture.subject_name.localeCompare(b.lecture.subject_name, 'ru') || -byDate;
      return order === 'oldest' ? byDate : -byDate;
    });
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const current = Math.min(page, pages);
  const offset = (current - 1) * pageSize;
  const pageRows = rows.slice(offset, offset + pageSize);
  // Never reuse an open action menu for a different set of actions after polling.
  if (
    menu &&
    !pageRows.some(({ lecture }) => lecture.id === menu.id && lecture.status === menu.status)
  )
    setMenu(null);
  const offPageLecture =
    props.activeId !== null && !pageRows.some(({ lecture }) => lecture.id === props.activeId)
      ? props.lectures.find((lecture) => lecture.id === props.activeId)
      : undefined;
  const firstPage = Math.max(1, Math.min(current - 3, pages - 6));
  const turn = (n: number) => {
    setPage(n);
    setExpanded(null);
    setMenu(null);
    window.scrollTo(0, 0);
  };
  const navigation = (
    <nav className="catalog-nav" aria-label="Кабинет преподавателя">
      <button
        aria-current="page"
        onClick={() => {
          reset();
          window.scrollTo(0, 0);
        }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1" />
        </svg>
        Мои лекции
      </button>
      <button
        aria-haspopup="dialog"
        onClick={(e) => {
          e.currentTarget.focus({ preventScroll: true });
          props.onAnalytics();
        }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M4 3v17h17M9 15V9M14 15V4M19 15v-3" />
        </svg>
        Аналитика
      </button>
    </nav>
  );
  const applied = [
    {
      key: 'subject',
      label: subject && (subjects.get(Number(subject)) || 'Недоступный предмет'),
      clear: () => setSubject(''),
    },
    { key: 'day', label: day.split('-').reverse().join('.'), clear: () => setDay('') },
    {
      key: 'order',
      label: order !== 'schedule' && sortLabels[order],
      clear: () => setOrder('schedule'),
    },
  ];
  return (
    <section className="lecture-catalog" id="teacher-lectures" ref={attach} hidden={props.hidden}>
      {!props.hidden && (host ? createPortal(navigation, host) : navigation)}
      <header className="catalog-heading">
        <h2>
          Мои лекции <span>{rows.length}</span>
        </h2>
        <button
          className="btn primary"
          disabled={props.busy}
          aria-haspopup="dialog"
          onClick={(e) => {
            e.currentTarget.focus({ preventScroll: true });
            props.onCreate();
          }}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 12h16M12 4v16" />
          </svg>
          Создать лекцию
        </button>
      </header>
      {offPageLecture && (
        <section className="catalog-session" aria-label="Активная лекция">
          <strong>Активная лекция · {offPageLecture.subject_name}</strong>
          <button className="btn primary" onClick={() => props.onOpen(offPageLecture)}>
            Вернуться
          </button>
        </section>
      )}
      {props.error && (
        <p role="alert">
          {props.error}{' '}
          <button className="btn" onClick={props.onRetry}>
            Повторить
          </button>
        </p>
      )}
      {props.deleteError && (
        <p role="alert" className="lecture-form-error">
          {props.deleteError}
        </p>
      )}
      <div className="catalog-sheet">
        <div className="catalog-tools">
          <div className="catalog-tabs">
            {tabs.map((name) => (
              <button
                key={name}
                aria-pressed={tab === name}
                onClick={() => {
                  setTab(name);
                  resetPage();
                }}
              >
                {name}
              </button>
            ))}
          </div>
          <label className="catalog-search">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="10" cy="10" r="7" />
              <path d="m15 15 6 6" />
            </svg>
            <input
              type="search"
              aria-label="Поиск лекций"
              placeholder="Предмет, группа, аудитория"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                resetPage();
              }}
            />
          </label>
          <select
            className="catalog-subject"
            aria-label="Предмет"
            value={subject}
            onChange={(e) => {
              setSubject(e.target.value);
              resetPage();
            }}
          >
            <option value="">Все предметы</option>
            {subject && !subjects.has(Number(subject)) && (
              <option value={subject}>Недоступный предмет</option>
            )}
            {[...subjects]
              .sort((a, b) => a[1].localeCompare(b[1], 'ru'))
              .map(([id, name]) => (
                <option value={id} key={id}>
                  {name}
                </option>
              ))}
          </select>
          <button
            className="btn catalog-toggle"
            ref={filterToggle}
            aria-expanded={filtersOpen}
            aria-controls="catalog-extra"
            onClick={() => setFiltersOpen(!filtersOpen)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 7H7M11 7H21M3 17H13M17 17H21M7 5H11V9H7ZM13 15H17V19H13Z" />
            </svg>
            Фильтры
          </button>
          <div id="catalog-extra" hidden={!filtersOpen}>
            <label>
              Дата
              <input
                type="date"
                value={day}
                onChange={(e) => {
                  setDay(e.target.value);
                  resetPage();
                }}
              />
            </label>
            <label>
              Сортировка
              <select
                value={order}
                onChange={(e) => {
                  setOrder(e.target.value);
                  resetPage();
                }}
              >
                {Object.entries(sortLabels).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <button onClick={reset}>Сбросить</button>
          </div>
          {!filtersOpen && (
            <div className="catalog-applied">
              {applied.map(
                ({ key, label, clear }) =>
                  label && (
                    <button
                      key={key}
                      className={'chip-' + key}
                      aria-label={'Снять фильтр «' + label + '»'}
                      onClick={() => {
                        clear();
                        resetPage();
                        filterToggle.current?.focus({ preventScroll: true });
                      }}
                    >
                      {label} ×
                    </button>
                  )
              )}
            </div>
          )}
        </div>
        <div className="catalog-line catalog-columns">
          <button
            onClick={() => {
              setOrder('subject');
              resetPage();
            }}
          >
            Предмет
          </button>
          <button
            onClick={() => {
              setOrder(order === 'newest' ? 'oldest' : 'newest');
              resetPage();
            }}
          >
            Дата и время {order === 'newest' ? '↓' : order === 'oldest' ? '↑' : '↕'}
          </button>
          <span>Группы</span>
          <span className="catalog-room">Аудитория</span>
          <span>Статус</span>
        </div>
        {!rows.length && !props.error ? (
          <p className="catalog-empty" role="status">
            {props.loading
              ? 'Загрузка лекций…'
              : props.lectures.length
                ? 'По заданным условиям лекций нет'
                : 'Лекций пока нет'}{' '}
            {props.lectures.length > 0 && <button onClick={reset}>Сбросить фильтры</button>}
          </p>
        ) : (
          pageRows.map(({ lecture, zone, date, today, fullDate, start }) => {
            const active = expanded === lecture.id;
            const toggle = () => setExpanded(active ? null : lecture.id);
            const running = lecture.status === 'running',
              done = lecture.status === 'completed',
              syncing = props.syncingId === lecture.id;
            const blocked = props.busy || syncing;
            const canOpen =
              !props.busy || props.canBrowseWhileBusy || props.activeId === lecture.id;
            const reason = running
              ? 'Нельзя изменить или удалить идущую лекцию.'
              : lecture.has_attendance
                ? 'Удаление недоступно: есть отметки посещаемости.'
                : '';
            const label =
              date === today
                ? 'Сегодня'
                : Date.parse(date) - Date.parse(today) === 86400000
                  ? 'Завтра'
                  : new Date(start).toLocaleDateString('ru-RU', {
                      day: 'numeric',
                      month: 'short',
                      year: date.slice(0, 4) !== today.slice(0, 4) ? 'numeric' : undefined,
                      timeZone: zone,
                    });
            const startLecture = () =>
              props.onStart(
                lecture,
                running ? { action: 'join', runId: null } : { action: 'create' }
              );
            const open = () => props.onOpen(lecture);
            const showMenu = menu?.id === lecture.id;
            return (
              <article
                key={lecture.id}
                data-lecture-id={lecture.id}
                className={'catalog-row ' + lecture.status}
              >
                <div
                  className="catalog-line"
                  onClick={(event) => {
                    if (
                      !(event.target as Element).closest('button, .catalog-options') &&
                      !window.getSelection()?.toString()
                    )
                      toggle();
                  }}
                >
                  <button
                    className="catalog-title"
                    aria-expanded={active}
                    aria-controls={'details-' + lecture.id}
                    onClick={toggle}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M9 6l6 6-6 6" />
                    </svg>
                    {lecture.subject_name}
                  </button>
                  <time dateTime={lecture.date} title={fullDate + ' · ' + zone}>
                    {label}, {formatTime(lecture.date, zone)}
                    <small>
                      {lecture.duration_minutes ? lecture.duration_minutes + ' мин' : '—'}
                      {lecture.room && (
                        <span className="catalog-mobile-room"> · Ауд. {lecture.room}</span>
                      )}
                    </small>
                  </time>
                  <div className="catalog-groups">
                    {lecture.group_ids.slice(0, 2).join(', ') || '—'}
                    {lecture.group_ids.length > 2 && (
                      <button
                        onClick={toggle}
                        aria-expanded={active}
                        aria-label={'Ещё групп · ' + (lecture.group_ids.length - 2)}
                      >
                        +{lecture.group_ids.length - 2}
                      </button>
                    )}
                  </div>
                  <span className="catalog-room">{lecture.room || '—'}</span>
                  <span className={'catalog-status ' + lecture.status}>
                    {syncing ? 'Обновляем статус…' : lectureStatus[lecture.status]}
                  </span>
                  {props.activeId === lecture.id ? (
                    <button className="btn primary catalog-action" onClick={open}>
                      Вернуться
                    </button>
                  ) : done ? (
                    <button
                      key="journal"
                      className="catalog-action"
                      aria-haspopup="dialog"
                      onClick={(e) => {
                        e.currentTarget.focus({ preventScroll: true });
                        props.onAnalytics(lecture);
                      }}
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M5 3h14v18H5zM9 3v18M12 8h4M12 12h4" />
                      </svg>
                      Журнал
                    </button>
                  ) : (
                    <button
                      key={lecture.status}
                      className={'btn catalog-action ' + (running ? 'primary' : 'catalog-start')}
                      disabled={blocked}
                      onClick={startLecture}
                    >
                      {running ? 'Подключиться' : 'Запустить'}
                    </button>
                  )}
                  <div
                    className="catalog-options"
                    onKeyDown={(e) => {
                      if (showMenu && e.key === 'Escape') {
                        setMenu(null);
                        menuButton.current?.focus();
                      }
                    }}
                    onBlur={(e) => {
                      if (showMenu && e.relatedTarget && !e.currentTarget.contains(e.relatedTarget))
                        setMenu(null);
                    }}
                  >
                    <button
                      className="catalog-more"
                      aria-label="Другие действия"
                      aria-expanded={showMenu}
                      onClick={(e) => {
                        e.currentTarget.focus({ preventScroll: true });
                        menuButton.current = e.currentTarget;
                        const bounds = e.currentTarget.getBoundingClientRect();
                        setMenu(
                          showMenu
                            ? null
                            : {
                                id: lecture.id,
                                status: lecture.status,
                                above: window.innerHeight - bounds.bottom < 240 && bounds.top > 270,
                              }
                        );
                      }}
                    >
                      ···
                    </button>
                    <div
                      className={'catalog-menu' + (menu?.above ? ' above' : '')}
                      hidden={!showMenu}
                      onClickCapture={(e) => {
                        if ((e.target as HTMLElement).closest('button:enabled')) {
                          menuButton.current?.focus({ preventScroll: true });
                          setMenu(null);
                        }
                      }}
                    >
                      <button className="catalog-open" disabled={!canOpen} onClick={open}>
                        Открыть
                      </button>
                      {done ? (
                        <button key="restart" disabled={blocked} onClick={startLecture}>
                          Запустить повторно
                        </button>
                      ) : (
                        <button aria-haspopup="dialog" onClick={() => props.onAnalytics(lecture)}>
                          Журнал
                        </button>
                      )}
                      <button disabled={blocked || running} onClick={() => props.onEdit(lecture)}>
                        Редактировать
                      </button>
                      <button
                        className="lecture-delete"
                        disabled={blocked || !!reason}
                        aria-describedby={reason ? 'reason-' + lecture.id : undefined}
                        onClick={() => props.onDelete(lecture)}
                      >
                        {props.deletingId === lecture.id ? 'Удаление…' : 'Удалить'}
                      </button>
                      {reason && <small id={'reason-' + lecture.id}>{reason}</small>}
                    </div>
                  </div>
                </div>
                <div className="catalog-details" id={'details-' + lecture.id} hidden={!active}>
                  <span>
                    {fullDate} · {formatTime(lecture.date, zone)} · {zone}
                  </span>
                  <span>Направления · {lecture.department_codes.join(', ') || '—'}</span>
                  <span>Группы · {lecture.group_ids.join(', ') || '—'}</span>
                  <span>Камера · {lecture.camera || '—'}</span>
                  <span>Аудитория · {lecture.room || '—'}</span>
                  <button disabled={!canOpen} onClick={open}>
                    Открыть →
                  </button>
                </div>
              </article>
            );
          })
        )}
        {!!rows.length && (
          <nav aria-label="Страницы списка лекций" className="catalog-pages">
            <span aria-live="polite">
              {offset + 1}–{Math.min(offset + pageSize, rows.length)} из {rows.length}
            </span>
            <button
              aria-label="Предыдущая страница"
              disabled={current === 1}
              onClick={() => turn(current - 1)}
            >
              ‹
            </button>
            {Array.from({ length: Math.min(7, pages) }, (_, i) => firstPage + i).map((n) => (
              <button
                key={n}
                className="catalog-number"
                aria-current={current === n ? 'page' : undefined}
                onClick={() => turn(n)}
              >
                {n}
              </button>
            ))}
            <small>
              {current} / {pages}
            </small>
            <button
              aria-label="Следующая страница"
              disabled={current === pages}
              onClick={() => turn(current + 1)}
            >
              ›
            </button>
          </nav>
        )}
      </div>
    </section>
  );
}

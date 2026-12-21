import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  assessmentLabel,
  formatActual,
  formatPercent,
  formatPresence,
  exactSeconds,
} from '../utils/attendance';
import { dateKey, formatSchedule, formatSeen, formatTime } from '../utils/lectureTime';
import {
  assessmentReason,
  attendanceMatrix,
  attendanceWeeks,
  reportBuckets,
  statusLabels,
  studentName,
  summarizeAttendance,
  type AttendanceRow,
  type ReportRules,
  type TeacherReport,
  type ReportLecture,
} from '../utils/teacherReport';

type Source = { report: TeacherReport; rules: ReportRules };
type JournalLink = (id: number, item?: AttendanceRow, focus?: string) => void;
type Week = ReturnType<typeof attendanceWeeks>[number];
const shortDate = (date: string) => date.slice(5).split('-').reverse().join('.');
const percent = (value: number | null) => formatPercent(value, []).replace('≈ ', '');

function WeekChart({
  weeks,
  openWeek,
  threshold,
}: {
  weeks: Week[];
  openWeek: (week: Week) => void;
  threshold: number;
}) {
  const [touchWeek, setTouchWeek] = useState<string>();
  const touch = useRef(false);
  const [hover, setHover] = useState<string>();
  const selected = weeks.find((w) => w.start === (touchWeek ?? hover));
  const detail = (w: Week) =>
    shortDate(w.start) +
    ' – ' +
    shortDate(w.end) +
    ' · ' +
    (w.total
      ? percent(w.attendance) + ' · ' + w.present + ' из ' + w.total
      : 'Нет итоговых данных');
  const x = (i: number) => (100 * (i + 0.5)) / weeks.length;
  const path = weeks
    .map((w, i) =>
      w.attendance === null
        ? ''
        : (weeks[i - 1]?.attendance == null ? 'M' : 'L') + x(i) + ' ' + (100 - w.attendance)
    )
    .join(' ');
  return (
    <section className="report-weekly" aria-label="Посещаемость по неделям">
      <div className="overview-title">
        <h3>Динамика по неделям</h3>
        <span>{selected ? detail(selected) : 'Достигли порога ' + threshold + '%'}</span>
        {touchWeek && selected && selected.ids.length > 0 && (
          <button className="report-link week-touch" onClick={() => openWeek(selected)}>
            Открыть →
          </button>
        )}
      </div>
      <div className="week-plot">
        {[100, 75, 50, 25, 0].map((v) => (
          <div key={v} className="week-grid" style={{ top: 100 - v + '%' }}>
            {v}%
          </div>
        ))}
        <div className="week-scroll" data-scroll="weeks">
          <div className="week-series" style={{ minWidth: weeks.length * 68 }}>
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              <path
                d={path}
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            {weeks.map((w) => (
              <button
                type="button"
                className="week-point"
                key={w.start}
                aria-label={detail(w)}
                data-focus={'week-' + w.start}
                disabled={!w.ids.length}
                onPointerDown={(event) => {
                  touch.current = event.pointerType === 'touch';
                }}
                onPointerEnter={(event) => {
                  if (event.pointerType === 'mouse') {
                    setTouchWeek(undefined);
                    setHover(w.start);
                  }
                }}
                onPointerLeave={(event) => {
                  if (event.pointerType === 'mouse') setHover(undefined);
                }}
                onFocus={() => setHover(w.start)}
                onBlur={() => setHover(undefined)}
                onClick={(e) => {
                  if (e.detail && touch.current && touchWeek !== w.start) {
                    setTouchWeek(w.start);
                    return;
                  }
                  openWeek(w);
                }}
              >
                {w.attendance !== null ? (
                  <span style={{ bottom: w.attendance + '%' }}>{percent(w.attendance)}</span>
                ) : (
                  <i aria-hidden="true">Нет итогов</i>
                )}
                <small>{shortDate(w.start)}</small>
              </button>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

export function OverviewCharts({
  report,
  rules,
  openWeek,
  selectGroup,
  allGroups,
}: Source & {
  openWeek: (week: Week) => void;
  selectGroup: (key: string) => void;
  allGroups: () => void;
}) {
  const weeks = useMemo(() => attendanceWeeks(report, rules), [report, rules]);
  const groups = useMemo(
    () =>
      reportBuckets(report, 'groups')
        .map((b) => ({ key: b.key, ...summarizeAttendance(b.rows, rules) }))
        .sort((a, b) => (b.attendance ?? -1) - (a.attendance ?? -1)),
    [report, rules]
  );
  return (
    <div className="overview-charts">
      <WeekChart weeks={weeks} openWeek={openWeek} threshold={rules.config.presentThreshold} />
      <section className="report-weekly">
        <div className="overview-title">
          <h3>Сравнение групп</h3>
          <button className="report-link" data-focus="groups" onClick={allGroups}>
            Все группы →
          </button>
        </div>
        <div className="overview-groups">
          {!groups.length && <span>Нет групп</span>}
          {groups.slice(0, 5).map((g) => (
            <button
              key={g.key}
              type="button"
              data-focus={'group-' + g.key}
              onClick={() => selectGroup(g.key)}
              aria-label={g.key + ' · достигли порога ' + g.present + ' из ' + g.total}
            >
              <span>{g.key}</span>
              <span className="report-bar">
                <i style={{ width: (g.attendance ?? 0) + '%' }} />
              </span>
              <strong>{percent(g.attendance)}</strong>
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}

function VisitDetails({
  item,
  lecture,
  rules,
  close,
  openJournal,
}: {
  item: AttendanceRow;
  lecture: ReportLecture;
  rules: ReportRules;
  close: () => void;
  openJournal: JournalLink;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const status = rules.status(item);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      className="visit-detail"
      ref={ref}
      aria-label="Данные посещения"
      onCancel={(event) => {
        event.stopPropagation();
        event.preventDefault();
        close();
      }}
    >
      <h3>{studentName(item)}</h3>
      <p>
        ИСУ {item.isu} · {formatSchedule(lecture.date, lecture.time_zone)} · №{lecture.lecture_id}
      </p>
      <p>
        {assessmentReason(lecture)}
        {status && ' · ' + statusLabels[status]}
      </p>
      <dl>
        <dt>Присутствие</dt>
        <dd>
          {formatPresence(item.present_us, item.detection_count)}
          {!!item.present_us && !!lecture.actual_duration_us && (
            <> из {formatActual(lecture.actual_duration_us)}</>
          )}
        </dd>
        {!!item.present_us && (
          <>
            <dt>Точное время</dt>
            <dd>{exactSeconds(item.present_us)} с</dd>
          </>
        )}
        {status && rules.percent(item) !== null && (
          <>
            <dt>Доля времени</dt>
            <dd>{cellLabel(item, rules)}</dd>
          </>
        )}
        <dt>Последняя отметка</dt>
        <dd>{formatSeen(item.last_seen_at, lecture.date, lecture.time_zone)}</dd>
        <dt>Отметок</dt>
        <dd>{item.detection_count}</dd>
      </dl>
      <div className="report-actions">
        <button className="report-btn" onClick={close}>
          Закрыть
        </button>
        <button
          className="report-btn"
          onClick={() =>
            openJournal(lecture.lecture_id, item, 'cell-' + lecture.lecture_id + '-' + item.isu)
          }
        >
          В журнал
        </button>
      </div>
    </dialog>
  );
}

function cellLabel(item: AttendanceRow, rules: ReportRules) {
  if (!item.detection_count) return '—';
  if (!item.present_us) return '?';
  if (!rules.status(item)) return formatActual(item.present_us);
  return formatPercent(rules.percent(item), [
    rules.config.partialThreshold,
    rules.config.presentThreshold,
  ]);
}

export function AttendanceMatrix({
  report,
  rules,
  search,
  searching,
  openJournal,
  page,
  turnPage,
}: Source & {
  search: ReactNode;
  searching: boolean;
  openJournal: JournalLink;
  page: number;
  turnPage: (page: number) => void;
}) {
  const { columns, students } = useMemo(() => attendanceMatrix(report), [report]);
  const [visit, setVisit] = useState<AttendanceRow>();
  const scroll = useRef<HTMLDivElement>(null);
  const size = 50;
  const pages = Math.max(1, Math.ceil(students.length / size));
  const current = Math.min(pages, page);
  function go(to: number) {
    turnPage(to);
    if (scroll.current) {
      scroll.current.scrollTop = 0;
      scroll.current.focus();
      scroll.current.scrollIntoView({ block: 'start' });
    }
  }
  return (
    <section className="attendance-matrix">
      <div className="overview-title">
        <h3>Посещаемость по лекциям</h3>
        {search}
      </div>
      <div className="matrix-legend">
        <span>? &nbsp;Мало данных</span>
        <span>— &nbsp;Без отметок</span>
        <span>Пустая ячейка · вне состава</span>
      </div>
      {!students.length ? (
        <p className="report-empty">
          {searching ? 'Нет записей для выбранных фильтров.' : 'В группах пока нет студентов.'}
        </p>
      ) : (
        <div
          ref={scroll}
          className="matrix-scroll"
          data-scroll="matrix"
          tabIndex={0}
          role="region"
          aria-label="Посещаемость по лекциям"
        >
          <table>
            <thead>
              <tr>
                <th scope="col">Студент</th>
                {columns.map((l) => (
                  <th key={l.lecture_id} scope="col">
                    <button
                      className="report-link"
                      data-focus={'lecture-' + l.lecture_id}
                      onClick={() => openJournal(l.lecture_id)}
                      title={formatSchedule(l.date, l.time_zone)}
                    >
                      {shortDate(dateKey(l.date, l.time_zone))} · {formatTime(l.date, l.time_zone)}
                      <small>№{l.lecture_id}</small>
                      {l.assessment !== 'final' && (
                        <small className="matrix-quality">{assessmentLabel(l.assessment)}</small>
                      )}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {students.slice((current - 1) * size, current * size).map((s) => (
                <tr key={s.isu}>
                  <th scope="row">
                    {s.name}
                    <small>ИСУ {s.isu}</small>
                  </th>
                  {columns.map((l) => {
                    const item = s.cells.get(l.lecture_id);
                    if (!item)
                      return <td key={l.lecture_id} aria-label="Вне состава" title="Вне состава" />;
                    const status = rules.status(item);
                    const label = cellLabel(item, rules);
                    return (
                      <td key={l.lecture_id}>
                        <button
                          className={'report-status ' + (status ?? '')}
                          data-focus={'cell-' + l.lecture_id + '-' + s.isu}
                          aria-label={
                            s.name +
                            ' · №' +
                            l.lecture_id +
                            ' · ' +
                            label +
                            ' · ' +
                            (status ? statusLabels[status] : assessmentReason(l))
                          }
                          onClick={() => setVisit(item)}
                        >
                          {label}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {pages > 1 && (
        <div className="report-pagination">
          <span>Студентов · {students.length}</span>
          <button className="report-btn" disabled={current === 1} onClick={() => go(current - 1)}>
            Предыдущая
          </button>
          {current} / {pages}
          <button
            className="report-btn"
            disabled={current === pages}
            onClick={() => go(current + 1)}
          >
            Далее
          </button>
        </div>
      )}
      {visit && (
        <VisitDetails
          item={visit}
          rules={rules}
          lecture={rules.lecture(visit)}
          close={() => setVisit(undefined)}
          openJournal={openJournal}
        />
      )}
    </section>
  );
}

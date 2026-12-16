import { memo, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  exactSeconds,
  formatActual,
  formatPercent,
  formatPresence,
  GAP_SECONDS,
} from '../utils/attendance';
import { formatSchedule, formatSeen, siteZone } from '../utils/lectureTime';
import {
  assessmentReason,
  collator,
  reportCoverage,
  reportBuckets,
  statusLabels,
  studentName,
  summarizeAttendance,
  type AttendanceConfig,
  type AttendanceRow,
  type Filters,
  type ReportRules,
  type ReportLecture,
  type TeacherReport,
} from '../utils/teacherReport';

const views = {
  summary: 'Сводка',
  lectures: 'По лекциям',
  groups: 'По группам',
  students: 'По студентам',
  details: 'Отметки и отсутствующие',
};
type View = keyof typeof views;
export type PeriodView = Filters & {
  view: View;
  page: number;
  descending: boolean;
  config: AttendanceConfig;
};
const headings: Record<Exclude<View, 'summary'>, string[]> = {
  lectures: ['Лекция', 'Длительность', 'Группы', 'Распознано', 'Достигли порога'],
  groups: [
    'Группа',
    'Занятий в итоге',
    'Студентов',
    'Распознано пар',
    'Достигли порога',
    'Доля времени',
  ],
  students: [
    'Студент',
    'Группа',
    'Занятий с отметкой',
    'Присутствие',
    'Достигли порога',
    'Доля времени',
  ],
  details: ['Лекция', 'Студент', 'Группа', 'Последний раз', 'Присутствие', 'Статус'],
};
const pageSize = 50;
const ratio = (x: number, y: number) => (y ? `${x} из ${y}` : '—');

export function PeriodSettings({
  config,
  onApply,
}: {
  config: AttendanceConfig;
  onApply: (next: AttendanceConfig) => void;
}) {
  const [error, setError] = useState('');
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const next = {
      presentThreshold: Number(data.get('present')),
      partialThreshold: Number(data.get('partial')),
      gapSeconds: Number(data.get('gap')),
    };
    if (next.partialThreshold >= next.presentThreshold) {
      setError('Порог частичного присутствия должен быть ниже основного порога.');
      return;
    }
    setError('');
    onApply(next);
  }
  return (
    <details className="report-settings">
      <summary>
        Настройки расчёта · пороги {config.presentThreshold}/{config.partialThreshold}% ·{' '}
        {config.gapSeconds === GAP_SECONDS ? (
          'разрыв до 15 минут'
        ) : (
          <strong>Что если · разрыв до {config.gapSeconds} с</strong>
        )}
      </summary>
      <form key={JSON.stringify(config)} onSubmit={apply} className="report-settings-form">
        <label>
          Основной порог, %
          <input
            name="present"
            type="number"
            min={1}
            max={100}
            required
            defaultValue={config.presentThreshold}
          />
        </label>
        <label>
          Частично, %
          <input
            name="partial"
            type="number"
            min={1}
            max={99}
            required
            defaultValue={config.partialThreshold}
          />
        </label>
        <label>
          Что если · разрыв, с
          <input
            name="gap"
            type="number"
            min={5}
            max={GAP_SECONDS}
            required
            defaultValue={config.gapSeconds}
          />
        </label>
        <button className="report-btn" type="submit">
          Применить
        </button>
      </form>
      <p className="report-hint">
        {GAP_SECONDS} с = 15 мин. Для варианта «Что если» укажите от 5 до {GAP_SECONDS} секунд. Он
        меняет только этот отчёт и его выгрузку. Складываем промежутки между соседними отметками
        внутри одного запуска. Разрывы длиннее выбранного значения исключаем. Доли считаем от
        фактической длительности занятия.
      </p>
      {error && (
        <p className="report-error" role="alert">
          {error}
        </p>
      )}
    </details>
  );
}

function Actual({ lecture }: { lecture: ReportLecture }) {
  const duration = lecture.actual_duration_us;
  return (
    <span title={duration ? exactSeconds(duration) + ' с' : assessmentReason(lecture)}>
      {formatActual(duration)}
    </span>
  );
}

function TimeShare({ summary }: { summary: ReturnType<typeof summarizeAttendance> }) {
  return (
    <span
      title={
        summary.measured
          ? exactSeconds(summary.presentUs) + ' с из ' + exactSeconds(summary.actualUs) + ' с'
          : 'Нет измеримых пар'
      }
    >
      {formatPercent(summary.timeShare, [])}
      <small>Без измерения · {summary.unmeasured}</small>
    </span>
  );
}

const Coverage = memo(function Coverage({
  report,
  summary,
}: {
  report: TeacherReport;
  summary: boolean;
}) {
  const { final, excluded, reasons } = reportCoverage(report.lectures);
  const causes = [...reasons].map(([reason, n]) => (
    <span key={reason}>
      {reason} · {n}
    </span>
  ));
  return (
    <div className="report-coverage">
      <strong>
        В итогах · {final} из {report.lectures.length} занятий
      </strong>
      {excluded > 0 &&
        (summary ? (
          <>
            <span>Вне итогов · {excluded}</span>
            {causes}
          </>
        ) : (
          <details>
            <summary>Вне итогов · {excluded} · Причины</summary>
            {causes}
          </details>
        ))}
    </div>
  );
});

const PeriodSummary = memo(function PeriodSummary({
  report,
  rules,
}: {
  report: TeacherReport;
  rules: ReportRules;
}) {
  const total = summarizeAttendance(report.items, rules);
  const weeks = reportBuckets(report, 'weeks').filter((w) => w.finalCount);
  return (
    <section className="report-summary" aria-label="Сводка за период">
      <h3 className="report-section-title">Сводка за период</h3>
      <div className="report-metrics">
        <div>
          <span>Распознано хотя бы раз</span>
          <strong>{ratio(total.recognized, total.total)}</strong>
          <small>ожидаемых пар студент–лекция · {formatPercent(total.recognition, [])}</small>
        </div>
        <div>
          <span>Достигли порога {rules.config.presentThreshold}%</span>
          <strong>{ratio(total.present, total.total)}</strong>
          <small>ожидаемых пар студент–лекция · {formatPercent(total.attendance, [])}</small>
        </div>
        <div>
          <span>Доля времени присутствия</span>
          <strong
            title={
              total.measured
                ? exactSeconds(total.presentUs) + ' с из ' + exactSeconds(total.actualUs) + ' с'
                : undefined
            }
          >
            {formatPercent(total.timeShare, [])}
          </strong>
          <small>
            Измерено пар · {total.measured}. Без измерения · {total.unmeasured}
          </small>
        </div>
        <div>
          <span>Без отметок</span>
          <strong>{total.total ? total.absent : '—'}</strong>
          <small>Мало данных · {total.total ? total.lowData : '—'}</small>
        </div>
      </div>
      <p className="report-hint">
        Уникальных студентов с отметкой · {ratio(total.recognizedStudents, total.students)}. Доля
        времени — сумма измеренного присутствия, делённая на сумму фактических длительностей этих
        пар. Пары без отметок или без положительного интервала учитываются в количестве ожидаемых.
      </p>
      {!!weeks.length && (
        <section className="report-weekly" aria-label="Посещаемость по неделям">
          <h4>Динамика по неделям · достигли порога</h4>
          <div className="report-week-list">
            {weeks.map((week) => {
              const s = summarizeAttendance(week.rows, rules);
              return (
                <div key={week.key} className="report-week">
                  <span>с {week.key.split('-').reverse().join('.')}</span>
                  <div className="report-bar" aria-hidden="true">
                    <i style={{ width: (s.attendance ?? 0) + '%' }} />
                  </div>
                  <strong>{formatPercent(s.attendance, [])}</strong>
                  <small>{ratio(s.present, s.total)}</small>
                </div>
              );
            })}
          </div>
          <p className="report-hint">
            Доля ожидаемых пар студент–лекция с присутствием от {rules.config.presentThreshold}%.
            Начало недели — понедельник по местному времени каждой площадки.
          </p>
        </section>
      )}
    </section>
  );
});

function ReportRow({
  id,
  view,
  cells,
  open,
}: {
  id: string;
  view: Exclude<View, 'summary'>;
  cells: ReactNode[];
  open: () => void;
}) {
  return (
    <tr
      data-report-row={id}
      onClick={(event) => {
        event.currentTarget.querySelector('button')?.focus({ preventScroll: true });
        open();
      }}
    >
      {headings[view].map((heading, index) => (
        <td key={heading}>
          <span className="report-cell-label" aria-hidden="true">
            {heading}
          </span>
          <div>
            {index === 0 ? (
              <button
                className="report-link"
                onClick={(event) => {
                  event.stopPropagation();
                  open();
                }}
              >
                {cells[index]}
              </button>
            ) : (
              cells[index]
            )}
          </div>
        </td>
      ))}
    </tr>
  );
}

type Props = {
  state: PeriodView;
  report: TeacherReport;
  rules: ReportRules;
  change: (patch: Partial<PeriodView>) => void;
  navigate: (patch: Partial<PeriodView>) => void;
  reset: () => void;
  openJournal: (id: number, item?: AttendanceRow) => void;
};

export default function TeacherPeriod({
  state,
  report,
  rules,
  change,
  navigate,
  reset,
  openJournal,
}: Props) {
  const { view, page, descending, status, query } = state;
  const table = useRef<HTMLTableElement>(null);
  const byId = useMemo(() => new Map(report.lectures.map((l) => [l.lecture_id, l])), [report]);
  const rows = useMemo(() => {
    if (view === 'summary') return [];
    const list =
      view === 'details'
        ? report.items
            .map((item) => ({ kind: 'item' as const, item }))
            .sort(
              ({ item: a }, { item: b }) =>
                Date.parse(byId.get(a.lecture_id)!.date) -
                  Date.parse(byId.get(b.lecture_id)!.date) ||
                collator.compare(studentName(a), studentName(b)) ||
                a.isu.localeCompare(b.isu)
            )
        : reportBuckets(report, view).map((bucket) => ({ kind: 'bucket' as const, bucket }));
    return descending ? list.reverse() : list;
  }, [report, view, byId, descending]);
  const maxPage = Math.max(1, Math.ceil(rows.length / pageSize));
  const visible = Math.min(maxPage, page);
  const start = (visible - 1) * pageSize;
  const byDate = view === 'lectures' || view === 'details';
  function turnPage(page: number) {
    change({ page });
    table.current?.focus({ preventScroll: true });
    table.current?.scrollIntoView({ block: 'start' });
  }
  return (
    <>
      <div className="report-toolbar">
        <div className="report-tabs" role="group" aria-label="Вид отчёта">
          {(Object.keys(views) as View[]).map((id) => (
            <button
              className="report-btn"
              key={id}
              aria-pressed={view === id}
              onClick={() => view !== id && navigate({ view: id, status: '', descending: false })}
            >
              {views[id]}
            </button>
          ))}
        </div>
        <input
          type="search"
          aria-label="Поиск по ФИО или ИСУ"
          placeholder="ФИО или ИСУ"
          value={query}
          onChange={(e) => change({ query: e.target.value })}
        />
        {view !== 'summary' && (
          <button className="report-btn" onClick={() => change({ descending: !descending })}>
            {byDate
              ? descending
                ? 'Сначала новые'
                : 'Сначала старые'
              : descending
                ? 'Я → А'
                : 'А → Я'}
          </button>
        )}
      </div>
      {report.lectures.length > 0 && <Coverage report={report} summary={view === 'summary'} />}
      {state.config.gapSeconds !== GAP_SECONDS && (
        <p className="report-variant">
          Что если · разрыв до {state.config.gapSeconds} с. Журнал использует стандартные 15 минут.
        </p>
      )}
      {view === 'details' && (
        <>
          <div className="report-tabs report-status-filter" role="group" aria-label="Статус">
            <button
              className="report-btn"
              aria-pressed={!status}
              onClick={() => change({ status: '' })}
            >
              Все
            </button>
            {(['absent', 'observed', 'present', 'partial', 'low'] as const).map((s) => (
              <button
                key={s}
                className="report-btn"
                aria-pressed={status === s}
                onClick={() => change({ status: s })}
              >
                {statusLabels[s]}
              </button>
            ))}
          </div>
          <p className="report-hint">
            «Все» включает также занятия вне итогов. Статусы применяются только к итоговым занятиям.
            «Мало данных» означает, что нет измеримого интервала. «Без отметок» не подтверждает
            пропуск.
          </p>
        </>
      )}
      {view === 'summary' && report.lectures.length ? (
        <PeriodSummary report={report} rules={rules} />
      ) : rows.length === 0 || view === 'summary' ? (
        <div className="report-empty">
          {state.group || state.isu || state.assessment || status || query
            ? 'Нет записей для выбранных фильтров.'
            : report.lectures.length
              ? 'В группах пока нет студентов.'
              : 'За выбранный период нет начавшихся лекций.'}{' '}
          <button className="report-btn" onClick={reset}>
            Сбросить фильтры
          </button>
        </div>
      ) : (
        <>
          <div className="report-table-scroll">
            <table
              className="report-table"
              data-view={view}
              ref={table}
              tabIndex={-1}
              aria-label={`${views[view]}, страница ${visible} из ${maxPage}`}
            >
              <thead>
                <tr>
                  {headings[view].map((h) => (
                    <th key={h} scope="col">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.slice(start, start + pageSize).map((entry) => {
                  if (entry.kind === 'item') {
                    const r = entry.item;
                    const key = `${r.lecture_id}:${r.group_code}:${r.isu}`;
                    const l = byId.get(r.lecture_id)!;
                    const value = rules.percent(r);
                    const rowStatus = rules.status(r);
                    return (
                      <ReportRow
                        key={key}
                        id={key}
                        view={view}
                        open={() => openJournal(l.lecture_id, r)}
                        cells={[
                          <>
                            {formatSchedule(l.date, l.time_zone)}
                            <small>
                              №{l.lecture_id} · {l.time_zone || siteZone}
                            </small>
                          </>,
                          <>
                            {studentName(r)}
                            <small>ИСУ {r.isu}</small>
                          </>,
                          r.group_code,
                          formatSeen(r.last_seen_at, l.date, l.time_zone),
                          <>
                            <span
                              title={
                                r.present_us > 0 ? exactSeconds(r.present_us) + ' с' : undefined
                              }
                            >
                              {!r.detection_count && !rowStatus
                                ? 'Нет наблюдений'
                                : formatPresence(r.present_us, r.detection_count)}
                            </span>
                            <small>
                              из <Actual lecture={l} /> ·{' '}
                              {formatPercent(value, [
                                rules.config.partialThreshold,
                                rules.config.presentThreshold,
                              ])}
                            </small>
                            <small>Отметок · {r.detection_count}</small>
                          </>,
                          <span className={'report-status ' + (rowStatus ?? l.assessment)}>
                            {rowStatus ? statusLabels[rowStatus] : assessmentReason(l)}
                          </span>,
                        ]}
                      />
                    );
                  }
                  const b = entry.bucket;
                  const s = summarizeAttendance(b.rows, rules);
                  const key = b.key;
                  const reached = ratio(s.present, s.total);
                  const marked = ratio(s.recognized, s.total);
                  if (view === 'lectures') {
                    const l = byId.get(Number(key))!;
                    return (
                      <ReportRow
                        key={key}
                        id={key}
                        view={view}
                        open={() => openJournal(l.lecture_id)}
                        cells={[
                          <>
                            {formatSchedule(l.date, l.time_zone)}
                            <small>
                              №{key} · {l.time_zone || siteZone}
                            </small>
                          </>,
                          <>
                            <Actual lecture={l} />
                            <small>По расписанию · {l.duration_minutes} мин</small>
                          </>,
                          l.groups.join(', ') || '—',
                          <>
                            {marked}
                            {!!l.outside_count && <small>Вне списка · {l.outside_count}</small>}
                          </>,
                          l.assessment === 'final' ? (
                            reached
                          ) : (
                            <span className="report-status">{assessmentReason(l)}</span>
                          ),
                        ]}
                      />
                    );
                  }
                  if (view === 'groups')
                    return (
                      <ReportRow
                        key={key}
                        id={key}
                        view={view}
                        open={() => navigate({ view: 'students', group: key })}
                        cells={[
                          key,
                          ratio(b.finalCount, b.lectureCount),
                          s.total ? s.students : '—',
                          <>
                            {marked}
                            {!!s.total && <small>{formatPercent(s.recognition, [])}</small>}
                          </>,
                          reached,
                          <TimeShare summary={s} />,
                        ]}
                      />
                    );
                  return (
                    <ReportRow
                      key={key}
                      id={key}
                      view={view}
                      open={() => navigate({ view: 'details', isu: key, query: '', status: '' })}
                      cells={[
                        <>
                          {studentName(b.rows[0])}
                          <small>ИСУ {key}</small>
                        </>,
                        [...new Set(b.rows.map((r) => r.group_code))].join(', '),
                        marked,
                        s.total ? formatPresence(s.presentUs, s.recognized) : '—',
                        reached,
                        <TimeShare summary={s} />,
                      ]}
                    />
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="report-pagination">
            <span>Всего записей · {rows.length}</span>
            {maxPage > 1 && (
              <>
                <button
                  className="report-btn"
                  disabled={visible <= 1}
                  onClick={() => turnPage(visible - 1)}
                >
                  Предыдущая
                </button>
                <span>
                  {visible} / {maxPage}
                </span>
                <button
                  className="report-btn"
                  disabled={visible >= maxPage}
                  onClick={() => turnPage(visible + 1)}
                >
                  Далее
                </button>
              </>
            )}
          </div>
        </>
      )}
    </>
  );
}

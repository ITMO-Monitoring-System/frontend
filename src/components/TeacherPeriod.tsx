import { AttendanceMatrix, OverviewCharts } from './AttendanceOverview';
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
  type attendanceWeeks,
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
export function PeriodSelector({ view, select }: { view: View; select: (view: View) => void }) {
  return (
    <select
      value={view}
      aria-label="Вид отчёта"
      data-focus="view"
      onChange={(e) => select(e.target.value as View)}
    >
      {(Object.keys(views) as View[]).map((id) => (
        <option key={id} value={id}>
          {views[id]}
        </option>
      ))}
    </select>
  );
}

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
    <section className="report-settings">
      <b>
        Настройки расчёта · пороги {config.presentThreshold}/{config.partialThreshold}% ·{' '}
        {config.gapSeconds === GAP_SECONDS ? (
          'разрыв до 15 минут'
        ) : (
          <strong>Что если · разрыв до {config.gapSeconds} с</strong>
        )}
      </b>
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
    </section>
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
  zones,
  preliminary,
}: Pick<Props, 'report' | 'zones' | 'preliminary'>) {
  const { final, excluded, reasons } = reportCoverage(report.lectures);
  return (
    <div className="report-coverage">
      <strong>
        В итогах {final} из {report.lectures.length} занятий
      </strong>
      {report.lectures.some((l) => l.assessment === 'incomplete') && (
        <span className="matrix-quality">Неполные данные</span>
      )}
      {(preliminary || report.lectures.some((l) => l.assessment === 'provisional')) && (
        <span className="matrix-quality">Предварительно</span>
      )}
      {!!excluded && (
        <details className="report-reasons">
          <summary>Вне итогов · {excluded} · Причины</summary>
          {[...reasons].map(([reason, n]) => (
            <span key={reason}>
              {reason} · {n}
            </span>
          ))}
        </details>
      )}
      <details className="report-zone">
        <summary>Об отчёте</summary>
        <span>
          {preliminary && 'Промежуточный отчёт · '}Даты и недели по местному времени площадки ·{' '}
          {zones} · Состав групп на сегодня
        </span>
      </details>
    </div>
  );
});

function PeriodSummary({
  report,
  rules,
  state,
  change,
  navigate,
  openJournal,
  openWeek,
  search,
}: Props & { search: ReactNode }) {
  const total = summarizeAttendance(report.items, rules);

  return (
    <section className="report-summary" aria-label="Сводка за период">
      <div className="report-metrics">
        <div>
          <span>Достигли порога {rules.config.presentThreshold}%</span>
          <strong>{formatPercent(total.attendance, [])}</strong>
          <small>{ratio(total.present, total.total)} посещений</small>
        </div>
        <div>
          <span>Распознано хотя бы раз</span>
          <strong>{formatPercent(total.recognition, [])}</strong>
          <small>{ratio(total.recognized, total.total)} посещений</small>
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
            Измерено {total.measured} · Без измерения {total.unmeasured}
          </small>
        </div>
        <div>
          <span>Без отметок</span>
          <strong>{total.total ? total.absent : '—'}</strong>
          <small>Мало данных · {total.total ? total.lowData : '—'}</small>
        </div>
      </div>
      <OverviewCharts
        report={report}
        rules={rules}
        openWeek={openWeek}
        selectGroup={(group) => navigate({ group: state.group === group ? '' : group })}
        allGroups={() => navigate({ view: 'groups', group: '', descending: false })}
      />
      <details className="report-explainer">
        <summary>
          Как считаются показатели · Студентов с отметкой{' '}
          {ratio(total.recognizedStudents, total.students)}
        </summary>
        <p>
          {total.measured > 0 && (
            <>
              Присутствие {exactSeconds(total.presentUs)} с из {exactSeconds(total.actualUs)}{' '}
              с.{' '}
            </>
          )}
          Одно ожидаемое посещение — один студент на одной лекции, даже если он состоит в двух
          группах. В итогах только завершённые занятия с полными данными. Доля времени — сумма
          измеренного присутствия, делённая на сумму фактических длительностей этих посещений. Пары
          без отметок или без положительного интервала учитываются в количестве ожидаемых.
        </p>
        <p>
          На графике и в сравнении групп показана доля ожидаемых посещений с присутствием от{' '}
          {rules.config.presentThreshold}%. Начало недели — понедельник по местному времени
          площадки. Разрыв линии означает, что итоговых данных нет.
        </p>
        <p>
          В матрице цвет определяется порогами {rules.config.presentThreshold}% и{' '}
          {rules.config.partialThreshold}%. Для занятий вне итогов показаны только известные отметки
          и время. «Без отметок» не подтверждает пропуск.
        </p>
      </details>
      <AttendanceMatrix
        report={report}
        rules={rules}
        search={search}
        searching={!!state.query}
        page={state.page}
        turnPage={(page) => change({ page })}
        openJournal={openJournal}
      />
    </section>
  );
}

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
  zones: string;
  preliminary: boolean;
  report: TeacherReport;
  rules: ReportRules;
  change: (patch: Partial<PeriodView>) => void;
  navigate: (patch: Partial<PeriodView>) => void;
  reset: () => void;
  openJournal: (id: number, item?: AttendanceRow, focus?: string) => void;
  openWeek: (week: ReturnType<typeof attendanceWeeks>[number]) => void;
};

export default function TeacherPeriod(props: Props) {
  const { state, report, rules, change, navigate, reset, openJournal } = props;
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
  const search = (
    <input
      type="search"
      aria-label="Поиск по ФИО или ИСУ"
      placeholder="ФИО или ИСУ"
      value={query}
      onChange={(e) => change({ query: e.target.value })}
    />
  );
  return (
    <>
      <Coverage report={report} zones={props.zones} preliminary={props.preliminary} />
      {(view !== 'summary' || (!report.lectures.length && !query)) && (
        <div className="report-toolbar">
          <h3>{views[view]}</h3>
          {search}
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
      )}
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
      {view === 'summary' && (report.lectures.length || query) ? (
        <PeriodSummary {...props} search={search} />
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

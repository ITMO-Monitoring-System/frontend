import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLectureJournal } from '../hooks/useLectureJournal';
import { getTeacherReport, getTeacherSubjects, listLecturesByTeacher } from '../services/api';
import type { Assessment, Lecture } from '../types';
import { assessmentLabel, GAP_SECONDS } from '../utils/attendance';
import { apiError } from '../utils/apiError';
import type { LectureJournal } from '../utils/journal';
import { dateKey, formatSchedule, formatTime, siteZone } from '../utils/lectureTime';
import {
  analyticsSheets,
  downloadCsv,
  downloadWorkbook,
  type ExportSelection,
} from '../utils/reportExport';
import {
  clearFilters,
  collator,
  defaultConfig,
  filterReport,
  initialPeriod,
  periodBounds,
  reportParams,
  validReport,
  reportRules,
  scopeOptions,
  studentName,
  type Filters,
  type TeacherReport,
} from '../utils/teacherReport';
import LectureJournalTable from './LectureJournalTable';
import TeacherPeriod, { PeriodSettings, type PeriodView } from './TeacherPeriod';
import './lecture-analytics.css';

export type AnalyticsContext = {
  lecture: Lecture;
  lectures?: Lecture[];
  active: boolean;
  streaming?: boolean;
  runId?: string;
  live?: LectureJournal;
  incomplete?: boolean;
  onRefresh: () => void;
};

type Selection = PeriodView & {
  mode: 'journal' | 'period';
  subject: number;
  journalId: number;
  scope?: 'lecture' | 'run';
  from: string;
  to: string;
  periodZone: string;
  lectureId: number;
};

function reportDate(serverNow?: string) {
  return serverNow && Number.isFinite(Date.parse(serverNow)) ? serverNow : new Date().toISOString();
}

function initialSelection(context?: AnalyticsContext): Selection {
  const zone = context?.live?.time_zone ?? context?.lecture.time_zone ?? siteZone;
  const today = dateKey(reportDate(context?.live?.server_now), zone);
  return {
    ...clearFilters,
    mode: context ? 'journal' : 'period',
    subject: context?.lecture.subject_id ?? 0,
    journalId: context?.lecture.id ?? 0,
    periodZone: zone,
    ...initialPeriod(today, context ? dateKey(context.lecture.date, zone) : today, zone),
    lectureId: 0,
    view: 'summary',
    page: 1,
    descending: false,
    config: defaultConfig,
  };
}

// A source includes the request identity, even when returning to the same ID after a different one.
function useRequest<T>(
  enabled: boolean,
  read: (signal: AbortSignal) => Promise<T>,
  fallback: string
) {
  const [revision, setRevision] = useState(0);
  const source = useMemo(() => ({ enabled, read, revision }), [enabled, read, revision]);
  const [response, setResponse] = useState<{ source: typeof source; value?: T; error?: string }>();
  useEffect(() => {
    if (!source.enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    source
      .read(signal)
      .then((value) => {
        if (!signal.aborted) setResponse({ source, value });
      })
      .catch((error) => {
        if (!signal.aborted) setResponse({ source, error: apiError(error, fallback) });
      });
    return () => controller.abort();
  }, [source, fallback]);
  return {
    ...(response?.source === source ? response : {}),
    loading: enabled && response?.source !== source,
    retry: () => setRevision((n) => n + 1),
  };
}

// A whole-lecture snapshot has its own server clock and already includes earlier runs.
// Only its running duration advances locally. Never add the live run's totals to it.
function useReportJournal(
  lectureId: number | undefined,
  runId: string | undefined,
  subject: number
) {
  const { data, error, elapsedUs, refresh } = useLectureJournal(lectureId, runId, 'watch');
  const mismatch = data && data.subject_id !== subject;
  const value = useMemo(() => {
    if (!data || mismatch || error) return;
    return elapsedUs && data.actual_duration_us !== null
      ? { ...data, actual_duration_us: data.actual_duration_us + elapsedUs }
      : data;
  }, [data, mismatch, error, elapsedUs]);
  const active = data?.state === 'running' || data?.state === 'stopping';
  useEffect(() => {
    if (!active) return;
    const resume = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [active, refresh]);
  return {
    value,
    loading: !!lectureId && !data && !error,
    error: mismatch ? 'Предмет журнала не совпадает с выбранным.' : error,
    retry: refresh,
  };
}

function journalReport(j: LectureJournal, incomplete: boolean): TeacherReport {
  return {
    server_now: j.server_now,
    gap_seconds: j.gap_seconds,
    lectures: [
      {
        lecture_id: j.lecture_id,
        actual_duration_us: j.actual_duration_us,
        state: j.state,
        assessment: incomplete ? 'incomplete' : j.assessment,
        issues: incomplete ? [...j.issues, 'unsynced'] : j.issues,
        rejected_count: j.rejected_count,
        interrupted_count: j.interrupted_count,
        outside_count: j.outside_count,
        date: j.scheduled_at,
        duration_minutes: j.duration_minutes,
        time_zone: j.time_zone,
        groups: j.groups,
      },
    ],
    items: j.items,
  };
}

function ExportButtons({ data }: { data: ExportSelection }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const count = data.report.items.length;
  async function save(format: 'csv' | 'xlsx') {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const sheets = analyticsSheets(data);
      const range =
        'journal' in data
          ? `${data.journal.lecture_id}_${data.journal.scope}`
          : `${data.from}_${data.to}`;
      const custom = 'rules' in data && data.rules.config.gapSeconds !== GAP_SECONDS;
      const filename = `attendance_${range}${custom ? '_what_if' : ''}${data.preliminary ? '_preliminary' : ''}.${format}`;
      if (format === 'csv') downloadCsv([...sheets[0].rows, [], ...sheets[1].rows], filename);
      else await downloadWorkbook(sheets, filename);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="report-export" aria-label="Экспорт отчёта">
      <span>Все строки выборки · {count}</span>
      <button className="report-btn" disabled={!count || busy} onClick={() => void save('csv')}>
        CSV
      </button>
      <button className="report-btn" disabled={!count || busy} onClick={() => void save('xlsx')}>
        XLSX
      </button>
      {failed && (
        <span role="alert" className="report-error">
          Не удалось создать файл. Повторите экспорт.
        </span>
      )}
    </section>
  );
}

const plurals = new Intl.PluralRules('ru');
function runCount(count: number) {
  const form = plurals.select(count);
  return count + ' ' + (form === 'one' ? 'запуск' : form === 'few' ? 'запуска' : 'запусков');
}

const stateLabels = {
  running: 'Идёт',
  stopping: 'Завершаем',
  completed: 'Завершена',
  scheduled: 'Ещё не началась',
  interrupted: 'Прервана',
};

type ReportPosition = {
  top: number;
  row?: string;
  settings?: boolean;
  reasons?: boolean;
};

function TeacherAnalytics({ context }: { context?: AnalyticsContext }) {
  const [selection, setSelection] = useState(() => initialSelection(context));
  const [resetRevision, setResetRevision] = useState(0);
  const [history, setHistory] = useState<(ReportPosition & { selection: Selection })[]>([]);
  const pendingScroll = useRef<ReportPosition & { details?: boolean }>();
  const root = useRef<HTMLDivElement>(null);
  const { mode, journalId, subject, from, to, config, periodZone } = selection;
  const inJournal = mode === 'journal';
  const current = context?.lecture.id === journalId && context.lecture.subject_id === subject;
  const active =
    context?.active && !['completed', 'interrupted'].includes(context.live?.state ?? '');
  const runId =
    current && (selection.scope === 'run' || (!selection.scope && active))
      ? context?.runId
      : undefined;
  const live =
    runId &&
    context?.live?.run?.run_id === runId &&
    context.live.lecture_id === journalId &&
    context.live.subject_id === subject
      ? context.live
      : undefined;
  const hasCatalog = !!context?.lectures;
  const loadCatalog = useCallback(
    async (signal: AbortSignal) => {
      const { data } = await getTeacherSubjects(signal);
      const lectures =
        !hasCatalog && data.teacher_isu && !signal.aborted
          ? (await listLecturesByTeacher(data.teacher_isu, undefined, undefined, signal)).data
          : [];
      return { subjects: data.subjects ?? [], lectures: lectures ?? [] };
    },
    [hasCatalog]
  );
  const catalog = useRequest(true, loadCatalog, 'Не удалось загрузить список занятий.');
  const origin = context?.lecture;
  const lectures = useMemo(() => {
    const all = new Map((context?.lectures ?? catalog.value?.lectures ?? []).map((l) => [l.id, l]));
    if (origin) all.set(origin.id, origin);
    return [...all.values()].sort((a, b) => Date.parse(b.date) - Date.parse(a.date) || b.id - a.id);
  }, [context?.lectures, origin, catalog.value]);
  const subjects = useMemo(() => {
    const map = new Map((catalog.value?.subjects ?? []).map((s) => [s.id, s.name]));
    for (const l of lectures) map.set(l.subject_id, l.subject_name);
    return [...map].sort((a, b) => collator.compare(a[1], b[1]));
  }, [catalog.value, lectures]);
  const selected = lectures.find((l) => l.id === journalId);
  const subjectName = subjects.find((s) => s[0] === subject)?.[1] ?? '';
  const subjectLabel = `${subjectName} · №${subject}`;
  const runState = context?.live?.state ?? context?.lecture.status;
  const snapshot = useReportJournal(
    inJournal && journalId && !live ? journalId : undefined,
    runId,
    subject
  );
  const journal = inJournal ? (live ?? snapshot.value) : undefined;
  const zone =
    journal?.time_zone ??
    (current ? context?.live?.time_zone : undefined) ??
    selected?.time_zone ??
    siteZone;
  const bounds = useMemo(() => periodBounds(from, to), [from, to]);
  const readPeriod = useCallback(
    async (signal: AbortSignal) => {
      if (!bounds) throw new Error();
      const { data } = await getTeacherReport(
        subject,
        reportParams(bounds, config.gapSeconds),
        signal
      );
      if (!validReport(data, config.gapSeconds)) throw new Error('incompatible report');
      return {
        ...data,
        lectures: data.lectures.map((l) => ({ ...l, time_zone: l.time_zone || siteZone })),
      };
    },
    [bounds, subject, config.gapSeconds]
  );
  const period = useRequest(
    !inJournal && !!subject && !!bounds,
    readPeriod,
    'Не удалось получить полный отчёт. Повторите запрос или проверьте версию сервиса посещаемости.'
  );
  const request = inJournal ? snapshot : period;
  const refresh = () => {
    if (inJournal && runId) context?.onRefresh();
    request.retry();
  };
  const lastState = useRef(runState);
  useEffect(() => {
    if (lastState.current !== runState) {
      if (!inJournal && (runState === 'completed' || runState === 'interrupted')) period.retry();
      else if (inJournal && current && !live) snapshot.retry();
    }
    lastState.current = runState;
  }, [runState, inJournal, current, live, period, snapshot]);

  const incomplete = !!(runId && context?.incomplete);
  const report = useMemo(
    () => (journal ? journalReport(journal, incomplete) : period.value),
    [journal, incomplete, period.value]
  );
  const rules = useMemo(
    () => reportRules(report?.lectures ?? [], inJournal ? defaultConfig : config),
    [report, inJournal, config]
  );
  const options = useMemo(
    () => report && scopeOptions(report, inJournal ? journalId : selection.lectureId, selection),
    [inJournal, journalId, report, selection]
  );
  const { group, isu } = options ?? selection;
  const lectureId = inJournal ? selection.lectureId : (options?.lectureId ?? selection.lectureId);
  const filters = useMemo<Filters>(
    () => ({
      group,
      isu,
      query: selection.query,
      assessment: inJournal ? '' : selection.assessment,
      status: !inJournal && selection.view === 'details' ? selection.status : '',
    }),
    [group, isu, selection.query, selection.assessment, selection.status, selection.view, inJournal]
  );
  const scoped = useMemo(
    () => report && filterReport(report, inJournal ? journalId : lectureId, filters, rules),
    [report, inJournal, journalId, lectureId, filters, rules]
  );
  const preliminary = !!scoped?.lectures.some(
    (l) => l.state === 'running' || l.state === 'stopping'
  );
  const zones = useMemo(
    () => [...new Set(scoped?.lectures.map((l) => l.time_zone || siteZone))].join(', '),
    [scoped]
  );
  const exportData = scoped && {
    report: scoped,
    subject: subjectLabel,
    filters,
    preliminary,
    ...(journal
      ? { journal, zone, incomplete }
      : { from, to, zone: zones || periodZone, rules, lectureId }),
  };

  const resolved = { ...selection, group, isu, lectureId };
  const change = (patch: Partial<Selection>) => setSelection({ ...resolved, page: 1, ...patch });
  function navigate(patch: Partial<Selection>) {
    const pane = root.current?.closest('.teacher-analytics-body');
    const row =
      document.activeElement?.closest<HTMLElement>('[data-report-row]')?.dataset.reportRow;
    const settings = !!root.current?.querySelector('.report-settings[open]');
    const reasons = !!root.current?.querySelector('.report-coverage details[open]');
    setHistory([
      ...history,
      { selection: resolved, top: pane?.scrollTop ?? 0, row, settings, reasons },
    ]);
    pendingScroll.current = { top: 0, details: !!patch.view && patch.mode !== 'period' };
    change(patch);
  }
  function back() {
    const previous = history.at(-1);
    if (!previous) return;
    pendingScroll.current = previous;
    setHistory(history.slice(0, -1));
    setSelection(previous.selection);
  }
  useLayoutEffect(() => {
    const target = pendingScroll.current;
    if (!target || request.loading) return;
    pendingScroll.current = undefined;
    const pane = root.current?.closest('.teacher-analytics-body');
    const settings = root.current?.querySelector<HTMLDetailsElement>('.report-settings');
    if (settings && target.settings !== undefined) settings.open = target.settings;
    const reasons = root.current?.querySelector<HTMLDetailsElement>('.report-coverage details');
    if (reasons) reasons.open = !!target.reasons;
    if (pane) {
      const toolbar = target.details ? root.current?.querySelector('.report-toolbar') : null;
      const nav = root.current?.querySelector('.report-nav');
      pane.scrollTop =
        toolbar && nav
          ? pane.scrollTop +
            toolbar.getBoundingClientRect().top -
            pane.getBoundingClientRect().top -
            nav.getBoundingClientRect().height -
            6
          : target.top;
    }
    const button = target.row
      ? root.current?.querySelector<HTMLElement>(
          `[data-report-row="${CSS.escape(target.row)}"] button`
        )
      : null;
    const tab = target.details
      ? root.current?.querySelector<HTMLElement>('.report-toolbar [aria-pressed=true]')
      : null;
    (button ?? tab ?? root.current)?.focus({ preventScroll: true });
  }, [selection, request.loading]);

  const openPeriod = () => {
    const date = journal?.scheduled_at ?? selected?.date;
    const day = date && dateKey(date, zone);
    const today = dateKey(reportDate(journal?.server_now ?? context?.live?.server_now), zone);
    const range = day && (day < from || day > to || !bounds) ? initialPeriod(today, day, zone) : {};
    navigate({
      mode: 'period',
      periodZone: zone,
      ...range,
      lectureId: 0,
      status: '',
      assessment: '',
      view: 'summary',
    });
  };
  const reset = () => {
    if (inJournal) change(clearFilters);
    else {
      setResetRevision((n) => n + 1);
      const today = dateKey(reportDate(context?.live?.server_now), periodZone);
      change({
        ...clearFilters,
        lectureId: 0,
        config: defaultConfig,
        ...initialPeriod(today, selected ? dateKey(selected.date, periodZone) : today, periodZone),
      });
    }
  };
  const tooEarly =
    !inJournal &&
    selected &&
    report &&
    !report.lectures.some((l) => l.lecture_id === selected.id) &&
    Date.parse(selected.date) > Date.parse(reportDate(report.server_now));
  const loadError =
    request.error || (!inJournal && !bounds ? 'Выберите период от 1 до 366 дней.' : '');

  return (
    <div className="teacher-report" ref={root} tabIndex={-1}>
      <nav className="report-nav" aria-label="Раздел аналитики">
        {history.length > 0 && (
          <button className="report-btn" onClick={back}>
            Назад
          </button>
        )}
        <div className="report-tabs">
          <button
            className="report-btn"
            aria-pressed={inJournal}
            onClick={() =>
              !inJournal &&
              navigate({
                mode: 'journal',
                journalId: lectureId || journalId,
                scope: undefined,
                status: '',
              })
            }
          >
            Журнал лекции
          </button>
          <button
            className="report-btn"
            aria-pressed={!inJournal}
            onClick={() => inJournal && openPeriod()}
          >
            За период
          </button>
        </div>
        {context && (
          <button
            className="report-btn report-home"
            onClick={() => {
              pendingScroll.current = { top: 0 };
              setHistory([]);
              setSelection(initialSelection(context));
            }}
          >
            К текущей лекции
          </button>
        )}
      </nav>
      <section className={'report-controls ' + mode} aria-label="Фильтры аналитики">
        <label>
          Предмет
          <select
            aria-label="Предмет"
            value={subject}
            onChange={(e) =>
              change({
                subject: Number(e.target.value),
                journalId: 0,
                scope: undefined,
                lectureId: 0,
              })
            }
          >
            <option value={0}>{catalog.loading ? 'Загрузка…' : 'Выберите предмет'}</option>
            {subjects.map(([id, name]) => (
              <option key={id} value={id}>
                {name} · №{id}
              </option>
            ))}
          </select>
        </label>
        {!inJournal && (
          <>
            <label>
              Период с
              <input type="date" value={from} onChange={(e) => change({ from: e.target.value })} />
            </label>
            <label>
              Период по
              <input type="date" value={to} onChange={(e) => change({ to: e.target.value })} />
            </label>
          </>
        )}
        <label>
          Лекция
          <select
            aria-label="Лекция"
            value={inJournal ? journalId : lectureId}
            disabled={!subject || (!inJournal && !report)}
            onChange={(e) =>
              change(
                inJournal
                  ? { journalId: Number(e.target.value), scope: undefined }
                  : { lectureId: Number(e.target.value) }
              )
            }
          >
            <option value={0}>{inJournal ? 'Выберите лекцию' : 'Все лекции'}</option>
            {inJournal
              ? lectures
                  .filter((l) => l.subject_id === subject)
                  .map((l) => (
                    <option key={l.id} value={l.id}>
                      {formatSchedule(l.date, l.id === journalId ? zone : l.time_zone || siteZone)}{' '}
                      · №{l.id}
                    </option>
                  ))
              : report?.lectures.map((l) => (
                  <option key={l.lecture_id} value={l.lecture_id}>
                    {formatSchedule(l.date, l.time_zone)} · №{l.lecture_id}
                  </option>
                ))}
          </select>
        </label>
        <label>
          Группа
          <select
            aria-label="Группа"
            value={group}
            disabled={!options}
            onChange={(e) => change({ group: e.target.value })}
          >
            <option value="">Все группы</option>
            {options?.groups.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        </label>
        <label>
          Студент
          <select
            aria-label="Студент"
            value={isu}
            disabled={!options}
            onChange={(e) => change({ isu: e.target.value })}
          >
            <option value="">Все студенты</option>
            {options?.students.map((s) => (
              <option key={s.isu} value={s.isu}>
                {studentName(s)} · {s.isu}
              </option>
            ))}
          </select>
        </label>
      </section>
      {catalog.error && (
        <p className="report-error" role="alert">
          {catalog.error}{' '}
          <button className="report-btn" onClick={catalog.retry}>
            Повторить загрузку списка
          </button>
        </p>
      )}
      <div className="report-actions">
        {inJournal && current && context?.runId && (
          <div className="report-tabs" role="group" aria-label="Охват">
            <button
              className="report-btn"
              aria-pressed={!!runId}
              onClick={() => change({ scope: 'run' })}
            >
              {active ? 'Текущий запуск' : 'Завершённый запуск'}
            </button>
            <button
              className="report-btn"
              aria-pressed={!runId}
              onClick={() => change({ scope: 'lecture' })}
            >
              Вся лекция
            </button>
          </div>
        )}
        {!inJournal && (
          <label className="report-assessment">
            Оценка данных
            <select
              aria-label="Оценка данных"
              value={selection.assessment}
              onChange={(e) =>
                change({ assessment: e.target.value as Assessment | '', status: '' })
              }
            >
              <option value="">Все занятия</option>
              {(['final', 'provisional', 'incomplete', 'not_started'] as const).map((value) => (
                <option key={value} value={value}>
                  {assessmentLabel(value)}
                </option>
              ))}
            </select>
          </label>
        )}
        {(!inJournal || !journal) && (
          <button className="report-btn" onClick={reset}>
            Сбросить фильтры
          </button>
        )}
        <button
          className="report-btn"
          onClick={refresh}
          disabled={
            !subject || request.loading || (inJournal && !journalId) || (!inJournal && !bounds)
          }
        >
          Обновить
        </button>
        {exportData && <ExportButtons data={exportData} />}
      </div>
      {!inJournal && (
        <PeriodSettings
          key={resetRevision}
          config={config}
          onApply={(next) => change({ config: next })}
        />
      )}
      {tooEarly && (
        <p className="report-hint">
          Плановое время выбранной лекции ещё не наступило. До этого момента её отметки видны только
          в журнале.
        </p>
      )}
      {loadError ? (
        <p className="report-error" role="alert">
          {loadError}{' '}
          {request.error && (
            <button className="report-btn" onClick={refresh}>
              Повторить
            </button>
          )}
        </p>
      ) : !subject || (inJournal && !journalId) ? (
        <p className="report-empty">
          {!subject ? 'Выберите предмет.' : 'Выберите лекцию, чтобы открыть журнал.'}
        </p>
      ) : request.loading ? (
        <p className="report-empty" role="status">
          {inJournal ? 'Загружаем журнал…' : 'Загружаем отчёт…'}
        </p>
      ) : (
        <>
          <p className="report-hint report-context">
            {preliminary && <strong>Промежуточный отчёт · </strong>}
            {journal ? (
              <>
                {(!current || !context?.runId) && 'Вся лекция · '}
                {stateLabels[journal.state]} · {runCount(journal.run_count)} ·{' '}
                {journal.scope === 'run' && active && context?.streaming
                  ? 'Живые отметки'
                  : Number.isFinite(Date.parse(journal.server_now))
                    ? 'Обновлено ' + formatTime(journal.server_now, zone)
                    : 'Время обновления неизвестно'}{' '}
                · {zone}
              </>
            ) : (
              <>Даты и недели по местному времени площадки{zones && ' · ' + zones}</>
            )}
            {' · '}Состав групп на сегодня
          </p>
          {journal && (
            <LectureJournalTable
              key={journal.lecture_id}
              journal={journal}
              wide
              incomplete={incomplete}
              group={group}
              isu={isu}
              query={filters.query}
              onQueryChange={(query) => change({ query })}
              onReset={reset}
            />
          )}
          {!inJournal && scoped && (
            <TeacherPeriod
              state={resolved}
              report={scoped}
              rules={rules}
              change={change}
              navigate={navigate}
              reset={reset}
              openJournal={(id, item) =>
                navigate({
                  mode: 'journal',
                  journalId: id,
                  scope: 'lecture',
                  status: '',
                  ...(item ? { group: item.group_code, isu: item.isu, query: '' } : {}),
                })
              }
            />
          )}
        </>
      )}
    </div>
  );
}

export default memo(TeacherAnalytics);

import { memo, useEffect, useRef, useState } from 'react';
import { getVisitLecturesBySubject, getVisitSubjects } from '../services/api';
import type { StudentVisit, StudentVisitPage, Subject } from '../types';
import { assessmentLabel, exactSeconds, GAP_SECONDS, issuesLabel } from '../utils/attendance';
import { formatSchedule, formatSeen, siteZone } from '../utils/lectureTime';
import {
  initialVisits,
  lastVisitPage,
  sameVisitRange,
  validVisitPage,
  visitFacts,
  visitParams,
  type VisitFilters,
} from '../utils/studentVisits';
import './student-visits.css';

type PageResult = {
  source: VisitFilters;
  page?: StudentVisitPage;
  error?: string;
  receivedAt: number;
};

const VisitRow = memo(function VisitRow({
  item,
  elapsedUs,
}: {
  item: StudentVisit;
  elapsedUs: number;
}) {
  const zone = item.time_zone || siteZone;
  const { present_us: present, detection_count: count } = item;
  const { actual, assessment, percentage, presence, duration } = visitFacts(item, elapsedUs);
  const reason = issuesLabel(item.issues.filter((issue) => issue !== 'incomplete'));
  const measured = present > 0;
  return (
    <details className="visit-row">
      <summary>
        <span className="visit-date">
          <time dateTime={item.date}>{formatSchedule(item.date, zone)}</time>
          <small>Лекция №{item.lecture_id}</small>
        </span>
        <span className="visit-time">
          {assessment === 'not_started' ? (
            '—'
          ) : (
            <>
              <strong>{presence}</strong>
              {!!actual && (measured ? ' из ' : ' · Лекция ') + duration}
              {' · '}
              {percentage === '—' ? 'Доля —' : percentage}
              {!actual && <small>Фактическая длительность неизвестна</small>}
            </>
          )}
        </span>
        <span className={'visit-quality ' + assessment}>
          {assessmentLabel(assessment)}
          {reason && <small>{reason}</small>}
        </span>
      </summary>
      <dl>
        <div>
          <dt>Отметок</dt>
          <dd>{count}</dd>
        </div>
        <div>
          <dt>Последняя отметка</dt>
          <dd>{formatSeen(item.last_seen_at, item.date, zone)}</dd>
        </div>
        <div>
          <dt>Присутствие</dt>
          <dd>{measured ? exactSeconds(present) + ' с' : presence}</dd>
        </div>
        <div>
          <dt>Длительность лекции</dt>
          <dd>{actual ? exactSeconds(actual) + ' с' : '—'}</dd>
        </div>
        <div>
          <dt>Часовой пояс</dt>
          <dd>{zone}</dd>
        </div>
      </dl>
    </details>
  );
});

function VisitRows({ page, receivedAt }: { page: StudentVisitPage; receivedAt: number }) {
  const [tick, setTick] = useState(receivedAt);
  useEffect(() => {
    if (!page.items.some((item) => item.state === 'running')) return;
    const timer = window.setInterval(() => setTick(performance.now()), 1000);
    return () => window.clearInterval(timer);
  }, [page]);
  if (!page.items.length)
    return (
      <p role="status">За этот период нет личных отметок. Измените даты или сбросьте фильтры.</p>
    );
  const elapsedUs = Math.max(0, Math.round((tick - receivedAt) * 1000));
  return (
    <>
      <div className="visit-head" aria-hidden="true">
        <span>Дата и лекция</span>
        <span>Присутствие, длительность и доля</span>
        <span>Статус</span>
      </div>
      {page.items.map((item) => (
        <VisitRow
          key={item.lecture_id}
          item={item}
          elapsedUs={item.state === 'running' ? elapsedUs : 0}
        />
      ))}
    </>
  );
}

function Visits({ isu, subjects }: { isu: string; subjects: Subject[] }) {
  const [filters, setFilters] = useState<VisitFilters>({
    ...initialVisits,
    subject: subjects[0].id,
  });
  const [result, setResult] = useState<PageResult>();
  const generation = useRef(0);
  const invalid = !visitParams(filters);
  const response = result?.source === filters ? result : undefined;
  const page = response?.page;
  const loading = !invalid && !response;
  const total =
    result && sameVisitRange(result.source, filters) ? result.page?.meta.total : undefined;
  const last = lastVisitPage(total ?? 0, filters.pageSize);
  const change = (patch: Partial<VisitFilters>) =>
    setFilters((prev) => ({ ...prev, page: 1, ...patch }));
  const refresh = () => setFilters((prev) => ({ ...prev }));

  useEffect(() => {
    const params = visitParams(filters);
    if (!params) return;
    const controller = new AbortController();
    const sequence = ++generation.current;
    const current = () => !controller.signal.aborted && generation.current === sequence;
    async function read() {
      try {
        const { data } = await getVisitLecturesBySubject(
          filters.subject,
          params ?? undefined,
          controller.signal
        );
        if (!current()) return;
        const receivedAt = performance.now();
        if (!validVisitPage(data, isu, filters)) {
          setResult({
            source: filters,
            error: 'Данные неполные. Для расчёта посещаемости нужно обновить сервис.',
            receivedAt,
          });
          return;
        }
        // The last page can disappear while the user is browsing. This correction
        // only moves backwards, even if a stale server repeatedly returns no rows.
        const max = lastVisitPage(data.meta.total, filters.pageSize);
        if (filters.page > max) {
          setFilters((prev) => (prev === filters ? { ...prev, page: max } : prev));
          return;
        }
        setResult({ source: filters, page: data, receivedAt });
      } catch {
        if (current())
          setResult({
            source: filters,
            error: 'Не удалось загрузить посещаемость. Нажмите «Обновить».',
            receivedAt: performance.now(),
          });
      }
    }
    void read();
    return () => controller.abort();
  }, [filters, isu]);

  useEffect(() => {
    if (!page?.items.some((item) => item.state === 'running' || item.state === 'stopping')) return;
    let scheduled: number | undefined;
    const resume = () => {
      if (document.hidden || scheduled !== undefined) return;
      scheduled = window.setTimeout(refresh, 0);
    };
    document.addEventListener('visibilitychange', resume);
    document.addEventListener('resume', resume);
    window.addEventListener('online', resume);
    return () => {
      window.clearTimeout(scheduled);
      document.removeEventListener('resume', resume);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [page]);

  return (
    <>
      <div className="visits-controls">
        <label>
          Предмет
          <select
            value={filters.subject}
            onChange={(event) => change({ subject: Number(event.target.value) })}
          >
            {subjects.map((subject) => (
              <option key={subject.id} value={subject.id}>
                {subject.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Период с
          <input
            type="date"
            value={filters.from}
            onChange={(event) => change({ from: event.target.value })}
          />
        </label>
        <label>
          По
          <input
            type="date"
            value={filters.to}
            aria-invalid={invalid}
            onChange={(event) => change({ to: event.target.value })}
          />
        </label>
        <label>
          Сортировка
          <select
            value={filters.order}
            onChange={(event) => change({ order: event.target.value === 'asc' ? 'asc' : 'desc' })}
          >
            <option value="desc">Сначала новые</option>
            <option value="asc">Сначала ранние</option>
          </select>
        </label>
        <label>
          На странице
          <select
            value={filters.pageSize}
            onChange={(event) => change({ pageSize: Number(event.target.value) })}
          >
            {[10, 20, 50].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="visits-actions">
        <button type="button" disabled={invalid} onClick={refresh}>
          Обновить
        </button>
        <button type="button" onClick={() => change(initialVisits)}>
          Сбросить
        </button>
        {page && <span>Занятий с отметками — {total}</span>}
      </div>
      {page && (
        <p className="visits-hint">
          Время примерное. Считаем только интервалы до {GAP_SECONDS / 60} минут между отметками
          одного запуска. После последней отметки время не добавляем.
        </p>
      )}
      {invalid ? (
        <p className="visits-error" role="alert">
          Дата начала должна быть не позже даты окончания.
        </p>
      ) : response?.error ? (
        <p className="visits-error" role="alert">
          {response.error}
        </p>
      ) : loading ? (
        <p role="status">Загружаем занятия…</p>
      ) : (
        page && <VisitRows page={page} receivedAt={response.receivedAt} />
      )}
      {last > 1 && !invalid && (
        <nav className="visits-pagination" aria-label="Страницы занятий">
          <button
            type="button"
            onClick={() => change({ page: filters.page - 1 })}
            disabled={filters.page <= 1}
          >
            Назад
          </button>
          <span>
            Страница {filters.page} из {last}
          </span>
          <button
            type="button"
            onClick={() => change({ page: filters.page + 1 })}
            disabled={filters.page >= last}
          >
            Вперёд
          </button>
        </nav>
      )}
    </>
  );
}

export default function StudentVisitsAnalytics({ isu }: { isu: string }) {
  const [attempt, setAttempt] = useState(0);
  const [subjects, setSubjects] = useState<Subject[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    getVisitSubjects(controller.signal)
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        if (data.isu !== isu || !Array.isArray(data.subjects)) {
          setFailed(true);
          return;
        }
        setSubjects(data.subjects);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [isu, attempt]);

  return (
    <section className="visits-card" id="student-visits" aria-labelledby="student-visits-title">
      <h3 id="student-visits-title">Посещаемость лекций</h3>
      {failed ? (
        <div role="alert" className="visits-error">
          Не удалось загрузить список предметов.{' '}
          <button
            type="button"
            onClick={() => {
              setFailed(false);
              setAttempt((n) => n + 1);
            }}
          >
            Повторить
          </button>
        </div>
      ) : !subjects ? (
        <p role="status">Загружаем предметы…</p>
      ) : !subjects.length ? (
        <p role="status">Пока нет предметов для просмотра посещаемости.</p>
      ) : (
        <Visits isu={isu} subjects={subjects} />
      )}
    </section>
  );
}

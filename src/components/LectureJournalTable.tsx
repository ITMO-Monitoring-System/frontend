import { memo, useId, useMemo, useState } from 'react';
import type { LectureJournal } from '../utils/journal';
import {
  buildRoster,
  filterRoster,
  fullName,
  isIncomplete,
  type Indicator,
  type RosterFilter,
} from '../utils/journalRoster';
import { formatSeen } from '../utils/lectureTime';
import {
  GAP_SECONDS,
  assessmentLabel,
  exactSeconds,
  formatActual,
  formatPercent,
  formatPresence,
  issuesLabel,
  percentValue,
} from '../utils/attendance';
import './lecture-journal.css';

type Props = {
  journal: LectureJournal;
  wide?: boolean;
  now?: number;
  healthy?: boolean;
  incomplete?: boolean;
  group?: string;
  isu?: string;
  query?: string;
  onQueryChange?: (value: string) => void;
  onRefresh?: () => void;
};

const filters: [RosterFilter, string][] = [
  ['all', 'Все'],
  ['recent', 'Недавно'],
  ['stale', 'Давно'],
  ['unmarked', 'Без отметок'],
];

const symbols: Record<Indicator, [string, string]> = {
  recent: ['●', 'Недавно в кадре'],
  stale: ['◆', 'Давно не распознавался'],
  unmarked: ['—', 'Пока нет отметок'],
  unknown: ['?', 'Статус неизвестен'],
  recognized: ['✓', 'Распознан'],
  missing: ['×', 'Не распознан'],
  unconfirmed: ['—', 'Данные неполные'],
};

const plurals = new Intl.PluralRules('ru');
function studentCount(count: number) {
  const form = plurals.select(count);
  return count + ' ' + (form === 'one' ? 'студент' : form === 'few' ? 'студента' : 'студентов');
}

// Pass scalar values, so a clock tick or a change to another student cannot
// cause every name, timestamp and duration to render again.
const Student = memo(function Student({
  name,
  isu,
  status,
  lastSeen,
  scheduled,
  zone,
  presentUs,
  percent,
  count,
  wide,
}: {
  name: string;
  isu: string;
  status: Indicator;
  lastSeen: string | null;
  scheduled: string;
  zone: string;
  presentUs: number | null;
  percent: number | null;
  count: number;
  wide: boolean;
}) {
  const [symbol, text] = symbols[status];
  const share = formatPercent(percent);
  const label = status === 'missing' && !wide ? 'Нет отметок' : text;
  const reason =
    count === 1
      ? 'Есть только одна отметка'
      : 'Нет двух разных моментов распознавания в пределах 15 минут одного запуска';
  if (wide) {
    return (
      <li className="journal-entry">
        <details>
          <summary className="journal-line">
            <span className={'journal-mark ' + status} title={label} role="img" aria-label={label}>
              {symbol}
            </span>
            <span className="journal-name">
              {name}
              <small>ИСУ {isu}</small>
            </span>
            <span className="journal-last">
              <span className="journal-field">Последняя отметка </span>
              {formatSeen(lastSeen, scheduled, zone)}
            </span>
            <span className="journal-duration">
              <span className="journal-field">Присутствие </span>
              {presentUs === null ? '—' : formatPresence(presentUs, count)}
            </span>
            <span className="journal-share">
              <span className="journal-field">Доля времени </span>
              {percent != null && (
                <span className="report-bar" aria-hidden="true">
                  <i style={{ width: percent + '%' }} />
                </span>
              )}
              {share}
            </span>
          </summary>
          <div className="journal-extra">
            <strong>{label}</strong> · Отметок — {count}
            {!!count &&
              (presentUs === null
                ? ' · Длительность неизвестна'
                : presentUs
                  ? ' · Присутствие ' + exactSeconds(presentUs) + ' с'
                  : ' · ' + reason)}
            {lastSeen && (
              <span>
                Последняя отметка · {new Date(lastSeen).toLocaleString('ru-RU', { timeZone: zone })}{' '}
                · {zone}
              </span>
            )}
          </div>
        </details>
      </li>
    );
  }
  return (
    <li className="journal-student">
      <span className={'journal-mark ' + status} role="img" aria-label={label}>
        {symbol}
      </span>
      <strong className="journal-name">{name}</strong>
      <span className="journal-isu">ИСУ {isu}</span>
      <span className="journal-status" aria-hidden="true">
        {label}
      </span>
      <span className="journal-last" title="Последний раз в кадре">
        <span className="journal-sr">Последний раз </span>
        {formatSeen(lastSeen, scheduled, zone)}
      </span>
      {count && presentUs !== null ? (
        <details className="journal-duration">
          <summary title={presentUs ? exactSeconds(presentUs) + ' с' : reason}>
            <span className="journal-sr">Присутствие </span>
            {formatPresence(presentUs, count)}
          </summary>
          <small>
            Отметок — {count}. {presentUs ? exactSeconds(presentUs) + ' с' : reason}
          </small>
        </details>
      ) : (
        <span className="journal-duration">
          {presentUs === null ? '—' : formatPresence(0, count)}
        </span>
      )}
      <span className="journal-share">
        <span className="journal-sr">Доля времени </span>
        {share}
      </span>
    </li>
  );
});

function scopeLabel(journal: LectureJournal) {
  if (journal.scope === 'lecture') return 'Вся лекция';
  if (journal.state === 'completed') return 'Итог запуска';
  if (journal.state === 'interrupted') return 'Запуск прерван';
  return 'Текущий запуск';
}

export default memo(function LectureJournalTable({
  journal,
  wide = false,
  now = Date.parse(journal.server_now),
  healthy = false,
  incomplete = false,
  group,
  isu,
  query,
  onQueryChange,
  onRefresh,
}: Props) {
  const id = useId();
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [filter, setFilter] = useState<RosterFilter>('all');
  const [search, setSearch] = useState('');
  const live = !wide && journal.scope === 'run' && journal.state === 'running';
  const active = !live && (filter === 'recent' || filter === 'stale') ? 'all' : filter;
  const partial = incomplete || isIncomplete(journal);
  const assessment = partial ? 'incomplete' : journal.assessment;
  const actual = journal.actual_duration_us;
  const legacy = journal.issues.includes('legacy');
  const reason = issuesLabel(journal.issues);
  const roster = useMemo(
    () => buildRoster(journal.groups, journal.items),
    [journal.groups, journal.items]
  );
  const result = filterRoster(
    roster,
    { live, healthy, now, completed: journal.state === 'completed', incomplete: partial },
    { filter: active, query: query ?? search, group, isu }
  );

  function toggleGroup(code: string) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  }

  function reset() {
    setFilter('all');
    (onQueryChange ?? setSearch)('');
  }

  return (
    <div className={'lecture-journal ' + (wide ? 'journal-wide' : 'journal-panel')}>
      <div className="journal-controls">
        <div className="journal-summary">
          <strong>
            Распознано {roster.recognized} из {roster.total}
          </strong>
          {!wide && <span className="journal-scope">{scopeLabel(journal)}</span>}
          {live && (
            <span className="journal-recency">
              {!healthy
                ? 'Нет свежего видео или связи'
                : roster.recognized
                  ? 'Недавно в кадре ' + result.recent
                  : 'В списке пока нет отметок'}
            </span>
          )}
          {(wide || journal.outside_count > 0) && (
            <span className={journal.outside_count ? 'journal-outside' : undefined}>
              Вне списка — {journal.outside_count}
            </span>
          )}
          {result.filtered && <span role="status">Найдено {result.found}</span>}
          <span
            className="journal-quality"
            title={actual ? exactSeconds(actual) + ' с' : undefined}
          >
            {assessmentLabel(assessment)}
            {assessment !== 'not_started' &&
              (actual ? ' · Фактически ' + formatActual(actual) : ' · Длительность неизвестна')}
            {wide && !legacy && ' · Разрыв до ' + GAP_SECONDS / 60 + ' мин'}
          </span>
        </div>
        <div className="journal-search">
          <input
            type="search"
            autoComplete="off"
            placeholder="ФИО или ИСУ"
            aria-label="Поиск по ФИО или ИСУ"
            value={query ?? search}
            onChange={(event) => (onQueryChange ?? setSearch)(event.currentTarget.value)}
          />
          {!wide && (
            <button type="button" onClick={reset} disabled={!result.filtered}>
              Сбросить фильтры
            </button>
          )}
          {!wide && onRefresh && (
            <button type="button" onClick={onRefresh}>
              Обновить
            </button>
          )}
        </div>
        {!wide && (
          <div className="journal-filters" role="group" aria-label="Фильтры отметок">
            {filters.map(([value, name]) => (
              <button
                key={value}
                type="button"
                aria-pressed={active === value}
                disabled={!live && (value === 'recent' || value === 'stale')}
                onClick={() => setFilter(value)}
              >
                {name}
              </button>
            ))}
          </div>
        )}
      </div>

      <div
        className="journal-list"
        role="region"
        aria-label="Студенты по группам"
        tabIndex={wide ? undefined : 0}
      >
        {partial && (
          <div className="journal-notice" role="status">
            {reason ? 'Причина неполноты — ' + reason + '.' : 'Данные неполные.'}
            {journal.interrupted_count > 0 &&
              ' Прервано запусков — ' + journal.interrupted_count + '.'}
            {journal.rejected_count > 0 &&
              ' Отклонено результатов — ' + journal.rejected_count + '.'}{' '}
            Показаны известные отметки.
          </div>
        )}
        {live && !healthy && (
          <div className="journal-note">
            Свежесть отметок неизвестна. Последние данные сохранены.
          </div>
        )}
        {!roster.groups.length ? (
          <div className="journal-note">К лекции ещё не назначены группы.</div>
        ) : !result.groups.length ? (
          <div className="journal-note">Совпадений нет. Измените поиск или сбросьте фильтры.</div>
        ) : (
          <>
            {!live && !roster.recognized && roster.total > 0 && !partial && (
              <div className="journal-note">
                {journal.state === 'completed'
                  ? 'В списке нет отметок.'
                  : 'В списке пока нет отметок.'}
              </div>
            )}
            <div className="journal-columns" aria-hidden="true">
              <span>Студент</span>
              {!wide && <span>ИСУ</span>}
              <span>{wide ? 'Последняя отметка' : 'Последний раз'}</span>
              <span>Присутствие</span>
              <span>{wide ? 'Доля времени' : 'Доля'}</span>
            </div>
            {result.groups.map(({ code, total, recognized, rows }) => {
              const expanded = !collapsed.has(code);
              const groupId = id + '-' + encodeURIComponent(code);
              return (
                <div key={code} className="journal-group">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-controls={groupId}
                    onClick={() => toggleGroup(code)}
                  >
                    <strong>{code}</strong>
                    <span>{studentCount(total)}</span>
                    <span>
                      Распознано {recognized} из {total}
                    </span>
                  </button>
                  <div id={groupId} hidden={!expanded}>
                    {!total ? (
                      <div className="journal-note">В группе пока нет студентов</div>
                    ) : (
                      expanded && (
                        <ul aria-label={'Студенты ' + code}>
                          {rows.map(({ item, status }) => (
                            <Student
                              key={item.isu}
                              name={fullName(item)}
                              isu={item.isu}
                              status={status}
                              lastSeen={item.last_seen_at}
                              scheduled={journal.scheduled_at}
                              zone={journal.time_zone}
                              presentUs={
                                legacy || assessment === 'not_started' ? null : item.present_us
                              }
                              percent={percentValue(item.present_us, actual, assessment)}
                              count={item.detection_count}
                              wide={wide}
                            />
                          ))}
                        </ul>
                      )
                    )}
                  </div>
                </div>
              );
            })}
            {roster.recognized > 0 && !legacy && (
              <div className="journal-note">
                Нажмите на {wide ? 'строку' : 'длительность'}, чтобы увидеть точное время. Если есть
                лишь одна отметка или между разными отметками одного запуска больше{' '}
                {GAP_SECONDS / 60} минут, данных для оценки мало.
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
});

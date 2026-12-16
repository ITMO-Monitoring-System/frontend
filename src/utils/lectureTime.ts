import type { LectureJournal } from './journal';

export const siteZone = 'Europe/Moscow';
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string, kind: 'time' | 'day' | 'schedule') {
  const key = timeZone + kind;
  let value = formatters.get(key);
  if (!value) {
    const clock = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;
    const day = { year: 'numeric', month: '2-digit', day: '2-digit' } as const;
    const options =
      kind === 'time'
        ? clock
        : kind === 'day'
          ? day
          : { ...day, month: 'short' as const, ...clock };
    value = new Intl.DateTimeFormat(kind === 'day' ? 'sv-SE' : 'ru-RU', { timeZone, ...options });
    formatters.set(key, value);
  }
  return value;
}

export function dateKey(iso: string | Date, zone = siteZone) {
  return formatter(zone, 'day').format(new Date(iso));
}

export function formatTime(iso: string, zone = siteZone) {
  return formatter(zone, 'time').format(new Date(iso));
}

export function formatSchedule(iso: string, zone = siteZone) {
  return formatter(zone, 'schedule').format(new Date(iso));
}

export function formatSeen(iso: string | null, scheduled: string, zone = siteZone) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return '—';
  const date = dateKey(iso, zone);
  const suffix =
    date === dateKey(scheduled, zone) ? '' : ' · ' + date.split('-').reverse().join('.');
  return '≈ ' + formatTime(iso, zone) + suffix;
}

// Find the first instant of the local calendar day. Offsets can differ at the
// two ends of a range, and some zones even skip the local midnight hour.
export function midnightISO(day: string, zone = siteZone, addDays = 0) {
  const middle = Date.parse(day + 'T00:00:00Z') + addDays * 86400000;
  const target = new Date(middle).toISOString().slice(0, 10);
  let lo = middle - 86400000;
  let hi = middle + 86400000;
  while (hi > lo) {
    const mid = Math.floor((lo + hi) / 2);
    if (dateKey(new Date(mid), zone) < target) lo = mid + 1;
    else hi = mid;
  }
  return new Date(lo).toISOString();
}

const pad = (n: number) => String(n).padStart(2, '0');

export function observationTime(iso: string) {
  // Date.parse already includes the first three digits. Add the remainder as
  // an integer so a gap of 900.000001 s never passes the 900 s boundary.
  const fraction = /\.(\d+)/.exec(iso)?.[1] ?? '';
  return Date.parse(iso) * 1000 + Number(fraction.slice(3, 6).padEnd(3, '0'));
}

export function serverTime(serverNow: string, receivedAt: number, now: number) {
  return observationTime(serverNow) / 1000 + Math.max(0, now - receivedAt);
}

export function elapsedTime(journal: LectureJournal, now: number) {
  const { run, state } = journal;
  if (!run) return '—';
  const start = observationTime(run.started_at);
  const stop = run.drain_requested_at ? observationTime(run.drain_requested_at) : NaN;
  const interrupted = run.interrupted_at ? observationTime(run.interrupted_at) : NaN;
  const until =
    stop > start
      ? stop
      : state === 'interrupted' && interrupted > start
        ? interrupted
        : state === 'running' && !run.drain_requested_at
          ? Math.round(now * 1000)
          : NaN;
  const seconds = Math.max(0, Math.floor((until - start) / 1_000_000));
  if (!Number.isFinite(seconds)) return '—';
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(pad)
    .join(':');
}

export function timerLabel(
  journal: LectureJournal | undefined,
  now: number,
  phase: 'watch' | 'stopping' | 'retry' | 'final',
  hasRun: boolean,
  status?: string
) {
  const duration = journal ? elapsedTime(journal, now) : '—';
  if (
    phase === 'retry' ||
    phase === 'stopping' ||
    journal?.state === 'stopping' ||
    (phase === 'final' && journal?.state === 'running')
  ) {
    return 'Завершаем ' + (journal?.run?.drain_requested_at ? duration : '—');
  }
  if (journal?.state === 'interrupted') return 'Прервана ' + duration;
  if (journal?.state === 'completed' || phase === 'final') return 'Завершена ' + duration;
  if (hasRun) return 'Идёт ' + duration;
  if ((journal?.state ?? status) === 'scheduled') return 'Ещё не началась';
  return 'Время —';
}

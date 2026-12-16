import type { Assessment } from '../types';
import { GAP_SECONDS, US_PER_SECOND } from './attendance.ts';
import { siteZone, observationTime } from './lectureTime.ts';
import { addObservations, type ObservationHistory } from './lecturePresence.ts';
import type { AttendanceRow } from './teacherReport';

export type JournalItem = AttendanceRow;
export type LectureJournal = {
  lecture_id: number;
  subject_id: number;
  subject_name: string;
  scheduled_at: string;
  duration_minutes: number;
  time_zone: string;
  actual_duration_us: number | null;
  assessment: Assessment;
  issues: string[];
  server_now: string;
  scope: 'run' | 'lecture';
  state: 'scheduled' | 'running' | 'stopping' | 'completed' | 'interrupted';
  run: {
    run_id: string;
    started_at: string;
    drain_requested_at: string | null;
    interrupted_at: string | null;
  } | null;
  run_count: number;
  interrupted_count: number;
  rejected_count: number;
  outside_count: number;
  gap_seconds: number;
  groups: string[];
  items: JournalItem[];
};

export type AttendanceEntry = {
  lectureId: number;
  runId: string | null;
  isu: string;
  name?: string;
  last_name?: string;
  patronymic?: string;
  group?: string;
  lastSeen: string;
  history: ObservationHistory;
};

export function checkJournal(data: LectureJournal, lectureId: number, runId?: string) {
  const matches =
    data.lecture_id === lectureId &&
    (runId === undefined
      ? data.scope === 'lecture' && data.run === null
      : data.scope === 'run' && data.run?.run_id === runId);
  if (!matches) throw new Error('Сервер вернул журнал другой лекции или запуска');
  const groups = new Set(data.groups);
  if (
    !Array.isArray(data.groups) ||
    !Array.isArray(data.items) ||
    !data.items.every(
      (item) =>
        item.lecture_id === lectureId &&
        groups.has(item.group_code) &&
        typeof item.isu === 'string' &&
        item.isu &&
        Number.isInteger(item.detection_count) &&
        item.detection_count >= 0 &&
        item.present_seconds >= 0 &&
        (item.detection_count
          ? !!item.last_seen_at && Number.isFinite(Date.parse(item.last_seen_at))
          : item.last_seen_at === null)
    )
  ) {
    throw new Error('Некорректный состав журнала');
  }
  if (!Number.isFinite(Date.parse(data.scheduled_at))) throw new Error('Не указано время лекции');
  data.time_zone ||= siteZone;
  new Intl.DateTimeFormat('ru', { timeZone: data.time_zone });
  // An older service can still supply the roster and counts, never a reliable denominator.
  if (
    data.gap_seconds !== GAP_SECONDS ||
    !['final', 'incomplete', 'provisional', 'not_started'].includes(data.assessment) ||
    !Array.isArray(data.issues) ||
    !data.issues.every((issue) => typeof issue === 'string') ||
    !Number.isFinite(Date.parse(data.server_now)) ||
    (data.actual_duration_us !== null &&
      (!Number.isSafeInteger(data.actual_duration_us) || data.actual_duration_us < 0)) ||
    (data.assessment === 'final' && !data.actual_duration_us) ||
    !data.items.every((item) => Number.isSafeInteger(item.present_us) && item.present_us >= 0)
  ) {
    data.assessment = 'incomplete';
    data.issues = ['legacy'];
    data.actual_duration_us = null;
    data.items = data.items.map((item) => ({ ...item, present_us: 0 }));
    return;
  }
  if (data.assessment === 'final') {
    const issues = new Set(data.issues);
    if (data.state !== 'completed' || data.interrupted_count) issues.add('interrupted');
    if (data.rejected_count) issues.add('rejected');
    if (!data.outside_count && !data.items.some((item) => item.detection_count))
      issues.add('no_observations');
    if (data.items.some((item) => item.present_us > data.actual_duration_us!))
      issues.add('outside_bounds');
    if (issues.size) {
      data.assessment = 'incomplete';
      data.issues = [...issues];
    }
  }
}

export { observationTime };

export function liveJournal(
  snapshot: LectureJournal,
  entries: Record<string, AttendanceEntry>,
  reconciled: boolean
): LectureJournal {
  const run = snapshot.run;
  if (
    snapshot.scope !== 'run' ||
    !run ||
    snapshot.state === 'completed' ||
    snapshot.state === 'interrupted' ||
    snapshot.issues.includes('legacy')
  )
    return snapshot;
  const matches = (entry: AttendanceEntry) =>
    entry.lectureId === snapshot.lecture_id && entry.runId === run.run_id;
  const start = observationTime(run.started_at);
  const end = run.drain_requested_at ? observationTime(run.drain_requested_at) : Infinity;
  const outsideBounds = (entry: AttendanceEntry) =>
    entry.history.times[0] < start || entry.history.times.at(-1)! > end;
  const expected = new Set<string>();
  const items = snapshot.items.map((item) => {
    expected.add(item.isu);
    const entry = entries[item.isu];
    if (!entry || !matches(entry) || outsideBounds(entry)) return item;
    const { times, totalUs, legacy } = entry.history;
    // Neither a partial HTTP read nor ID-less replay may clobber authoritative
    // counters. Only extend a snapshot when the known timeline covers it.
    if (
      item.detection_count &&
      (!reconciled ||
        legacy ||
        item.detection_count >= times.length ||
        totalUs < item.present_us ||
        !times.includes(observationTime(item.last_seen_at!)))
    )
      return item;
    return {
      ...item,
      detection_count: times.length,
      last_seen_at: entry.lastSeen,
      present_us: totalUs,
      present_seconds: Math.round(totalUs / US_PER_SECOND),
    };
  });
  const relevant = Object.values(entries).filter(matches);
  const invalid = relevant.some(outsideBounds);
  return {
    ...snapshot,
    items,
    outside_count: Math.max(
      snapshot.outside_count,
      relevant.filter((entry) => !expected.has(entry.isu)).length
    ),
    ...(invalid
      ? {
          assessment: 'incomplete' as const,
          issues: [...new Set([...snapshot.issues, 'outside_bounds'])],
        }
      : {}),
  };
}

export type AttendanceObservation = Omit<AttendanceEntry, 'history'> & {
  observedAt: number;
  requestId?: string;
};

// One store is bound to one run. A new run starts with an empty store.
export function mergeAttendance(
  previous: Record<string, AttendanceEntry>,
  observations: AttendanceObservation[]
) {
  if (!observations.length) return previous;
  const entries = { ...previous };
  const existing = Object.values(previous);
  const scope = existing[0] ?? observations[0];
  const batches = new Map<string, AttendanceObservation[]>();
  const newIds = new Set<string>();
  // During a full HTTP replay, index the existing keys once instead of
  // searching the whole class for each of thousands of delivered events.
  const knownIds = observations.length > 128 ? new Set<string>() : undefined;
  if (knownIds) {
    for (const entry of existing) for (const key of entry.history.ids) knownIds.add(key);
  }
  for (const observation of observations) {
    if (observation.lectureId !== scope.lectureId || observation.runId !== scope.runId) continue;
    const id = observation.requestId;
    if (id) {
      const key = 'id:' + id;
      if (
        newIds.has(id) ||
        (knownIds?.has(key) ?? existing.some((entry) => entry.history.ids.has(key)))
      )
        continue;
      newIds.add(id);
    }
    const batch = batches.get(observation.isu);
    if (batch) batch.push(observation);
    else batches.set(observation.isu, [observation]);
  }
  if (!batches.size) return previous;
  for (const [isu, batch] of batches) {
    const entry = entries[isu];
    const latest = batch.reduce((a, b) => (a.observedAt > b.observedAt ? a : b));
    const history = addObservations(entry?.history, batch);
    if (history === entry?.history || !history.times.length) continue;
    entries[isu] = {
      isu,
      lectureId: scope.lectureId,
      runId: scope.runId,
      name: latest.name || entry?.name,
      last_name: latest.last_name ?? entry?.last_name,
      patronymic: latest.patronymic ?? entry?.patronymic,
      group: latest.group ?? entry?.group,
      lastSeen: history.times.at(-1) === latest.observedAt ? latest.lastSeen : entry.lastSeen,
      history,
    };
  }
  return entries;
}

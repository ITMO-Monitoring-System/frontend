import type { StudentVisit, StudentVisitPage } from '../types';
import {
  GAP_SECONDS,
  formatActual,
  formatPercent,
  formatPresence,
  percentValue,
} from './attendance.ts';
import { formatTime, siteZone } from './lectureTime.ts';

export const initialVisits = {
  from: '',
  to: '',
  order: 'desc' as 'desc' | 'asc',
  page: 1,
  pageSize: 20,
};
export type VisitFilters = typeof initialVisits & { subject: number };

export function visitParams(filters: VisitFilters) {
  const { from, to, page, order, pageSize } = filters;
  if (from && to && from > to) return null;
  return {
    date_from: from || undefined,
    date_to: to || undefined,
    page,
    order,
    page_size: pageSize,
  };
}

export function sameVisitRange(a: VisitFilters, b: VisitFilters) {
  return a.subject === b.subject && a.from === b.from && a.to === b.to && a.pageSize === b.pageSize;
}

export function lastVisitPage(total: number, pageSize: number) {
  return Math.max(1, Math.ceil(total / pageSize));
}

function validVisit(item: StudentVisit) {
  const { actual_duration_us: actual, present_us: measured, detection_count: count } = item;
  return (
    Number.isInteger(item.lecture_id) &&
    Number.isFinite(Date.parse(item.date)) &&
    Number.isSafeInteger(item.present_seconds) &&
    item.present_seconds >= 0 &&
    ['scheduled', 'running', 'stopping', 'completed', 'interrupted'].includes(item.state) &&
    ['final', 'provisional', 'incomplete', 'not_started'].includes(item.assessment) &&
    Array.isArray(item.issues) &&
    item.issues.every((issue) => typeof issue === 'string') &&
    (actual === null || (Number.isSafeInteger(actual) && actual >= 0)) &&
    Number.isSafeInteger(measured) &&
    measured >= 0 &&
    Number.isSafeInteger(count) &&
    count >= 0 &&
    (count > 0
      ? !!item.last_seen_at && Number.isFinite(Date.parse(item.last_seen_at))
      : item.last_seen_at === null) &&
    (count >= 2 || measured === 0)
  );
}

// A legacy page only supplies rounded seconds. It cannot establish which
// interval rule was used, even if its lecture has a duration in the schedule.
export function validVisitPage(data: StudentVisitPage, isu: string, filters: VisitFilters) {
  const { meta, items } = data;
  if (
    data.isu !== isu ||
    data.subject_id !== filters.subject ||
    data.gap_seconds !== GAP_SECONDS ||
    !Number.isFinite(Date.parse(data.server_now)) ||
    !Array.isArray(items) ||
    !Number.isSafeInteger(meta?.total) ||
    meta.total < 0 ||
    meta.page_size !== filters.pageSize ||
    !Number.isSafeInteger(meta.page) ||
    meta.page < 1 ||
    (meta.page !== filters.page &&
      meta.page !== Math.min(filters.page, lastVisitPage(meta.total, meta.page_size)))
  )
    return false;
  try {
    for (const item of items) {
      if (!validVisit(item)) return false;
      formatTime(item.date, item.time_zone || siteZone);
    }
    return true;
  } catch {
    return false;
  }
}

export function visitFacts(item: StudentVisit, elapsedUs: number) {
  const { actual_duration_us: base, present_us: measured, state } = item;
  const actual = base === null ? null : base + (state === 'running' ? elapsedUs : 0);
  const incomplete =
    item.issues.length > 0 ||
    state === 'interrupted' ||
    (item.assessment === 'final' && (state !== 'completed' || !base)) ||
    (base !== null && measured > base);
  const assessment = incomplete ? 'incomplete' : item.assessment;
  return {
    assessment,
    actual,
    percentage: formatPercent(percentValue(measured, actual, assessment)),
    presence: formatPresence(measured, item.detection_count),
    duration: formatActual(actual),
  };
}

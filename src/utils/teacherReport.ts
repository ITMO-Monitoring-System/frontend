import type { Assessment } from '../types';
import { assessmentLabel, GAP_SECONDS, issuesLabel, percentValue } from './attendance.ts';
import { collator, fullName as studentName, matchesSearch } from './journalRoster.ts';
import { dateKey, midnightISO, siteZone } from './lectureTime.ts';

export type ReportLecture = {
  lecture_id: number;
  date: string;
  duration_minutes: number;
  time_zone: string;
  actual_duration_us: number | null;
  state: 'scheduled' | 'running' | 'stopping' | 'completed' | 'interrupted';
  assessment: Assessment;
  issues: string[];
  rejected_count: number;
  interrupted_count: number;
  outside_count?: number;
  groups: string[];
};
export type AttendanceRow = {
  lecture_id: number;
  group_code: string;
  isu: string;
  first_name: string;
  last_name: string;
  patronymic: string | null;
  present_seconds: number;
  present_us: number;
  detection_count: number;
  last_seen_at: string | null;
};
export type TeacherReport = {
  server_now: string;
  gap_seconds: number;
  custom_gap?: boolean;
  lectures: ReportLecture[];
  items: AttendanceRow[];
};
export type AttendanceConfig = {
  presentThreshold: number;
  partialThreshold: number;
  gapSeconds: number;
};
export const defaultConfig: AttendanceConfig = {
  presentThreshold: 80,
  partialThreshold: 30,
  gapSeconds: GAP_SECONDS,
};
export type AttendanceStatus = 'present' | 'partial' | 'low' | 'observed' | 'absent';
export const statusLabels = {
  present: 'Достигли порога',
  partial: 'Частично',
  low: 'Ниже порога',
  observed: 'Мало данных',
  absent: 'Без отметок',
};
export { collator, studentName };

export function attendanceStatus(
  row: AttendanceRow,
  config: AttendanceConfig,
  actualUs?: number | null
): AttendanceStatus {
  if (!row.detection_count) return 'absent';
  if (!row.present_us || !actualUs || actualUs < row.present_us) return 'observed';
  // Test exact integer amounts before formatting the percentage.
  if (100 * row.present_us >= config.presentThreshold * actualUs) return 'present';
  if (100 * row.present_us >= config.partialThreshold * actualUs) return 'partial';
  return 'low';
}

export function reportRules(lectures: ReportLecture[], config: AttendanceConfig) {
  const byId = new Map(lectures.map((l) => [l.lecture_id, l]));
  const lecture = (row: AttendanceRow) => byId.get(row.lecture_id)!;
  const percent = (row: AttendanceRow) => {
    const l = lecture(row);
    return percentValue(row.present_us, l.actual_duration_us, l.assessment);
  };
  const status = (row: AttendanceRow) => {
    const l = lecture(row);
    return l.assessment === 'final' ? attendanceStatus(row, config, l.actual_duration_us) : null;
  };
  return { lecture, percent, status, config };
}
export type ReportRules = ReturnType<typeof reportRules>;

export function summarizeAttendance(rows: AttendanceRow[], rules: ReportRules) {
  // A student can appear in more than one group of the same lecture.
  const pairs = new Set<string>();
  const students = new Set<string>();
  const recognizedStudents = new Set<string>();
  let present = 0;
  let recognized = 0;
  let measured = 0;
  let presentUs = 0;
  let actualUs = 0;
  for (const row of rows) {
    const lecture = rules.lecture(row);
    if (lecture.assessment !== 'final') continue;
    const key = `${row.lecture_id}:${row.isu}`;
    if (pairs.has(key)) continue;
    pairs.add(key);
    students.add(row.isu);
    if (!row.detection_count) continue;
    recognized++;
    recognizedStudents.add(row.isu);
    if (rules.percent(row) === null || !lecture.actual_duration_us) continue;
    if (rules.status(row) === 'present') present++;
    measured++;
    presentUs += row.present_us;
    actualUs += lecture.actual_duration_us;
  }
  const total = pairs.size;
  return {
    total,
    recognized,
    present,
    measured,
    presentUs,
    actualUs,
    students: students.size,
    recognizedStudents: recognizedStudents.size,
    absent: total - recognized,
    lowData: recognized - measured,
    unmeasured: total - measured,
    attendance: total ? (present / total) * 100 : null,
    recognition: total ? (recognized / total) * 100 : null,
    timeShare: percentValue(presentUs, actualUs, 'final'),
  };
}

export function assessmentReason(lecture: ReportLecture) {
  return [assessmentLabel(lecture.assessment), issuesLabel(lecture.issues)]
    .filter(Boolean)
    .join(' · ');
}

export function reportCoverage(lectures: ReportLecture[]) {
  const excluded = lectures.filter((l) => l.assessment !== 'final');
  const reasons = new Map<string, number>();
  for (const l of excluded) {
    const reason = assessmentReason(l);
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  return { excluded: excluded.length, final: lectures.length - excluded.length, reasons };
}

export function periodBounds(from: string, to: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return;
  // Validate calendar days, not elapsed hours. Each campus resolves its two local midnights.
  const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
  if (days > 0 && days <= 366) return { date_from: from, date_to: to };
}

export function reportParams(
  bounds: NonNullable<ReturnType<typeof periodBounds>>,
  gapSeconds: number
) {
  return gapSeconds === GAP_SECONDS ? bounds : { ...bounds, gap_seconds: gapSeconds };
}

export function validReport(data: TeacherReport, gapSeconds: number) {
  if (
    !data ||
    !Array.isArray(data.lectures) ||
    !Array.isArray(data.items) ||
    data.gap_seconds !== gapSeconds ||
    !Number.isFinite(Date.parse(data.server_now))
  )
    return false;
  const byId = new Map(data.lectures.map((l) => [l.lecture_id, l]));
  return (
    data.lectures.every(
      (l) =>
        ['final', 'provisional', 'not_started', 'incomplete'].includes(l.assessment) &&
        Array.isArray(l.issues) &&
        Number.isFinite(Date.parse(l.date)) &&
        (l.actual_duration_us === null ||
          (Number.isSafeInteger(l.actual_duration_us) && l.actual_duration_us >= 0)) &&
        (l.assessment !== 'final' || (!!l.actual_duration_us && l.state === 'completed'))
    ) &&
    data.items.every((r) => {
      const lecture = byId.get(r.lecture_id);
      return (
        lecture &&
        typeof r.isu === 'string' &&
        Number.isSafeInteger(r.present_us) &&
        r.present_us >= 0 &&
        (lecture.assessment !== 'final' || r.present_us <= lecture.actual_duration_us!)
      );
    })
  );
}

export function initialPeriod(today: string, selected: string, zone: string) {
  const last = selected > today ? selected : today;
  const start = dateKey(midnightISO(last, zone, -89), zone);
  const to = selected && selected < start ? selected : last;
  return { from: to === last ? start : dateKey(midnightISO(to, zone, -89), zone), to };
}

export function weekStart(value: string, zone = siteZone) {
  const date = new Date(dateKey(value, zone) + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

export type Filters = {
  group: string;
  isu: string;
  query: string;
  status: AttendanceStatus | '';
  assessment: Assessment | '';
};
export const clearFilters: Filters = { group: '', isu: '', query: '', status: '', assessment: '' };

export function journalFilters(
  { group, isu, query }: Filters,
  source: 'matrix' | 'table',
  item?: AttendanceRow
) {
  // Only a matrix column opens the whole group. A lecture row keeps the current selection.
  if (!item) return source === 'matrix' ? { group, isu: '', query: '' } : { group, isu, query };
  return {
    group: group || (source === 'table' ? item.group_code : ''),
    isu: item.isu,
    query: '',
  };
}

export function scopeOptions(report: TeacherReport, lectureId: number, { group, isu }: Filters) {
  const selected = report.lectures.find((l) => l.lecture_id === lectureId);
  const groups = [
    ...new Set((selected ? [selected] : report.lectures).flatMap((l) => l.groups)),
  ].sort(collator.compare);
  const groupCode = groups.includes(group) ? group : '';
  const byStudent = new Map<string, AttendanceRow>();
  for (const row of report.items) {
    if (selected && row.lecture_id !== selected.lecture_id) continue;
    if (groupCode && row.group_code !== groupCode) continue;
    byStudent.set(row.isu, row);
  }
  const students = [...byStudent.values()].sort(
    (a, b) => collator.compare(studentName(a), studentName(b)) || a.isu.localeCompare(b.isu)
  );
  return {
    lectureId: selected?.lecture_id ?? 0,
    group: groupCode,
    isu: byStudent.has(isu) ? isu : '',
    groups,
    students,
  };
}

export function filterReport(
  report: TeacherReport,
  lectureId: number,
  { group, isu, query, status, assessment }: Filters,
  rules: ReportRules
): TeacherReport {
  const search = query.trim();
  const items = report.items.filter(
    (r) =>
      (!lectureId || r.lecture_id === lectureId) &&
      (!group || r.group_code === group) &&
      (!isu || r.isu === isu) &&
      (!search || matchesSearch(r, search)) &&
      (!assessment || rules.lecture(r).assessment === assessment) &&
      (!status || rules.status(r) === status)
  );
  const matching = new Set(items.map((r) => r.lecture_id));
  const matchingGroups = new Set(items.map((r) => `${r.lecture_id}:${r.group_code}`));
  const restrictRows = isu || search || status;
  const lectures = report.lectures
    .filter(
      (l) =>
        (!lectureId || l.lecture_id === lectureId) &&
        (!assessment || l.assessment === assessment) &&
        (!group || l.groups.includes(group)) &&
        (!restrictRows || matching.has(l.lecture_id))
    )
    .map((l) => ({
      ...l,
      groups: l.groups.filter(
        (g) =>
          (!group || g === group) && (!restrictRows || matchingGroups.has(`${l.lecture_id}:${g}`))
      ),
    }));
  return { ...report, lectures, items };
}

export type ReportBucket = {
  key: string;
  label: string;
  rows: AttendanceRow[];
  lectureCount: number;
  finalCount: number;
};
export function reportBuckets(
  report: TeacherReport,
  kind: 'lectures' | 'groups' | 'students' | 'weeks'
): ReportBucket[] {
  const buckets = new Map<string, ReportBucket>();
  const lectures = new Map(report.lectures.map((l) => [l.lecture_id, l]));
  const weeks = new Map<number, string>();
  const lectureSets = new Map<string, Set<number>>();
  const ensure = (key: string, label: string, lectureID: number) => {
    if (!buckets.has(key)) {
      buckets.set(key, { key, label, rows: [], lectureCount: 0, finalCount: 0 });
      lectureSets.set(key, new Set());
    }
    lectureSets.get(key)!.add(lectureID);
    return buckets.get(key)!;
  };
  // Keep empty groups and lectures visible until a student filter is applied.
  for (const lecture of report.lectures) {
    if (kind === 'lectures') ensure(String(lecture.lecture_id), lecture.date, lecture.lecture_id);
    if (kind === 'weeks') {
      const week = weekStart(lecture.date, lecture.time_zone);
      weeks.set(lecture.lecture_id, week);
      ensure(week, week, lecture.lecture_id);
    }
    if (kind === 'groups')
      for (const group of lecture.groups) ensure(group, group, lecture.lecture_id);
  }
  for (const row of report.items) {
    const lecture = lectures.get(row.lecture_id);
    if (!lecture) continue;
    const key =
      kind === 'lectures'
        ? String(row.lecture_id)
        : kind === 'groups'
          ? row.group_code
          : kind === 'students'
            ? row.isu
            : weeks.get(row.lecture_id)!;
    const label =
      kind === 'students'
        ? `${studentName(row)} · ${row.isu}`
        : kind === 'lectures'
          ? lecture.date
          : key;
    ensure(key, label, row.lecture_id).rows.push(row);
  }
  return [...buckets.values()]
    .map((bucket) => {
      const ids = lectureSets.get(bucket.key)!;
      const finalCount = [...ids].filter((id) => lectures.get(id)?.assessment === 'final').length;
      return { ...bucket, lectureCount: ids.size, finalCount };
    })
    .sort((a, b) => {
      const order =
        kind === 'lectures'
          ? Date.parse(a.label) - Date.parse(b.label)
          : collator.compare(a.label, b.label);
      return order || collator.compare(a.key, b.key);
    });
}

// Keep all columns, even lectures with an empty roster. Only page the finished row index.
export function attendanceMatrix(report: TeacherReport) {
  const columns = [...report.lectures].sort(
    (a, b) => Date.parse(a.date) - Date.parse(b.date) || a.lecture_id - b.lecture_id
  );
  const students = reportBuckets(report, 'students').map(({ key, rows }) => {
    const cells = new Map<number, AttendanceRow>();
    for (const row of rows) {
      if (!cells.has(row.lecture_id)) cells.set(row.lecture_id, row);
    }
    return { isu: key, name: studentName(rows[0]), cells };
  });
  return { columns, students };
}

export function attendanceWeeks(report: TeacherReport, rules: ReportRules) {
  const buckets = reportBuckets(report, 'weeks');
  if (!buckets.length) return [];
  const byWeek = new Map(buckets.map((b) => [b.key, b]));
  const ids = new Map<string, number[]>();
  for (const lecture of report.lectures) {
    const key = weekStart(lecture.date, lecture.time_zone);
    if (!ids.has(key)) ids.set(key, []);
    ids.get(key)!.push(lecture.lecture_id);
  }
  const day = 86400000;
  const weeks = [];
  // Advance calendar dates in UTC after converting each lecture to its site's Monday.
  for (
    let t = Date.parse(buckets[0].key);
    t <= Date.parse(buckets[buckets.length - 1].key);
    t += 7 * day
  ) {
    const start = new Date(t).toISOString().slice(0, 10);
    const end = new Date(t + 6 * day).toISOString().slice(0, 10);
    const summary = summarizeAttendance(byWeek.get(start)?.rows ?? [], rules);
    weeks.push({ start, end, ids: ids.get(start) ?? [], ...summary });
  }
  return weeks;
}

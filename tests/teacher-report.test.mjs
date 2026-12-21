import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  attendanceMatrix,
  attendanceWeeks,
  clearFilters,
  defaultConfig,
  filterReport,
  initialPeriod,
  journalFilters,
  periodBounds,
  reportBuckets,
  reportCoverage,
  reportParams,
  reportRules,
  scopeOptions,
  summarizeAttendance,
  validReport,
  weekStart,
} from '../src/utils/teacherReport.ts';
import { analyticsSheets, encodeCsv } from '../src/utils/reportExport.ts';
import { sessionRows } from '../src/utils/exportXlsx.ts';
import { formatPercent } from '../src/utils/attendance.ts';
import { formatSchedule, midnightISO } from '../src/utils/lectureTime.ts';

const sample = JSON.parse(
  readFileSync(new URL('../demo/journal-examples.json', import.meta.url))
).responses;
const cases = JSON.parse(readFileSync(new URL('../demo/cases.json', import.meta.url)));
const journal = sample.completed_lecture;
const zone = journal.time_zone;
const lecture = { ...journal, date: journal.scheduled_at };
const report = {
  lectures: [lecture],
  items: journal.items,
  server_now: journal.server_now,
  gap_seconds: journal.gap_seconds,
};
const rules = reportRules(report.lectures, defaultConfig);
const first = report.items[0];
const period = {
  subject: 'Физика',
  zone,
  preliminary: false,
  filters: clearFilters,
  report,
  lectureId: 0,
  from: '2026-12-01',
  to: '2026-12-16',
  rules,
};
const cell = (sheet, header, index = 1) => {
  const column = sheet.rows[0].indexOf(header);
  assert.notEqual(column, -1, header);
  return sheet.rows[index][column];
};

test('dates remain calendar dates for the server and each learning site defines its own week', () => {
  for (const { timezone, from, to, start_inclusive, end_exclusive } of cases.dates) {
    assert.deepEqual(periodBounds(from, to), { date_from: from, date_to: to });
    assert.equal(midnightISO(from, timezone), new Date(start_inclusive).toISOString());
    assert.equal(midnightISO(to, timezone, 1), new Date(end_exclusive).toISOString());
  }
  assert.equal(weekStart('2026-12-13T21:00:00Z', zone), '2026-12-14');
  assert.equal(weekStart('2026-12-13T21:00:00Z', 'America/New_York'), '2026-12-07');
  assert.equal(periodBounds('2026-01-01', '2027-01-02'), undefined);
  assert.equal(periodBounds('2026-01-02', '2026-01-01'), undefined);
  assert.ok(periodBounds('2026-01-01', '2027-01-01'));
  for (const date of ['2025-11-02', '2026-12-15', '2027-01-27']) {
    const { from, to } = initialPeriod('2026-12-16', date, zone);
    assert.ok(from <= date && to >= date);
  }
  const both = {
    ...report,
    lectures: [zone, 'Europe/Kaliningrad'].map((time_zone, lecture_id) => ({
      ...lecture,
      date: '2026-12-13T21:59:00Z',
      time_zone,
      lecture_id,
    })),
    items: [],
  };
  assert.deepEqual(
    reportBuckets(both, 'weeks').map((b) => b.label),
    ['2026-12-07', '2026-12-14']
  );
});

test('default calculation has no query override, a labelled what-if report uses the chosen gap', () => {
  const bounds = periodBounds('2026-12-16', '2026-12-16');
  assert.equal(defaultConfig.gapSeconds, 900);
  assert.deepEqual(reportParams(bounds, defaultConfig.gapSeconds), bounds);
  assert.deepEqual(reportParams(bounds, 5), { ...bounds, gap_seconds: 5 });
  assert.equal(validReport(report, 900), true);
  assert.equal(validReport(report, 5), false);
  assert.equal(
    validReport({ ...report, lectures: [{ ...lecture, actual_duration_us: null }] }, 900),
    false
  );
  assert.equal(
    validReport({ ...report, items: [{ ...first, present_us: undefined }] }, 900),
    false
  );
  const sheets = analyticsSheets({
    ...period,
    report: { ...report, gap_seconds: 5 },
    rules: reportRules([lecture], { ...defaultConfig, gapSeconds: 5 }),
  });
  assert.match(encodeCsv(sheets[0].rows), /Что если/);
  assert.equal(sheets[0].rows.find((r) => r[0] === 'Разрыв до (сек)')[1], 5);
});

test('only actual durations matter and status uses exact microsecond amounts', () => {
  assert.equal(rules.status(first), 'present');
  assert.equal(rules.percent(report.items[1]), null);
  assert.equal(rules.percent(report.items[2]), null);
  assert.equal(rules.percent(first), (1130 * 100) / 1316);
  assert.equal(
    reportRules([{ ...lecture, duration_minutes: 1 }], defaultConfig).percent(first),
    rules.percent(first)
  );
  for (const { present_us, actual_duration_us, threshold_pct, met } of cases.threshold_cases) {
    const rule = reportRules([{ ...lecture, actual_duration_us }], defaultConfig);
    const row = { ...first, present_us };
    assert.equal(
      threshold_pct === 80 ? rule.status(row) === 'present' : rule.status(row) === 'partial',
      met
    );
    if (!met) assert.equal(formatPercent(rule.percent(row)), '< ' + threshold_pct + '%');
  }
  assert.equal(rules.percent({ ...first, present_us: lecture.actual_duration_us + 1 }), null);
});

test('time share is the ratio of sums for measurable pairs, never an average of percentages', () => {
  const lectures = cases.aggregation.items.map(({ denominator_us }, lecture_id) => ({
    ...lecture,
    lecture_id,
    actual_duration_us: denominator_us,
  }));
  const rows = cases.aggregation.items.map(({ numerator_us }, lecture_id) => ({
    ...first,
    lecture_id,
    present_us: numerator_us,
  }));
  rows.push(
    { ...rows[0], group_code: 'M3999' },
    { ...report.items[1], lecture_id: 1 },
    { ...report.items[2], lecture_id: 1 }
  );
  const summary = summarizeAttendance(rows, reportRules(lectures, defaultConfig));
  assert.equal(summary.total, 4);
  assert.equal(summary.students, 3);
  assert.equal(summary.recognizedStudents, 2);
  assert.equal(summary.measured, 2);
  assert.equal(summary.unmeasured, 2);
  assert.equal(summary.lowData, 1);
  assert.equal(summary.absent, 1);
  assert.equal(summary.timeShare, cases.aggregation.expected_percent);
  assert.equal(summarizeAttendance([], rules).timeShare, null);
});

test('the period fixture filters, summary, groups, weeks and exports exclude non-final lectures from totals', () => {
  const { sessions, expected_final } = cases.period;
  const lectures = sessions.map(({ assessment, issues }, lecture_id) => ({
    ...lecture,
    lecture_id,
    assessment,
    issues: issues ?? [],
  }));
  const items = sessions.flatMap(
    ({ expected, recognized = 0, threshold_reached = 0 }, lecture_id) =>
      report.items.slice(0, expected).map((r, index) => ({
        ...r,
        lecture_id,
        detection_count: index < recognized ? 2 : 0,
        present_us:
          index < threshold_reached ? lecture.actual_duration_us : index < recognized ? 1 : 0,
      }))
  );
  const mixed = { ...report, lectures, items };
  const calculation = reportRules(lectures, defaultConfig);
  const summary = summarizeAttendance(items, calculation);
  const coverage = reportCoverage(lectures);
  assert.deepEqual(
    {
      pairs: summary.total,
      recognized: summary.recognized,
      threshold_reached: summary.present,
      without_marks: summary.absent,
      excluded_lectures: coverage.excluded,
    },
    expected_final
  );
  assert.equal(coverage.reasons.size, 4);
  assert.equal(
    filterReport(mixed, 0, { ...clearFilters, assessment: 'incomplete' }, calculation).lectures
      .length,
    2
  );
  assert.equal(
    filterReport(mixed, 0, { ...clearFilters, status: 'absent' }, calculation).items.length,
    1
  );
  for (const kind of ['groups', 'weeks', 'students', 'lectures']) {
    const buckets = reportBuckets(mixed, kind);
    assert.equal(
      buckets.reduce((n, b) => n + summarizeAttendance(b.rows, calculation).total, 0),
      5
    );
  }
  const sheets = analyticsSheets({ ...period, report: mixed, rules: calculation });
  assert.equal(cell(sheets[5], 'Распознано пар'), 4);
  assert.equal(cell(sheets[5], 'Достигли порога'), 2);
  assert.equal(cell(sheets[5], 'Без отметок'), 1);
  assert.equal(cell(sheets[5], 'Занятий вне итогов'), 4);
  assert.equal(cell(sheets[1], 'В итогах', 6), 'Нет');
  assert.equal(cell(sheets[1], 'Доля времени (%)', 6), '');
});

test('empty groups, duplicate names, preserved selections and compatible parent filters', () => {
  const groups = reportBuckets(report, 'groups');
  assert.equal(groups.length, 3);
  assert.equal(groups[2].rows.length, 0);
  const scoped = filterReport(report, 0, { ...clearFilters, query: 'громов петр' }, rules);
  assert.equal(reportBuckets(scoped, 'students').length, 2);
  assert.equal(
    filterReport(report, 701, { ...clearFilters, query: '001005' }, rules).items[0].isu,
    '001005'
  );
  const selected = { ...clearFilters, group: 'M3102', isu: '001004' };
  assert.equal(scopeOptions(report, 701, selected).isu, '001004');
  assert.equal(scopeOptions(report, 701, { ...selected, group: 'M3101' }).isu, '');
  assert.equal(scopeOptions(report, 999, selected).lectureId, 0);
  const filtered = filterReport(report, 0, { ...selected, status: 'absent' }, rules);
  assert.equal(filtered.items.length, 0);
  assert.equal(filtered.lectures.length, 0);
});

test('opening a lecture keeps student and search filters in the journal and both exports', () => {
  for (const selection of [
    { query: first.isu },
    { isu: first.isu },
    { group: first.group_code, isu: first.isu, query: first.last_name },
  ]) {
    const current = { ...clearFilters, ...selection };
    const filters = { ...clearFilters, ...journalFilters(current, 'table') };
    assert.deepEqual(filters, current);
    const scoped = filterReport(report, lecture.lecture_id, filters, rules);
    const [params, details] = analyticsSheets({
      subject: 'Физика',
      zone,
      preliminary: false,
      filters,
      report: scoped,
      journal,
      incomplete: false,
    });
    assert.equal(details.rows.length, 2);
    assert.equal(cell(details, 'ИСУ'), first.isu);
    const csv = encodeCsv([...params.rows, [], ...details.rows]);
    assert.ok(csv.includes(first.isu));
    assert.ok(!csv.includes(report.items[1].isu));
  }
});

test('matrix columns open the group, cells open one student, details also select the row group', () => {
  const selected = { ...clearFilters, group: first.group_code, isu: first.isu, query: first.isu };
  const group = { group: first.group_code, isu: '', query: '' };
  assert.deepEqual(journalFilters(selected, 'matrix'), group);
  assert.deepEqual(journalFilters(selected, 'matrix', first), { ...group, isu: first.isu });
  assert.deepEqual(journalFilters(clearFilters, 'matrix', first), {
    group: '',
    isu: first.isu,
    query: '',
  });
  assert.deepEqual(journalFilters(clearFilters, 'table', first), { ...group, isu: first.isu });
});

test('filtered exports contain all pages, precise timestamps and ISU, unknown duration remains blank', () => {
  const items = [
    ...report.items,
    ...Array.from({ length: 105 }, (_, i) => ({ ...report.items[1], isu: '00' + (2000 + i) })),
  ];
  const filters = { ...clearFilters, status: 'observed' };
  const scoped = filterReport({ ...report, items }, 0, filters, rules);
  const sheets = analyticsSheets({ ...period, preliminary: true, filters, report: scoped });
  assert.equal(sheets[1].rows.length, 108);
  assert.equal(cell(sheets[1], 'ИСУ'), '001002');
  assert.equal(cell(sheets[1], 'Последняя отметка (RFC 3339)'), journal.items[1].last_seen_at);
  assert.equal(cell(sheets[1], 'Последний раз'), '≈ 17:15');
  assert.equal(cell(sheets[1], 'Присутствие (сек)'), '');
  assert.equal(cell(sheets[1], 'Статус'), 'Мало данных');
  assert.equal(cell(sheets[1], 'Доля времени (%)'), '');
  assert.equal(cell(sheets[2], 'Пар студент–лекция'), 107);
  assert.equal(cell(sheets[2], 'Распознано пар'), 107);
  assert.equal(cell(sheets[2], 'Достигли порога'), 0);
  assert.equal(sheets[4].rows.length, 108);
  const metadata = encodeCsv(sheets[0].rows);
  assert.match(metadata, /Промежуточный/);
  assert.match(metadata, /Europe\/Moscow/);
  assert.match(metadata, /Фильтр статуса";"Мало данных/);
  assert.match(encodeCsv([['=x', 'a"b;c\nd']]), /"'=x";"a""b;c\nd"/);
});

test('journal and session exports use exact scope; incomplete sessions never expose a percentage', () => {
  const active = sample.active_run;
  const [params, details] = analyticsSheets({
    subject: 'Физика',
    zone,
    preliminary: true,
    filters: clearFilters,
    report: {
      ...report,
      lectures: [{ ...active, date: active.scheduled_at }],
      items: active.items,
    },
    journal: active,
    incomplete: false,
  });
  assert.equal(params.rows.find((row) => row[0] === 'Запуск')[1], active.run.run_id);
  assert.equal(details.rows.length, 6);
  assert.equal(cell(details, 'Присутствие (мкс)'), 1070000000);
  assert.equal(cell(details, 'Доля времени (%)'), (1070 * 100) / 1100);
  assert.equal(cell(details, 'В итогах'), 'Нет');
  const session = {
    journal: sample.completed_run,
    lectureId: 701,
    runId: active.run.run_id,
    zone,
    rejected: 0,
    rows: [
      { id: first.isu, name: 'А.', lastSeen: first.last_seen_at, presentUs: 1070000000, count: 4 },
    ],
  };
  const [row] = sessionRows(session);
  assert.ok(row.includes((1070 * 100) / 1101));
  assert.ok(row.includes('≈ 17:18'));
  assert.ok(!sessionRows({ ...session, rejected: 1 })[0].includes((1070 * 100) / 1101));
  assert.ok(!sessionRows({ ...session, journal: undefined })[0].includes((1070 * 100) / 1101));
});

test('Kaliningrad dates and fractional microseconds survive export in another device zone', () => {
  const date = '2026-12-08T21:59:00Z';
  const time_zone = 'Europe/Kaliningrad';
  const l = { ...lecture, date, time_zone };
  const row = {
    ...first,
    present_us: 400000,
    present_seconds: 0,
    last_seen_at: '2026-12-08T22:05:53.123456Z',
  };
  const [, details] = analyticsSheets({
    ...period,
    report: { ...report, lectures: [l], items: [row] },
  });
  assert.equal(cell(details, 'Дата'), formatSchedule(date, time_zone));
  assert.match(cell(details, 'Дата'), /8 дек.*23:59/);
  assert.equal(cell(details, 'Последний раз'), '≈ 00:05 · 09.12.2026');
  assert.equal(cell(details, 'Последняя отметка (RFC 3339)'), row.last_seen_at);
  assert.equal(cell(details, 'Присутствие (сек)'), 0.4);
  assert.equal(cell(details, 'Присутствие'), '< 1 мин');
});

test('matrix keeps same-day lectures distinct, merges group duplicates and distinguishes missing members from unmarked students', () => {
  const a = { ...lecture, lecture_id: 1 };
  const b = { ...lecture, lecture_id: 2 };
  const row = { ...first, lecture_id: 1, detection_count: 0, present_us: 0 };
  const { columns, students } = attendanceMatrix({
    ...report,
    lectures: [b, a],
    items: [row, { ...row, group_code: 'another' }],
  });
  assert.deepEqual(
    columns.map((l) => l.lecture_id),
    [1, 2]
  );
  assert.equal(students.length, 1);
  assert.equal(students[0].cells.size, 1);
  assert.equal(students[0].cells.get(1).detection_count, 0);
  assert.equal(students[0].cells.has(2), false);
});

test('weekly chart preserves zero attendance and breaks for empty and incomplete weeks', () => {
  const lectures = ['2026-12-01', '2026-12-15', '2026-12-22'].map((day, i) => ({
    ...lecture,
    lecture_id: i,
    date: day + 'T11:00:00Z',
    assessment: i === 1 ? 'incomplete' : 'final',
  }));
  const items = lectures.map(({ lecture_id }) => ({
    ...first,
    lecture_id,
    detection_count: 0,
    present_us: 0,
  }));
  const weeks = attendanceWeeks(
    { ...report, lectures, items },
    reportRules(lectures, defaultConfig)
  );
  assert.deepEqual(
    weeks.map((w) => w.attendance),
    [0, null, null, 0]
  );
  assert.deepEqual(
    weeks.map((w) => w.ids),
    [[0], [], [1], [2]]
  );
  assert.equal(weeks[0].start, '2026-11-30');
  assert.equal(weeks[0].end, '2026-12-06');
});

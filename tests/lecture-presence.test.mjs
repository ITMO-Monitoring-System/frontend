import assert from 'node:assert/strict';
import test from 'node:test';
import cases from '../demo/cases.json' with { type: 'json' };
import lecture25 from '../demo/lecture-25-approx.json' with { type: 'json' };
import { addObservations, intervalUs, presenceLabel } from '../src/utils/lecturePresence.ts';
import { attendanceStatus, defaultConfig } from '../src/utils/teacherReport.ts';
import { observationTime } from '../src/utils/journal.ts';
import {
  exactSeconds,
  formatActual,
  formatPresence,
  formatPercent,
  percentValue,
} from '../src/utils/attendance.ts';
import { midnightISO } from '../src/utils/lectureTime.ts';

test('49 observations keep presence current and measure 124 seconds', () => {
  let history;
  for (let index = 0; index < 49; index++) {
    const timestamp = Math.round((index * 124000) / 48);
    history = addObservations(history, [
      { observedAt: timestamp * 1000, requestId: String(index) },
    ]);
    assert.equal(
      presenceLabel(timestamp, timestamp, true, timestamp + 2000),
      'Недавно распознавался'
    );
  }
  assert.equal(history.totalUs, 124000000);
  assert.equal(history.times.length, 49);
});

test('inserting a late observation reconnects both neighbours and replays do nothing', () => {
  const a = { requestId: 'a', observedAt: 0 },
    b = { requestId: 'b', observedAt: 720000000 };
  const c = { requestId: 'c', observedAt: 1440000000 };
  const incomplete = addObservations(undefined, [c, a]);
  assert.equal(incomplete.totalUs, 0);
  const full = addObservations(incomplete, [b]);
  assert.equal(full.totalUs, 1440000000);
  assert.equal(addObservations(full, [a, b, c]), full);
});

test('75 s recent and 10 s stream health are independent of the 15 minute policy', () => {
  assert.equal(presenceLabel(0, 65000, true, 75000), 'Недавно распознавался');
  assert.equal(presenceLabel(0, 75000, true, 75001), 'Давно не распознавался');
  assert.equal(presenceLabel(0, 0, true, 10001), 'Статус неизвестен');
  assert.equal(presenceLabel(0, 0, false, 0), 'Статус неизвестен');
  assert.equal(intervalUs(0, 720000000), 720000000);
});

test('one observation and absence are distinct, both without a time percentage', () => {
  assert.equal(
    attendanceStatus({ detection_count: 1, present_us: 0 }, defaultConfig, 5000000),
    'observed'
  );
  assert.equal(
    attendanceStatus({ detection_count: 0, present_us: 0 }, defaultConfig, 5000000),
    'absent'
  );
  assert.equal(percentValue(0, 5000000, 'final'), null);
  assert.equal(percentValue(100, 50, 'final'), null);
  assert.equal(percentValue(1, 1, 'incomplete'), null);
  assert.equal(percentValue(1, null, 'provisional'), null);
});

for (const { name, times_us, expected_us } of cases.intervals) {
  test('intervals at exact epoch microseconds: ' + name, () => {
    const epoch = observationTime(cases.replay.clock);
    const points = times_us.map((us, i) => ({ observedAt: epoch + us, requestId: String(i) }));
    const result = addObservations(undefined, points);
    assert.equal(result.totalUs, expected_us);
    assert.equal(result.times.length, points.length);
  });
}

test('RFC3339 offsets preserve microseconds across 900 s boundary, even beyond millisecond precision', () => {
  const start = observationTime('2026-12-16T17:00:00.123456+03:00');
  for (const [suffix, expected] of [
    ['123455', 899999999],
    ['123456', 900000000],
    ['123457', 0],
  ]) {
    assert.equal(
      intervalUs(start, observationTime('2026-12-16T14:15:00.' + suffix + 'Z')),
      expected
    );
  }
  const history = addObservations(
    undefined,
    cases.replay.events.map((e) => ({ requestId: e.request_id, observedAt: e.time_us }))
  );
  assert.equal(history.totalUs, cases.replay.expected_us);
  assert.equal(history.times.length, cases.replay.expected_count);
});

test('duration formatting rounds only the original microseconds', () => {
  assert.deepEqual(
    [400000, 59750000, 89650000, 90000000].map((us) => formatPresence(us, 2)),
    ['< 1 мин', '< 1 мин', '≈ 1 мин', '≈ 2 мин']
  );
  assert.equal(formatActual(null), '—');
  assert.equal(exactSeconds(1100550000), '1100,55');
  assert.equal(exactSeconds(10000000), '10');
  for (const c of cases.threshold_cases) {
    const value = percentValue(c.present_us, c.actual_duration_us, 'final');
    assert.equal(value >= c.threshold_pct, c.met);
    if (!c.met) assert.equal(formatPercent(value), '< ' + c.threshold_pct + '%');
  }
});

test('calendar dates include the last day in the lecture zone with DST', () => {
  for (const c of cases.dates) {
    assert.equal(midnightISO(c.from, c.timezone), new Date(c.start_inclusive).toISOString());
    assert.equal(midnightISO(c.to, c.timezone, 1), new Date(c.end_exclusive).toISOString());
  }
});

test('anonymous lecture 25: 54 approximate observations and actual duration, not scheduled minutes', () => {
  const points = lecture25.offsets_us.map((observedAt, i) => ({
    observedAt,
    requestId: String(i),
  }));
  for (const [gap, expected] of Object.entries(lecture25.estimated_present_us)) {
    const actual = points
      .slice(1)
      .reduce((sum, p, i) => sum + intervalUs(points[i].observedAt, p.observedAt, Number(gap)), 0);
    assert.equal(actual, expected);
  }
  const h = addObservations(undefined, points);
  assert.equal(h.times.length, 54);
  assert.equal(h.totalUs, 1095448712);
  assert.equal(formatActual(h.totalUs), '≈ 18 мин');
  assert.equal(
    formatPercent(percentValue(h.totalUs, lecture25.actual_duration_us, 'final')),
    '≈ 99,5%'
  );
});

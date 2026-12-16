import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createLectures, student, studentVisits } from '../demo/model.mjs';
import { formatSchedule, formatSeen } from '../src/utils/lectureTime.ts';
import {
  initialVisits,
  lastVisitPage,
  sameVisitRange,
  validVisitPage,
  visitFacts,
  visitParams,
} from '../src/utils/studentVisits.ts';

const lecture25 = JSON.parse(
  readFileSync(new URL('../demo/lecture-25-approx.json', import.meta.url), 'utf8')
);
const physics = { ...initialVisits, subject: 41 };
const now = '2026-12-16T14:18:20Z';
const day = '2026-12-16';
const query = new URLSearchParams({ date_from: day, date_to: day, page: '1', page_size: '20' });
const page = studentVisits(createLectures(), physics.subject, now, query);
const personal = page.items.find((item) => item.lecture_id === 25);

test('student sends calendar dates and page settings with no policy override, including reset', () => {
  const params = visitParams({
    ...physics,
    from: day,
    to: day,
    page: 3,
    pageSize: 10,
    order: 'asc',
  });
  assert.deepEqual(params, { date_from: day, date_to: day, page: 3, page_size: 10, order: 'asc' });
  assert.equal(visitParams({ ...physics, from: day, to: '2026-12-15' }), null);
  assert.equal(visitParams({ ...physics, from: day }).date_to, undefined);
  assert.equal(visitParams({ ...physics, to: day }).date_from, undefined);
  assert.deepEqual(visitParams(physics), {
    date_from: undefined,
    date_to: undefined,
    page: 1,
    page_size: 20,
    order: 'desc',
  });
  assert.equal(sameVisitRange(physics, { ...physics, page: 2 }), true);
  assert.equal(sameVisitRange(physics, { ...physics, subject: 42 }), false);
  assert.equal(lastVisitPage(0, 20), 1);
  assert.equal(lastVisitPage(21, 20), 2);
});

test('lecture 25 on reconstructed demo inputs uses exact measured time against the actual duration', () => {
  assert.ok(validVisitPage(page, student, physics));
  assert.equal(personal.present_us, lecture25.estimated_present_us[900]);
  assert.equal(personal.detection_count, 54);
  assert.equal(personal.actual_duration_us, 1_100_550_000);
  assert.deepEqual(visitFacts({ ...personal, duration_minutes: 1 }, 123_000_000), {
    assessment: 'final',
    actual: 1_100_550_000,
    presence: '≈ 18 мин',
    duration: '≈ 18 мин',
    percentage: '≈ 99,5%',
  });
});

test('the previous API, mixed student, wrong page or obsolete gap is not treated as an official response', () => {
  for (const payload of [
    { ...page, isu: String(Number(student)) },
    { ...page, subject_id: 42 },
    { ...page, gap_seconds: 1 },
    { ...page, items: [{ date: personal.date, lecture_id: 25, present_seconds: 6 }] },
    { ...page, items: [{ ...personal, present_us: undefined }] },
    { ...page, items: [{ ...personal, actual_duration_us: undefined }] },
    { ...page, items: [{ ...personal, assessment: undefined }] },
    { ...page, meta: { ...page.meta, page: 2, total: 32 } },
  ])
    assert.equal(validVisitPage(payload, student, physics), false);
  assert.ok(
    validVisitPage({ ...page, items: [{ ...personal, time_zone: undefined }] }, student, physics)
  );
});

test('unmeasured, incomplete and running visits remain distinguishable', () => {
  const row = { ...personal, present_us: 0, present_seconds: 0 };
  assert.equal(
    visitFacts({ ...row, detection_count: 0, last_seen_at: null }, 0).presence,
    'Без отметок'
  );
  assert.equal(visitFacts({ ...row, detection_count: 1 }, 0).presence, 'Мало данных');
  assert.equal(visitFacts({ ...row, detection_count: 1 }, 0).percentage, '—');
  const unknown = visitFacts(
    { ...personal, actual_duration_us: null, assessment: 'incomplete', issues: ['missing_bounds'] },
    0
  );
  assert.equal(unknown.duration, '—');
  assert.equal(unknown.percentage, '—');
  assert.equal(unknown.presence, '≈ 18 мин');
  assert.equal(
    visitFacts({ ...personal, state: 'interrupted', issues: ['interrupted'] }, 0).percentage,
    '—'
  );
  const running = { ...personal, state: 'running', assessment: 'provisional' };
  assert.equal(visitFacts(running, 76_000_000).actual, running.actual_duration_us + 76_000_000);
  assert.equal(
    visitFacts({ ...running, state: 'stopping' }, 76_000_000).actual,
    running.actual_duration_us
  );
});

test('the calendar day is local to the lecture and does not truncate its overnight observations', () => {
  const night = studentVisits(
    createLectures(),
    42,
    now,
    new URLSearchParams({ date_from: '2026-12-08', date_to: '2026-12-08', page_size: '20' })
  );
  const row = night.items.find((item) => item.lecture_id === 802);
  assert.match(formatSchedule(row.date, row.time_zone), /08 дек.*23:59$/);
  assert.equal(formatSeen(row.last_seen_at, row.date, row.time_zone), '≈ 00:05 · 09.12.2026');
});

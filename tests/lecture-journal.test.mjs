import test from 'node:test';
import assert from 'node:assert/strict';
import { formatPresence } from '../src/utils/attendance.ts';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import example from '../demo/journal-examples.json' with { type: 'json' };
import {
  checkJournal,
  liveJournal,
  mergeAttendance,
  observationTime,
} from '../src/utils/journal.ts';
import {
  formatTime,
  formatSeen,
  serverTime,
  elapsedTime,
  timerLabel,
} from '../src/utils/lectureTime.ts';

const {
  active_run: active,
  completed_run: completed,
  completed_lecture: whole,
} = example.responses;
const uuid = active.run.run_id;
const event = (isu, lastSeen) => ({
  lectureId: active.lecture_id,
  runId: uuid,
  isu,
  lastSeen,
  observedAt: observationTime(lastSeen),
  requestId: isu + lastSeen,
});
const saved = example.inputs.observations
  .filter((o) => o.run_id === uuid)
  .flatMap((o) => o.times.map((t) => event(o.isu, t)));

test('the actual HTTP demo matches all three contract bodies, including 1130 s across two runs', () => {
  const script = fileURLToPath(new URL('../demo/check.mjs', import.meta.url));
  const responses = JSON.parse(execFileSync(process.execPath, [script], { timeout: 10000 }));
  assert.deepEqual(responses, example.responses);
  assert.equal(responses.completed_lecture.items[0].present_seconds, 1130);
});

test('request scope, ID, string ISU and item identities are checked before display', () => {
  checkJournal(active, 701, uuid);
  checkJournal(whole, 701);
  assert.throws(() => checkJournal(active, 702, uuid));
  assert.throws(() => checkJournal(active, 701, example.inputs.runs[0].run_id));
  assert.throws(() => checkJournal(active, 701));
  assert.throws(() => checkJournal(whole, 701, ''));
  for (const patch of [{ lecture_id: 702 }, { isu: 1001 }, { group_code: 'unknown' }]) {
    assert.throws(() =>
      checkJournal({ ...active, items: [{ ...active.items[0], ...patch }] }, 701, uuid)
    );
  }
});

test('saved history and WS use one timeline, without duplicate history, including the 121 s gap', () => {
  const first = mergeAttendance({}, saved.slice().reverse());
  const synced = mergeAttendance(first, [...saved, ...saved]);
  assert.deepEqual(liveJournal(active, synced, true), active);
  assert.equal(liveJournal(whole, synced, true), whole);
  assert.equal(synced['001001'].history.totalUs, 1070000000);
  assert.equal(synced['001004'].history.totalUs, 121000000);
  const late = event('001004', '2026-12-16T14:17:14Z');
  const latest = event('001003', '2026-12-16T14:18:19.123456Z');
  const entries = mergeAttendance(mergeAttendance({}, [latest]), [...saved, late, latest, late]);
  const result = liveJournal(active, entries, true);
  assert.equal(result.items[3].present_seconds, 121);
  assert.equal(result.items[3].last_seen_at, '2026-12-16T14:18:15Z');
  assert.equal(result.items[2].last_seen_at, latest.lastSeen);
  assert.equal(result.items[2].detection_count, 1);
  assert.equal(result.outside_count, 1);
  assert.equal(
    liveJournal(active, { '001003': entries['001003'] }, false).items[0].detection_count,
    4
  );
});

test('server clock advances monotonically and freezes at first drain across retries', () => {
  const now = serverTime(active.server_now, 4500, 4500);
  assert.equal(timerLabel(active, now, 'watch', true), 'Идёт 00:18:20');
  assert.equal(elapsedTime(active, serverTime(active.server_now, 4500, 80500)), '00:19:36');
  assert.equal(
    timerLabel({ ...completed, state: 'stopping' }, now + 100000, 'retry', true),
    'Завершаем 00:18:21'
  );
  assert.equal(timerLabel(completed, now + 100000, 'final', true), 'Завершена 00:18:21');
  assert.equal(elapsedTime(whole, now), '—');
  assert.equal(elapsedTime({ ...active, state: 'completed' }, now), '—');
  assert.equal(
    elapsedTime(
      {
        ...active,
        state: 'interrupted',
        run: { ...active.run, interrupted_at: active.server_now },
      },
      now + 12000
    ),
    '00:18:20'
  );
  assert.equal(elapsedTime(active, 0), '00:00:00');
  assert.equal(elapsedTime(active, NaN), '—');
  assert.equal(timerLabel(undefined, now, 'watch', false, 'scheduled'), 'Ещё не началась');
});

test('venue midnight is displayed in 24-hour time without seconds regardless of device locale', () => {
  const iso = '2026-12-16T21:05:59.999Z';
  assert.equal(formatTime(iso), '00:05');
  assert.equal(formatTime(iso, 'Europe/Kaliningrad'), '23:05');
  assert.equal(formatSeen(iso, active.scheduled_at), '≈ 00:05 · 17.12.2026');
  assert.equal(formatSeen(active.items[1].last_seen_at, active.scheduled_at), '≈ 17:15');
  assert.equal(formatSeen(null, active.scheduled_at), '—');
  assert.deepEqual(
    [
      formatPresence(0, 0),
      formatPresence(0, 1),
      formatPresence(0, 2),
      formatPresence(59000000, 2),
      formatPresence(720000000, 10),
      formatPresence(3900000000, 60),
    ],
    ['Без отметок', 'Мало данных', 'Мало данных', '< 1 мин', '≈ 12 мин', '≈ 1 ч 05 мин']
  );
});

test('incomplete replay, old API and mismatched runs never replace exact counters', () => {
  const first = active.items[0];
  const sparse = mergeAttendance({}, [saved[0], saved[1]]);
  assert.deepEqual(liveJournal(active, sparse, true).items[0], first);
  const old = mergeAttendance(
    {},
    [...saved, event('001001', active.server_now)].map((o) => ({ ...o, requestId: undefined }))
  );
  assert.deepEqual(liveJournal(active, old, true).items[0], first);
  const next = { ...event('001001', active.server_now), runId: 'another' };
  assert.equal(mergeAttendance(sparse, [next]), sparse);
  assert.deepEqual(liveJournal(active, mergeAttendance({}, [next]), true).items[0], first);
  assert.equal(liveJournal(completed, sparse, false), completed);
  const legacy = structuredClone(active);
  delete legacy.actual_duration_us;
  delete legacy.time_zone;
  checkJournal(legacy, 701, uuid);
  assert.equal(legacy.time_zone, 'Europe/Moscow');
  assert.equal(legacy.assessment, 'incomplete');
  assert.equal(legacy.actual_duration_us, null);
});

test('out-of-bounds observation never extends a stopping run', () => {
  const stopping = { ...completed, state: 'stopping', assessment: 'provisional' };
  const late = event('001001', '2026-12-16T14:18:21.000001Z');
  const current = liveJournal(stopping, mergeAttendance({}, [...saved, late]), true);
  assert.equal(current.assessment, 'incomplete');
  assert.ok(current.issues.includes('outside_bounds'));
  assert.equal(current.items[0].present_us, 1070000000);
  assert.equal(current.actual_duration_us, 1101000000);
  const atDrain = event('001001', '2026-12-16T14:18:21Z');
  const confirmed = liveJournal(stopping, mergeAttendance({}, [...saved, atDrain]), true);
  assert.equal(confirmed.items[0].present_us, 1091000000);
  assert.equal(confirmed.items[0].detection_count, 5);
});

test('running history: 100 students × 181 distinct events, reversed, duplicated and reconciled', () => {
  const data = [],
    items = [];
  for (let i = 0; i < 100; i++) {
    const isu = String(i + 1000).padStart(6, '0');
    items.push({ ...active.items[2], isu });
    for (let j = 0; j <= 180; j++) {
      data.push(event(isu, new Date(Date.parse(active.run.started_at) + j * 30000).toISOString()));
    }
  }
  const sample = { ...active, items, outside_count: 0, actual_duration_us: 5400000000 };
  const replay = data.slice().reverse().concat(data.slice(0, 181));
  let entries = {};
  for (let i = 0; i < replay.length; i += 128)
    entries = mergeAttendance(entries, replay.slice(i, i + 128));
  const synced = mergeAttendance(entries, data);
  assert.equal(synced, entries);
  const result = liveJournal(sample, synced, true);
  assert.equal(result.items.length, 100);
  assert.ok(result.items.every((x) => x.present_us === 5400000000 && x.detection_count === 181));
});

test('the replay key includes lecture, run and request ID, not user or timestamp', () => {
  const a = event('001003', '2026-12-16T14:18:19Z');
  const b = { ...a, requestId: 'another' };
  const duplicate = { ...a, isu: '001001' };
  const replay = mergeAttendance(mergeAttendance({}, [a]), [a, b, duplicate]);
  const result = liveJournal(active, replay, true);
  assert.equal(result.items[2].detection_count, 2);
  assert.equal(result.items[2].present_us, 0);
  assert.equal(result.items[0].detection_count, 4);
  assert.equal(Object.keys(replay).length, 1);
});

test('inconsistent final totals and zero-observation classes never produce mass absences', () => {
  const empty = { ...whole, outside_count: 0, items: [whole.items[2]] };
  checkJournal(empty, 701);
  assert.deepEqual(empty.issues, ['no_observations']);
  assert.equal(empty.assessment, 'incomplete');
  const inconsistent = { ...whole, actual_duration_us: 5000 };
  checkJournal(inconsistent, 701);
  assert.equal(inconsistent.assessment, 'incomplete');
  assert.ok(inconsistent.issues.includes('outside_bounds'));
});

test('the timer does not gain a second while rounding timestamps or a zero-length interruption', () => {
  const run = {
    ...completed.run,
    started_at: '2026-12-16T14:00:00.000001Z',
    drain_requested_at: '2026-12-16T14:00:01.000000Z',
  };
  assert.equal(elapsedTime({ ...completed, run }, 0), '00:00:00');
  const interrupted = { ...run, drain_requested_at: null, interrupted_at: run.started_at };
  assert.equal(elapsedTime({ ...completed, state: 'interrupted', run: interrupted }, 0), '—');
});

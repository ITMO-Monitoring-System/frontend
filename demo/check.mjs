// Exercise the same HTTP handlers as the browser with the exercise's fixed clock.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import fixture from './journal-examples.json' with { type: 'json' };
import { createApi } from './api.mjs';
import { at, journal, makeLecture, newRun, observation, student, inPeriod } from './model.mjs';
import cases from './cases.json' with { type: 'json' };
import lecture25 from './lecture-25-approx.json' with { type: 'json' };

const start = cases.replay.clock;
const end = at(start, 5_400_000_000);
const lecture = makeLecture(1, start, 120);
const run = newRun(start);
run.meta.drain_requested_at = end;
run.state = 'completed';
lecture.runs.push(run);
const mark = (time) => observation(lecture, run, student, at(start, time));
for (const { name, times_us, expected_us } of cases.intervals) {
  run.observations = times_us.map(mark);
  const row = journal(lecture, end, run).items.find((row) => row.isu === student);
  assert.equal(row.present_us, expected_us, name);
  assert.equal(row.present_seconds, Math.round(expected_us / 1_000_000), name);
  assert.equal(row.detection_count, times_us.length, name);
}
run.observations = cases.replay.events.map(({ request_id, time_us }) => ({
  ...mark(time_us),
  request_id,
}));
const replay = journal(lecture, end, run).items.find((row) => row.isu === student);
assert.equal(replay.detection_count, cases.replay.expected_count);
assert.equal(replay.present_us, cases.replay.expected_us);
for (const day of cases.dates) {
  const filter = new URLSearchParams({ date_from: day.from, date_to: day.to });
  const includes = (date) => inPeriod({ date, zone: day.timezone }, filter);
  assert.ok(includes(day.start_inclusive));
  assert.ok(!includes(at(day.start_inclusive, -1)));
  assert.ok(includes(at(day.end_exclusive, -1)));
  assert.ok(!includes(day.end_exclusive));
}

let clock = 0;
const api = createApi({
  clock: () => clock,
  delay: () => {
    clock += 6000;
  },
});
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  void api.handle(request, response, url.pathname, url.searchParams);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const origin = 'http://127.0.0.1:' + server.address().port;
  const read = async (path, options) => {
    const response = await fetch(origin + path, options);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  };
  const path = '/api/visits/teacher/lectures/701/journal';
  const { run_id } = fixture.inputs.completed_variant;
  const current = path + '?run_id=' + run_id;
  const active_run = await read(current);
  clock += 1000;
  await read('/tracking/api/lectures/701/end', {
    method: 'POST',
    body: JSON.stringify({ run_id }),
  });
  const result = {
    active_run,
    completed_run: await read(current),
    completed_lecture: await read(path),
  };
  assert.deepEqual(result, fixture.responses);
  const observations = await read(
    '/api/visits/teacher/lectures/701/runs/' + run_id + '/observations'
  );
  assert.equal(new Set(observations.observations.map((row) => row.request_id)).size, 8);
  const day = '?date_from=2026-12-16&date_to=2026-12-16';
  const visits = await read('/api/visits/lectures/41' + day + '&gap_seconds=1');
  assert.equal(visits.gap_seconds, 900);
  assert.equal(visits.meta.total, 2);
  assert.equal(visits.items[0].lecture_id, 25);
  assert.equal(visits.items[0].present_us, lecture25.estimated_present_us[900]);
  assert.equal(visits.items[0].actual_duration_us, lecture25.actual_duration_us);
  assert.equal(visits.items[0].detection_count, lecture25.n_observations);
  assert.ok(
    visits.items.every((row) => !('rejected_count' in row || 'isu' in row || 'first_name' in row))
  );
  const report = await read('/api/visits/teacher/41/report' + day);
  assert.equal(report.gap_seconds, 900);
  assert.deepEqual(
    report.items.filter((row) => row.lecture_id === 701),
    result.completed_lecture.items
  );
  const experiment = await read('/api/visits/teacher/41/report' + day + '&gap_seconds=30');
  assert.equal(experiment.custom_gap, true);
  assert.equal(
    experiment.items.find((row) => row.lecture_id === 25 && row.isu === student).present_us,
    lecture25.estimated_present_us[30]
  );
  const night = await read('/api/visits/lectures/42?date_from=2026-12-08&date_to=2026-12-08');
  assert.equal(night.items[0].lecture_id, 802);
  assert.equal(night.items[0].time_zone, 'Europe/Kaliningrad');
  assert.equal(night.items[0].last_seen_at, '2026-12-08T22:05:53Z');
  const empty = await read('/api/visits/lectures/41?date_from=2026-12-15&date_to=2026-12-15');
  assert.equal(empty.meta.total, 0);
  const quality = await read(
    '/api/visits/teacher/41/report?date_from=2026-12-12&date_to=2026-12-15'
  );
  assert.deepEqual(
    quality.lectures.map((l) => l.assessment),
    ['not_started', 'incomplete', 'incomplete', 'incomplete']
  );
  assert.ok(quality.lectures.find((l) => l.lecture_id === 711).issues.includes('no_observations'));
  await read('/demo?scenario=load');
  const bulk = await read('/demo', { method: 'POST', body: JSON.stringify({ action: 'bulk' }) });
  assert.equal(bulk.count, 18100);
  const stress = await read('/api/visits/teacher/lectures/804/journal');
  assert.equal(stress.items.length, 100);
  assert.equal(stress.actual_duration_us, 5_400_000_000);
  assert.ok(
    stress.items.every((item) => item.detection_count === 181 && item.present_us === 5_400_000_000)
  );
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
} finally {
  server.close();
}

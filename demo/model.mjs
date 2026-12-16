import { randomUUID } from 'node:crypto';
import fixture from './journal-examples.json' with { type: 'json' };
import lecture25 from './lecture-25-approx.json' with { type: 'json' };

const example = fixture.responses.active_run;
export const startTime = Date.parse(example.server_now);
const teacher = '990001';
export const student = '001001';
export const subjects = [
  { id: 41, name: 'Физика' },
  { id: 42, name: 'Оптика' },
  { id: 43, name: 'Теоретическая механика' },
];
const lastNames = [
  'Архипов',
  'Быков',
  'Воронов',
  'Денисов',
  'Ершов',
  'Зайцев',
  'Крылов',
  'Львов',
  'Орлов',
  'Павлов',
  'Степанов',
  'Фролов',
  'Чернов',
];
const firstNames = ['Алексей', 'Вадим', 'Никита', 'Семён', 'Матвей', 'Михаил', 'Павел'];
const generated = (group_code, size, base) =>
  Array.from({ length: size }, (_, index) => ({
    group_code,
    isu: String(base + index).padStart(6, '0'),
    last_name: lastNames[index % lastNames.length],
    first_name: firstNames[index % firstNames.length],
    patronymic: ['Игоревич', 'Андреевич', 'Алексеевич'][index % 3],
  }));
const roster = [
  ...example.items.map(({ group_code, isu, last_name, first_name, patronymic }) => ({
    group_code,
    isu,
    last_name,
    first_name,
    patronymic,
  })),
  ...generated('M3201', 240, 2000),
  ...generated('M3301', 100, 3000),
];
const students = new Map(roster.map((person) => [person.isu, person]));
export const groups = [...example.groups, 'M3201', 'M3301'].map((code) => ({
  code,
  department_id: 1,
  student_count: roster.filter((person) => person.group_code === code).length,
}));

// Demo input and all server-side arithmetic use integer microseconds.
export function micros(iso) {
  const match = iso?.match(/^(.*T\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d:\d\d)$/);
  if (!match) return NaN;
  return Date.parse(match[1] + match[3]) * 1000 + Number((match[2] ?? '').padEnd(6, '0'));
}

export function at(iso, offsetUs) {
  const time = micros(iso) + offsetUs;
  const fraction = String(time % 1_000_000)
    .padStart(6, '0')
    .replace(/0+$/, '');
  return (
    new Date(Math.floor(time / 1000)).toISOString().slice(0, 19) +
    (fraction ? '.' + fraction : '') +
    'Z'
  );
}

export function newRun(started_at) {
  return {
    meta: { run_id: randomUUID(), started_at, drain_requested_at: null, interrupted_at: null },
    observations: [],
    state: 'running',
    rejected: 0,
  };
}

export function observation(lecture, run, isu, observed_at) {
  const person = students.get(isu);
  return {
    lecture_id: lecture.id,
    run_id: run?.meta.run_id ?? null,
    request_id: run ? randomUUID() : null,
    observed_at,
    user: {
      isu,
      name: person?.first_name ?? 'Денис',
      last_name: person?.last_name ?? 'Грачёв',
      patronymic: person?.patronymic ?? undefined,
    },
    group: person?.group_code ?? null,
  };
}

export function makeLecture(
  id,
  date,
  duration_minutes,
  group_ids = example.groups,
  subject_id = 41,
  room = '305',
  camera = 'Демо-камера'
) {
  return {
    id,
    subject_id,
    subject_name: subjects.find((subject) => subject.id === subject_id).name,
    date,
    duration_minutes,
    group_ids,
    room,
    camera,
    department_ids: [1],
    department_codes: ['01.03.02'],
    teacher_id: teacher,
    revision: 1,
    zone:
      room === 'Калининград'
        ? 'Europe/Kaliningrad'
        : room === 'Берлин'
          ? 'Europe/Berlin'
          : 'Europe/Moscow',
    runs: [],
    unassigned: [],
  };
}

export function catalogItem(lecture) {
  const { runs, zone, unassigned, ...item } = lecture;
  const last = runs.at(-1);
  return {
    ...item,
    time_zone: zone,
    status:
      !last && !unassigned.length
        ? 'scheduled'
        : ['running', 'stopping'].includes(last?.state)
          ? 'running'
          : 'completed',
    has_attendance: unassigned.length > 0 || runs.some((run) => run.observations.length > 0),
  };
}

export function members(lecture) {
  return roster.filter((person) => lecture.group_ids.includes(person.group_code));
}

function historical(lecture, elapsedMinutes, mode = 'completed') {
  const run = newRun(lecture.date);
  run.state = mode;
  const until = at(run.meta.started_at, elapsedMinutes * 60_000_000);
  if (mode === 'interrupted') run.meta.interrupted_at = until;
  else run.meta.drain_requested_at = until;
  members(lecture).forEach(({ isu }, index) => {
    const length = [0.94, 0.55, -1, 0, 0.13, 0.86][(index + lecture.id) % 6];
    for (let second = 0; second <= elapsedMinutes * 60 * length; second += 90) {
      run.observations.push(
        observation(lecture, run, isu, at(run.meta.started_at, second * 1_000_000))
      );
    }
  });
  lecture.runs.push(run);
  return lecture;
}

function fromTelemetry() {
  const lecture = makeLecture(25, '2026-12-16T14:09:00Z', lecture25.scheduled_minutes, ['M3101']);
  const run = newRun('2026-12-16T13:58:00Z');
  run.state = 'completed';
  run.meta.drain_requested_at = at(run.meta.started_at, lecture25.actual_duration_us);
  run.observations = lecture25.offsets_us.map((offset) =>
    observation(lecture, run, student, at(run.meta.started_at, offset))
  );
  lecture.runs.push(run);
  return lecture;
}

export function createLectures() {
  const active = makeLecture(example.lecture_id, example.scheduled_at, example.duration_minutes);
  for (const metadata of fixture.inputs.runs) {
    const run = newRun(metadata.started_at);
    run.meta = { ...metadata };
    if (metadata.drain_requested_at) run.state = 'completed';
    for (const { run_id, isu, times } of fixture.inputs.observations) {
      if (run_id === metadata.run_id)
        for (const time of times) run.observations.push(observation(active, run, isu, time));
    }
    active.runs.push(run);
  }
  const rejected = historical(makeLecture(703, '2026-12-02T13:55:00Z', 75), 63);
  rejected.runs[0].rejected = 2;
  const unknown = historical(makeLecture(709, '2026-12-14T08:00:00Z', 90), 37);
  unknown.runs[0].meta.drain_requested_at = null;
  const legacy = makeLecture(710, '2026-12-13T08:00:00Z', 90);
  legacy.unassigned.push(observation(legacy, null, student, legacy.date));
  const interrupted = historical(
    makeLecture(704, '2026-11-25T13:55:00Z', 45, ['M3101']),
    27,
    'interrupted'
  );
  interrupted.runs[0].observations.push(
    observation(interrupted, interrupted.runs[0], student, interrupted.date)
  );
  const empty = historical(makeLecture(711, '2026-12-12T08:00:00Z', 60), 45);
  empty.runs[0].observations = [];
  const midnight = historical(
    makeLecture(802, '2026-12-08T21:59:00Z', 60, ['M3101'], 42, 'Калининград'),
    45
  );
  const nightRun = midnight.runs[0];
  nightRun.observations = [
    observation(midnight, nightRun, student, '2026-12-08T22:05:53Z'),
    observation(midnight, nightRun, '001003', '2026-12-08T21:59:33Z'),
  ];
  const older = Array.from({ length: 30 }, (_, index) => {
    const date = at('2026-08-20T08:00:00Z', -index * 7 * 86400_000_000);
    return historical(makeLecture(100 + index, date, 60, ['M3101']), 30 + (index % 7));
  });
  return [
    active,
    fromTelemetry(),
    historical(makeLecture(702, '2026-12-09T13:55:00Z', 60, example.groups, 41, '307'), 53),
    rejected,
    interrupted,
    makeLecture(705, '2026-12-23T13:55:00Z', 90),
    historical(makeLecture(706, '2026-08-27T13:55:00Z', 120, ['M3102']), 65),
    makeLecture(707, '2026-12-24T11:00:00Z', 60, []),
    makeLecture(708, '2026-12-15T08:00:00Z', 90),
    unknown,
    legacy,
    empty,
    historical(makeLecture(801, '2026-12-15T10:30:00Z', 90, ['M3201'], 42, '401'), 84),
    midnight,
    makeLecture(803, '2026-12-18T10:30:00Z', 45, ['M3103'], 42, '401'),
    historical(makeLecture(811, '2025-11-06T09:00:00Z', 60, ['M3101'], 43), 50),
    ...older,
  ];
}

export function stressLecture(now) {
  const started = at(now, -5_400_000_000);
  const lecture = makeLecture(804, started, 90, ['M3301'], 42, '405');
  lecture.runs.push(newRun(started));
  return lecture;
}

export function fillStress(lecture) {
  const run = lecture.runs.at(-1);
  const people = members(lecture);
  for (let n = 0; n <= 180; n++) {
    const time = at(run.meta.started_at, n * 30_000_000);
    for (const { isu } of people) run.observations.push(observation(lecture, run, isu, time));
  }
  return run.observations.toReversed();
}

export const officialGap = 900;

function bounds(run, now, issues) {
  const start = micros(run.meta.started_at);
  const stop = micros(run.meta.drain_requested_at);
  const interruption = micros(run.meta.interrupted_at);
  let end = stop;
  if (run.state === 'running') end = micros(now);
  if (run.state === 'interrupted') {
    issues.add('interrupted');
    if (!(end > start)) end = interruption > start ? interruption : NaN;
  }
  if (!Number.isFinite(end)) issues.add('missing_bounds');
  else if (
    !Number.isFinite(start) ||
    end < start ||
    (end === start && run.state !== 'running') ||
    end > micros(now)
  ) {
    issues.add('invalid_bounds');
    end = NaN;
  }
  return { start, end };
}

// Compute both journal and period rows from the same saved history. Never bridge two runs.
export function journal(lecture, now, run = null, gap = officialGap) {
  const runs = run ? [run] : lecture.runs;
  const items = members(lecture).map((person) => ({
    lecture_id: lecture.id,
    ...person,
    detection_count: 0,
    last_seen_at: null,
    present_seconds: 0,
    present_us: 0,
  }));
  const byIsu = new Map(items.map((item) => [item.isu, item]));
  const outside = new Set();
  const issues = new Set();
  const intervals = [];
  const register = ({ user: { isu }, observed_at }, time) => {
    const row = byIsu.get(isu);
    if (!row) outside.add(isu);
    else {
      row.detection_count++;
      if (!row.last_seen_at || time > micros(row.last_seen_at)) row.last_seen_at = observed_at;
    }
    return row;
  };
  if (!run && lecture.unassigned.length) {
    issues.add('unassigned_history');
    for (const entry of lecture.unassigned) register(entry, micros(entry.observed_at));
  }
  for (const current of runs) {
    const { start, end } = bounds(current, now, issues);
    if (intervals.some((other) => other.start < end && start < other.end)) issues.add('overlap');
    intervals.push({ start, end });
    if (current.rejected) issues.add('rejected');
    const previous = new Map();
    const seen = new Set();
    const ordered = current.observations
      .map((entry) => ({ entry, time: micros(entry.observed_at) }))
      .sort((a, b) => a.time - b.time);
    for (const { entry, time } of ordered) {
      if (entry.request_id && seen.has(entry.request_id)) continue;
      seen.add(entry.request_id);
      const row = register(entry, time);
      if (time < start || time > end) {
        issues.add('outside_bounds');
        continue;
      }
      if (!row) continue;
      const delta = time - previous.get(row.isu);
      if (delta > 0 && delta <= gap * 1_000_000) row.present_us += delta;
      previous.set(row.isu, time);
    }
  }
  for (const item of items) item.present_seconds = Math.round(item.present_us / 1_000_000);
  const active = runs.find((entry) => ['running', 'stopping'].includes(entry.state));
  const interrupted = runs.filter((entry) => entry.state === 'interrupted').length;
  const state =
    active?.state ??
    (!runs.length
      ? lecture.unassigned.length
        ? 'completed'
        : 'scheduled'
      : interrupted === runs.length
        ? 'interrupted'
        : 'completed');
  if (state === 'completed' && !outside.size && !items.some((row) => row.detection_count))
    issues.add('no_observations');
  const duration = intervals.reduce((sum, { start, end }) => sum + (end - start), 0);
  const known =
    runs.length &&
    !issues.has('overlap') &&
    !issues.has('unassigned_history') &&
    Number.isSafeInteger(duration);
  return {
    lecture_id: lecture.id,
    subject_id: lecture.subject_id,
    subject_name: lecture.subject_name,
    scheduled_at: lecture.date,
    duration_minutes: lecture.duration_minutes,
    time_zone: lecture.zone,
    server_now: now,
    scope: run ? 'run' : 'lecture',
    state,
    run: run?.meta ?? null,
    run_count: lecture.runs.length,
    interrupted_count: interrupted,
    rejected_count: runs.reduce((sum, entry) => sum + entry.rejected, 0),
    outside_count: outside.size,
    gap_seconds: gap,
    groups: lecture.group_ids,
    items,
    assessment: issues.size
      ? 'incomplete'
      : active
        ? 'provisional'
        : runs.length
          ? 'final'
          : 'not_started',
    issues: [...issues],
    actual_duration_us: known ? duration : null,
  };
}

const dayFormatters = new Map();
function localDay(lecture) {
  if (!dayFormatters.has(lecture.zone))
    dayFormatters.set(
      lecture.zone,
      new Intl.DateTimeFormat('sv-SE', {
        timeZone: lecture.zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      })
    );
  return dayFormatters.get(lecture.zone).format(new Date(lecture.date));
}

// Calendar filters compare each lecture's local day. RFC3339 filters are half open.
export function inPeriod(lecture, query) {
  const from = query.get('date_from');
  const until = query.get('date_to');
  const date = micros(lecture.date);
  return (
    (!from || (from.length === 10 ? localDay(lecture) >= from : date >= micros(from))) &&
    (!until || (until.length === 10 ? localDay(lecture) <= until : date < micros(until)))
  );
}

function metadata(j) {
  return {
    lecture_id: j.lecture_id,
    date: j.scheduled_at,
    duration_minutes: j.duration_minutes,
    time_zone: j.time_zone,
    actual_duration_us: j.actual_duration_us,
    state: j.state,
    assessment: j.assessment,
    issues: j.issues,
  };
}

export function report(lectures, now, query) {
  const gap = Number(query.get('gap_seconds') ?? officialGap);
  const included = lectures.filter(
    (lecture) =>
      inPeriod(lecture, query) &&
      (Date.parse(lecture.date) <= Date.parse(now) || lecture.runs.length)
  );
  const journals = included.map((lecture) => journal(lecture, now, null, gap));
  return {
    server_now: now,
    gap_seconds: gap,
    custom_gap: gap !== officialGap,
    lectures: journals.map((j) => ({
      ...metadata(j),
      groups: j.groups,
      interrupted_count: j.interrupted_count,
      rejected_count: j.rejected_count,
      outside_count: j.outside_count,
    })),
    items: journals.flatMap((j) => j.items),
  };
}

export function paginate(items, query) {
  const page = Number(query.get('page') ?? 1);
  const page_size = Number(query.get('page_size') ?? 20);
  return {
    items: items.slice((page - 1) * page_size, page * page_size),
    meta: { page, page_size, total: items.length },
  };
}

export function studentVisits(lectures, subject_id, now, query) {
  const direction = query.get('order') === 'asc' ? 1 : -1;
  const items = lectures
    .filter(
      (lecture) =>
        lecture.subject_id === subject_id &&
        inPeriod(lecture, query) &&
        members(lecture).some((person) => person.isu === student)
    )
    .sort((a, b) => direction * (Date.parse(a.date) - Date.parse(b.date) || a.id - b.id))
    .flatMap((lecture) => {
      const j = journal(lecture, now);
      const row = j.items.find((item) => item.isu === student);
      if (!row?.detection_count) return [];
      // A student sees only their own observations and coarse quality information.
      const issues = j.issues.map((reason) =>
        ['interrupted', 'missing_bounds'].includes(reason) ? reason : 'incomplete'
      );
      return [
        {
          ...metadata(j),
          issues: [...new Set(issues)],
          present_us: row.present_us,
          present_seconds: row.present_seconds,
          last_seen_at: row.last_seen_at,
          detection_count: row.detection_count,
        },
      ];
    });
  return {
    isu: student,
    subject_id,
    server_now: now,
    gap_seconds: officialGap,
    ...paginate(items, query),
  };
}

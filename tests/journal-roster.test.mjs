import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildRoster,
  filterRoster,
  isIncomplete,
  matchesSearch,
} from '../src/utils/journalRoster.ts';
import { isStreamHealthy } from '../src/utils/lecturePresence.ts';

const { responses } = JSON.parse(
  readFileSync(new URL('../demo/journal-examples.json', import.meta.url), 'utf8')
);
const { active_run: active, completed_run: finished, completed_lecture: whole } = responses;
const roster = buildRoster(active.groups, active.items);
const clock = Date.parse(active.server_now);
const live = { live: true, healthy: true, now: clock, completed: false, incomplete: false };
const all = { filter: 'all', query: '' };

function statuses(journal, overrides = {}) {
  const view = {
    ...live,
    live: journal.state === 'running',
    completed: journal.state === 'completed',
    incomplete: isIncomplete(journal),
    ...overrides,
  };
  return filterRoster(buildRoster(journal.groups, journal.items), view, all).groups.flatMap(
    (group) => group.rows.map(({ status }) => status)
  );
}

test('the run and lecture use distinct totals and keep empty groups', () => {
  assert.deepEqual([roster.recognized, roster.total], [3, 5]);
  assert.deepEqual(
    roster.groups.map(({ code, recognized, total }) => [code, recognized, total]),
    [
      ['M3101', 2, 3],
      ['M3102', 1, 2],
      ['M3103', 0, 0],
    ]
  );
  assert.equal(whole.outside_count, 1);
  const aggregate = buildRoster(whole.groups, whole.items);
  assert.deepEqual([aggregate.recognized, aggregate.total], [4, 5]);
  assert.deepEqual(buildRoster([], []), { recognized: 0, total: 0, groups: [] });
});

test('enrollment in two groups is counted once overall, with a row in each group', () => {
  const extra = { ...active.items[0], group_code: 'M3102' };
  const shared = buildRoster(active.groups, [...active.items, extra, extra]);
  assert.equal(shared.groups[1].total, 3);
  assert.deepEqual([shared.recognized, shared.total], [3, 5]);
  const result = filterRoster(shared, live, { ...all, query: extra.isu });
  assert.equal(result.groups.length, 2);
  assert.equal(result.recent, 2);
  assert.equal(result.found, 1);
});

test('Russian name order is stable, including identical names with distinct string IDs', () => {
  const reordered = buildRoster([...active.groups].reverse(), [...active.items].reverse());
  assert.deepEqual(reordered, roster);
  const [first, second] = roster.groups[1].members;
  assert.equal(first.isu, '001004');
  assert.equal(second.isu, '001005');
  assert.ok(matchesSearch(first, '  громОВ    ПЕтр '));
  assert.ok(!matchesSearch(first, second.isu));
  const result = filterRoster(roster, live, { ...all, query: 'громов' });
  assert.equal(result.found, 2);
  assert.equal(filterRoster(roster, live, { ...all, query: 'Чужой' }).groups.length, 0);

  const namesakes = buildRoster(
    ['M2', 'M10'],
    [
      { ...first, group_code: 'M10', first_name: 'Ян' },
      { ...second, group_code: 'M10', first_name: 'Антон', patronymic: 'Яковлевич' },
      {
        ...second,
        isu: '000006',
        group_code: 'M10',
        first_name: 'Антон',
        patronymic: 'Алексеевич',
      },
    ]
  );
  assert.deepEqual(
    namesakes.groups.map(({ code }) => code),
    ['M2', 'M10']
  );
  assert.deepEqual(
    namesakes.groups[1].members.map(({ isu }) => isu),
    ['000006', '001005', '001004']
  );
});

test('filters leave group and recent counts intact even when only unmarked rows are shown', () => {
  const result = filterRoster(roster, live, { ...all, filter: 'unmarked' });
  assert.equal(result.found, 2);
  assert.equal(result.recent, 2);
  assert.deepEqual(
    result.groups.map(({ recognized, total, rows }) => [recognized, total, rows[0].item.isu]),
    [
      [2, 3, '001003'],
      [1, 2, '001005'],
    ]
  );
  assert.equal(filterRoster(roster, live, { ...all, filter: 'recent' }).found, 2);
  assert.equal(filterRoster(roster, live, { ...all, filter: 'stale' }).found, 1);
  assert.equal(filterRoster(roster, live, { ...all, group: 'M3101', isu: '001004' }).found, 0);
  assert.equal(filterRoster(roster, live, { ...all, group: 'M3102', isu: '001004' }).found, 1);
  const empty = filterRoster(roster, live, { ...all, group: 'M3103' });
  assert.deepEqual(empty.groups, [{ code: 'M3103', recognized: 0, total: 0, rows: [] }]);
});

test('active panel shows freshness, analytics shows any observation, completion permits final crosses', () => {
  const checked = ['recognized', 'recognized', 'unmarked', 'recognized', 'unmarked'];
  assert.deepEqual(statuses(active), ['recent', 'stale', 'unmarked', 'recent', 'unmarked']);
  assert.deepEqual(statuses(active, { live: false, healthy: false }), checked);
  assert.deepEqual(statuses({ ...active, state: 'stopping' }), checked);
  assert.deepEqual(statuses(finished), [
    'recognized',
    'recognized',
    'missing',
    'recognized',
    'missing',
  ]);
  assert.deepEqual(statuses(whole), [
    'recognized',
    'recognized',
    'missing',
    'recognized',
    'recognized',
  ]);
});

test('interruption, rejection and incomplete reconciliation cannot produce final crosses', () => {
  const pending = ['recognized', 'recognized', 'unconfirmed', 'recognized', 'unconfirmed'];
  assert.deepEqual(statuses({ ...finished, state: 'interrupted' }), pending);
  assert.deepEqual(statuses({ ...finished, interrupted_count: 1 }), pending);
  assert.deepEqual(statuses({ ...finished, rejected_count: 1 }), pending);
  assert.deepEqual(statuses(finished, { incomplete: true }), pending);
});

test('exact boundaries for observation and frame ages, event loss, recovery and +76 seconds', () => {
  const last = Date.parse(active.items[0].last_seen_at);
  assert.equal(statuses(active, { now: last + 75_000 })[0], 'recent');
  assert.equal(statuses(active, { now: last + 75_001 })[0], 'stale');
  assert.equal(filterRoster(roster, { ...live, now: clock + 76_000 }, all).recent, 0);
  assert.equal(isStreamHealthy(clock - 10_000, true, clock), true);
  for (const [frame, connected] of [
    [clock - 10_001, true],
    [null, true],
    [clock, false],
  ]) {
    const healthy = isStreamHealthy(frame, connected, clock);
    assert.deepEqual(statuses(active, { healthy }), Array(5).fill('unknown'));
  }
  assert.equal(statuses(active, { healthy: isStreamHealthy(clock, true, clock) })[0], 'recent');
});

test('quality issues suppress final crosses independently of interruption and rejection counters', () => {
  const pending = ['recognized', 'recognized', 'unconfirmed', 'recognized', 'unconfirmed'];
  assert.deepEqual(
    statuses({ ...finished, assessment: 'incomplete', issues: ['missing_bounds'] }),
    pending
  );
  assert.deepEqual(statuses({ ...finished, actual_duration_us: null }), pending);
  const empty = {
    ...finished,
    assessment: 'incomplete',
    issues: ['no_observations'],
    items: finished.items.map((row) => ({
      ...row,
      present_us: 0,
      present_seconds: 0,
      detection_count: 0,
      last_seen_at: null,
    })),
  };
  assert.deepEqual(statuses(empty), Array(5).fill('unconfirmed'));
  assert.deepEqual(
    statuses({
      ...empty,
      state: 'scheduled',
      assessment: 'not_started',
      issues: [],
      actual_duration_us: null,
    }),
    Array(5).fill('unmarked')
  );
});

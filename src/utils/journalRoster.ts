import { observationTime, type JournalItem, type LectureJournal } from './journal.ts';
import { isRecentObservation } from './lecturePresence.ts';

export const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });

function compareStudents(a: JournalItem, b: JournalItem) {
  return (
    collator.compare(a.last_name, b.last_name) ||
    collator.compare(a.first_name, b.first_name) ||
    collator.compare(a.patronymic ?? '', b.patronymic ?? '') ||
    collator.compare(a.isu, b.isu) ||
    // Numeric collation treats e.g. 01 and 001 as equal. They remain distinct IDs.
    (a.isu < b.isu ? -1 : a.isu > b.isu ? 1 : 0)
  );
}

export function fullName(item: JournalItem) {
  return [item.last_name, item.first_name, item.patronymic].filter(Boolean).join(' ');
}

function normalize(text: string) {
  return text.toLowerCase().replaceAll('ё', 'е').trim().replace(/\s+/g, ' ');
}

export function matchesSearch(item: JournalItem, query: string) {
  const term = normalize(query);
  return !term || item.isu.includes(term) || normalize(fullName(item)).includes(term);
}

// Group totals and order are independent of the clock and current filters.
export function buildRoster(groups: string[], items: JournalItem[]) {
  const byGroup = new Map(groups.map((code) => [code, new Map<string, JournalItem>()]));
  const students = new Set<string>();
  const recognized = new Set<string>();
  for (const item of items) {
    const group = byGroup.get(item.group_code);
    if (!group) continue;
    group.set(item.isu, item);
    students.add(item.isu);
    if (item.detection_count > 0) recognized.add(item.isu);
  }
  return {
    total: students.size,
    recognized: recognized.size,
    groups: [...byGroup.keys()].sort(collator.compare).map((code) => {
      const members = [...byGroup.get(code)!.values()].sort(compareStudents);
      return {
        code,
        members,
        total: members.length,
        recognized: members.filter((item) => item.detection_count > 0).length,
      };
    }),
  };
}

export type RosterFilter = 'all' | 'recent' | 'stale' | 'unmarked';

export function isIncomplete(journal: LectureJournal) {
  return (
    journal.assessment === 'incomplete' ||
    journal.issues.length > 0 ||
    journal.state === 'interrupted' ||
    journal.interrupted_count > 0 ||
    journal.rejected_count > 0 ||
    (journal.state === 'completed' &&
      (!journal.actual_duration_us || journal.assessment !== 'final'))
  );
}

type View = {
  live: boolean;
  healthy: boolean;
  now: number;
  completed: boolean;
  incomplete: boolean;
};

function indicator(item: JournalItem, view: View) {
  if (view.live && !view.healthy) return 'unknown';
  if (!item.detection_count) {
    if (view.incomplete) return 'unconfirmed';
    return view.completed ? 'missing' : 'unmarked';
  }
  if (!view.live) return 'recognized';
  const lastSeen = observationTime(item.last_seen_at ?? '') / 1000;
  if (!Number.isFinite(lastSeen) || !Number.isFinite(view.now)) return 'unknown';
  return isRecentObservation(lastSeen, view.now) ? 'recent' : 'stale';
}

export type Indicator = ReturnType<typeof indicator>;

export function filterRoster(
  roster: ReturnType<typeof buildRoster>,
  view: View,
  {
    filter,
    query,
    group,
    isu,
  }: { filter: RosterFilter; query: string; group?: string; isu?: string }
) {
  const found = new Set<string>();
  const recent = new Set<string>();
  const searching = filter !== 'all' || !!query.trim() || !!isu;
  const groups = roster.groups.flatMap(({ members, ...summary }) => {
    const rows: { item: JournalItem; status: Indicator }[] = [];
    for (const item of members) {
      const status = indicator(item, view);
      if (status === 'recent') recent.add(item.isu);
      if (group && summary.code !== group) continue;
      if (isu && item.isu !== isu) continue;
      if (filter === 'unmarked' && item.detection_count) continue;
      if ((filter === 'recent' || filter === 'stale') && status !== filter) continue;
      if (query && !matchesSearch(item, query)) continue;
      rows.push({ item, status });
      found.add(item.isu);
    }
    if ((group && summary.code !== group) || (searching && !rows.length)) return [];
    return [{ ...summary, rows }];
  });
  return { groups, recent: recent.size, found: found.size, filtered: searching || !!group };
}

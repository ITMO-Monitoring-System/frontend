import { GAP_SECONDS, US_PER_SECOND } from './attendance.ts';

const RECENT_OBSERVATION_MS = 75_000;
const FRAME_TIMEOUT_MS = 10_000;

export type ObservationHistory = {
  times: readonly number[]; // Ordered Unix microseconds, including simultaneous events.
  ids: ReadonlySet<string>;
  legacy: boolean;
  totalUs: number;
};

type Sample = { requestId?: string; observedAt: number };

export function intervalUs(from: number, to: number, gapSeconds = GAP_SECONDS) {
  const delta = to - from;
  return delta > 0 && delta <= gapSeconds * US_PER_SECOND ? delta : 0;
}

// A reconnect can deliver a whole lecture in one response. Copy and sort once
// per changed student. A late observation replaces the old edge between its neighbours.
export function addObservations(history: ObservationHistory | undefined, samples: Sample[]) {
  const previous = history ?? { times: [], ids: new Set<string>(), legacy: false, totalUs: 0 };
  let ids: Set<string> | undefined;
  let legacy = previous.legacy;
  const incoming: number[] = [];
  for (const { requestId, observedAt } of samples) {
    if (!Number.isSafeInteger(observedAt)) continue;
    const key = requestId ? 'id:' + requestId : 'time:' + observedAt;
    if ((ids ?? previous.ids).has(key)) continue;
    ids ??= new Set(previous.ids);
    ids.add(key);
    legacy ||= !requestId;
    incoming.push(observedAt);
  }
  if (!ids) return previous;
  if (incoming.length === 1) {
    const [time] = incoming;
    const times = [...previous.times];
    let left = 0,
      right = times.length;
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      if (times[mid] < time) left = mid + 1;
      else right = mid;
    }
    const before = times[left - 1] ?? time;
    const after = times[left] ?? time;
    const totalUs =
      previous.totalUs -
      (left > 0 && left < times.length ? intervalUs(before, after) : 0) +
      intervalUs(before, time) +
      intervalUs(time, after);
    times.splice(left, 0, time);
    return { times, ids, legacy, totalUs };
  }
  const times = [...previous.times, ...incoming].sort((a, b) => a - b);
  let totalUs = 0;
  for (let i = 1; i < times.length; i++) totalUs += intervalUs(times[i - 1], times[i]);
  return { times, ids, legacy, totalUs };
}

export function isRecentObservation(lastSeen: number, now: number) {
  return now - lastSeen <= RECENT_OBSERVATION_MS;
}

export function isStreamHealthy(lastFrame: number | null, connected: boolean, now: number) {
  return connected && lastFrame !== null && now - lastFrame <= FRAME_TIMEOUT_MS;
}

export function presenceLabel(
  lastSeen: number,
  lastFrameReceivedAt: number | null,
  eventsConnected: boolean,
  now: number
): string {
  if (!isStreamHealthy(lastFrameReceivedAt, eventsConnected, now)) return 'Статус неизвестен';
  return isRecentObservation(lastSeen, now) ? 'Недавно распознавался' : 'Давно не распознавался';
}

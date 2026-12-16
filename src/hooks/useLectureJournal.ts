import { useCallback, useEffect, useMemo, useState } from 'react';
import { getLectureJournal } from '../services/api';
import type { LectureJournal } from '../utils/journal';
import { serverTime } from '../utils/lectureTime';

type Snapshot = {
  source: object;
  data?: LectureJournal;
  receivedAt: number;
  error?: string;
};

export function useLectureJournal(
  lectureId: number | undefined,
  runId: string | undefined,
  phase: 'watch' | 'stopping' | 'retry' | 'final'
) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((n) => n + 1), []);
  // Returning to A after visiting B creates a new source even if the ID is identical.
  const source = useMemo(() => ({ lectureId, runId }), [lectureId, runId]);
  const current = snapshot?.source === source ? snapshot : undefined;
  const [tick, setTick] = useState(() => performance.now());
  const running = phase === 'watch' && current?.data?.state === 'running';

  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setTick(performance.now()), 1000);
    return () => window.clearInterval(id);
  }, [running, source]);

  useEffect(() => {
    if (source.lectureId === undefined) return;
    const controller = new AbortController();
    const id = source.lectureId;
    let timer: number | undefined;
    async function read(attempt: number) {
      try {
        const { data } = await getLectureJournal(id, source.runId, controller.signal);
        if (controller.signal.aborted) return;
        const lagging =
          source.runId &&
          ((phase === 'final' && data.state !== 'completed' && data.state !== 'interrupted') ||
            ((phase === 'stopping' || phase === 'retry') &&
              data.state === 'running' &&
              !data.run?.drain_requested_at));
        if (lagging && attempt < 4) {
          timer = window.setTimeout(() => void read(attempt + 1), 2000);
        }
        const receivedAt = performance.now();
        setTick(receivedAt);
        setSnapshot({
          source,
          data,
          receivedAt,
          error:
            lagging && attempt >= 4 && phase === 'final'
              ? 'Сервер пока не подтвердил итог журнала.'
              : undefined,
        });
      } catch {
        if (controller.signal.aborted) return;
        setSnapshot((previous) => ({
          source,
          receivedAt: previous?.receivedAt ?? 0,
          data: previous?.source === source ? previous.data : undefined,
          error: 'Не удалось загрузить журнал.',
        }));
      }
    }
    void read(0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [source, revision, phase]);

  const now = current?.data ? serverTime(current.data.server_now, current.receivedAt, tick) : NaN;
  const elapsedUs =
    running && current ? Math.max(0, Math.round((tick - current.receivedAt) * 1000)) : 0;
  return { data: current?.data, error: current?.error, now, tick, elapsedUs, refresh };
}

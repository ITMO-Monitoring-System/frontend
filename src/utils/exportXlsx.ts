import {
  assessmentLabel,
  formatActual,
  formatPercent,
  formatPresence,
  GAP_SECONDS,
  issuesLabel,
  percentValue,
} from './attendance.ts';
import type { LectureJournal } from './journal.ts';
import { formatSeen } from './lectureTime.ts';
import { downloadCsv, intervalRule, type ExportCell } from './reportExport.ts';

type SessionRow = {
  id: string;
  name: string;
  presentUs: number;
  lastSeen: string;
  count: number;
};

type SessionInfo = {
  lectureId: number;
  runId: string | null;
  zone: string;
  rejected: number;
  journal?: LectureJournal;
};
export type SessionDetail = SessionInfo & { rows: SessionRow[] };

function sessionAssessment({ journal, rejected }: SessionInfo) {
  if (
    !journal ||
    rejected ||
    journal.gap_seconds !== GAP_SECONDS ||
    journal.state !== 'completed'
  ) {
    return 'incomplete';
  }
  return journal.assessment;
}

const runColumns = [
  'Лекция',
  'Запуск',
  'Часовой пояс',
  'Отклонено результатов',
  'Состояние занятия',
  'Оценка запуска',
  'Причины',
  'Фактическая длительность (мкс)',
  'Фактическая длительность',
  'Разрыв до (сек)',
  'ИСУ',
  'ФИО',
  'Наблюдений',
  'Последняя отметка (RFC 3339)',
  'Последний раз',
  'Присутствие (мс)',
  'Присутствие (мкс)',
  'Присутствие',
  'Доля времени (%)',
  'Доля времени',
];

export function sessionRows(detail: SessionDetail): ExportCell[][] {
  const { journal, zone, rejected, lectureId, runId, rows } = detail;
  const assessment = sessionAssessment(detail);
  const actual = journal?.actual_duration_us ?? null;
  const issues = journal ? [...journal.issues] : ['missing_bounds'];
  if (rejected) issues.push('rejected');
  const meta = [
    lectureId,
    runId ?? '—',
    zone,
    rejected,
    journal?.state ?? '—',
    assessmentLabel(assessment),
    issuesLabel(issues),
    actual ?? '',
    formatActual(actual),
    journal?.gap_seconds ?? '',
  ];
  if (!rows.length) return [meta];
  return rows.map((r) => {
    const share = percentValue(r.presentUs, actual, assessment);
    return [
      ...meta,
      r.id,
      r.name,
      r.count,
      r.lastSeen,
      formatSeen(r.lastSeen, journal?.scheduled_at ?? r.lastSeen, zone),
      r.presentUs ? r.presentUs / 1000 : '',
      r.presentUs,
      formatPresence(r.presentUs, r.count),
      share ?? '',
      formatPercent(share),
    ];
  });
}

export function exportAttendanceToXlsx(rows: SessionRow[], filename: string, info: SessionInfo) {
  downloadCsv(
    [
      ['Охват', 'Распознанные за один завершённый запуск, включая вне списка'],
      ['Фильтры', 'Без фильтров панели'],
      ['Лекция', info.lectureId, 'Запуск', info.runId ?? '—'],
      ['Оценка запуска', assessmentLabel(sessionAssessment(info))],
      ['Расчёт', intervalRule],
      runColumns,
      ...sessionRows({ ...info, rows }),
    ],
    filename
  );
}

export function exportSessionsToXlsx(
  sessions: Record<string, Set<string>>,
  names: Record<string, string>,
  filename: string,
  details: SessionDetail[]
) {
  const ids = Object.keys(sessions);
  const students = new Set(Object.values(sessions).flatMap((group) => [...group]));
  const rows: ExportCell[][] = [
    ['Охват', 'Распознанные за завершённые запуски, открытые в этой вкладке, включая вне списка'],
    ['Фильтры', 'Без фильтров панели'],
    [
      'Расчёт',
      '1 — есть отметка. 0 — нет отметок в выбранных запусках. Это факты распознавания, включая неполные данные.',
    ],
    ['Доля времени', 'От фактической длительности каждого надёжного запуска отдельно'],
    ['Расчёт длительности', intervalRule],
    ['ФИО', 'ИСУ', ...ids.map((id) => 'lecture_' + id), 'Всего занятий с отметкой'],
  ];
  for (const isu of [...students].sort((a, b) =>
    (names[a] || a).localeCompare(names[b] || b, 'ru')
  )) {
    const flags = ids.map((id) => Number(sessions[id].has(isu)));
    rows.push([names[isu] || isu, isu, ...flags, flags.reduce((sum, flag) => sum + flag, 0)]);
  }
  rows.push([], runColumns);
  for (const detail of details) rows.push(...sessionRows(detail));
  downloadCsv(rows, filename);
}

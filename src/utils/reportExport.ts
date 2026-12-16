import type { LectureJournal } from './journal.ts';
import {
  assessmentLabel,
  formatActual,
  formatPercent,
  formatPresence,
  GAP_SECONDS,
  issuesLabel,
  percentValue,
  US_PER_SECOND,
} from './attendance.ts';
import { formatSchedule, formatSeen, siteZone } from './lectureTime.ts';
import {
  reportBuckets,
  reportCoverage,
  statusLabels,
  studentName,
  summarizeAttendance,
  type Filters,
  type ReportRules,
  type TeacherReport,
} from './teacherReport.ts';

export type ExportCell = string | number;
export type ExportSheet = { name: string; rows: ExportCell[][] };

// Quote every cell, retain Cyrillic in Excel, and keep user-supplied text literal.
export function encodeCsv(rows: ExportCell[][]) {
  return (
    '\uFEFF' +
    rows
      .map((row) =>
        row
          .map((value) => {
            const text =
              typeof value === 'string' && /^[\s]*[=+\-@\t\r]/.test(value)
                ? `'${value}`
                : String(value);
            return `"${text.replace(/"/g, '""')}"`;
          })
          .join(';')
      )
      .join('\r\n')
  );
}
export function downloadCsv(rows: ExportCell[][], filename: string) {
  const url = URL.createObjectURL(new Blob([encodeCsv(rows)], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export async function downloadWorkbook(sheets: ExportSheet[], filename: string) {
  const xlsx = await import('xlsx');
  const workbook = xlsx.utils.book_new();
  for (const sheet of sheets)
    xlsx.utils.book_append_sheet(workbook, xlsx.utils.aoa_to_sheet(sheet.rows), sheet.name);
  xlsx.writeFile(workbook, filename);
}

export type ExportSelection = {
  report: TeacherReport;
  subject: string;
  filters: Filters;
  zone: string;
  preliminary: boolean;
} & (
  | { journal: LectureJournal; incomplete: boolean }
  | { from: string; to: string; rules: ReportRules; lectureId: number }
);

export const intervalRule =
  'Суммируем интервалы между соседними отметками внутри каждого запуска, включая границу разрыва. Паузы между запусками не учитываем.';

export function analyticsSheets(data: ExportSelection): ExportSheet[] {
  const { report, subject, filters, zone } = data;
  const rules = 'rules' in data ? data.rules : undefined;
  const byId = new Map(report.lectures.map((l) => [l.lecture_id, l]));
  const gap = report.gap_seconds;
  const metadata: ExportCell[][] = [
    ['Предмет', subject],
    ['Состояние', data.preliminary ? 'Промежуточный отчёт' : 'Сохранённые отметки'],
    [
      'Охват',
      'journal' in data
        ? data.journal.run
          ? 'Один запуск'
          : 'Вся лекция'
        : 'Все запуски за период',
    ],
    ['Часовой пояс', zone],
    ['Группа', filters.group || 'Все'],
    ['Студент', filters.isu || 'Все'],
    ['Поиск', filters.query || '—'],
    ['Фильтр статуса', filters.status ? statusLabels[filters.status] : 'Все'],
    ['Оценка данных', filters.assessment ? assessmentLabel(filters.assessment) : 'Все занятия'],
    ['Состав групп', 'На сегодня'],
    ['Время ответа сервера', report.server_now],
    [
      'Вариант расчёта',
      gap === GAP_SECONDS ? 'Стандартный' : rules ? 'Что если' : 'Правило сервера не подтверждено',
    ],
    ['Разрыв до (сек)', gap ?? '—'],
    ['Расчёт', intervalRule],
    [
      'Доля времени',
      'Измеренное присутствие / фактическая длительность. При отсутствии измерения доля не указана.',
    ],
  ];
  if ('journal' in data) {
    const j = data.journal;
    metadata.push(
      ['Лекция', j.lecture_id],
      ['Запуск', j.run?.run_id ?? 'Все'],
      ['Состояние занятия', j.state],
      ['Оценка занятия', assessmentLabel(data.incomplete ? 'incomplete' : j.assessment)],
      ['Причины', issuesLabel(j.issues) || (data.incomplete ? 'ожидаем сверки с сервером' : '—')],
      ['Фактическая длительность (мкс)', j.actual_duration_us ?? ''],
      ['Прервано запусков', j.interrupted_count],
      ['Отклонено результатов', j.rejected_count],
      ['Вне списка до фильтров', j.outside_count]
    );
  } else {
    const cfg = data.rules.config;
    const s = summarizeAttendance(report.items, data.rules);
    const coverage = reportCoverage(report.lectures);
    metadata.push(
      ['Период включительно', data.from, data.to],
      ['Лекция', data.lectureId || 'Все'],
      ['Порог (%)', cfg.presentThreshold],
      ['Частично (%)', cfg.partialThreshold],
      ['Даты и недели', 'По местному времени площадки каждого занятия'],
      [
        'Правило итогов',
        'Только надёжно завершённые занятия. Доля времени — отношение сумм по парам с измерением.',
      ],
      ['Занятий в итогах', coverage.final],
      ['Вне итогов', coverage.excluded],
      ...[...coverage.reasons].map(([reason, n]) => [reason, n]),
      ['Ожидаемых пар студент–лекция', s.total],
      ['Распознано пар', s.recognized],
      ['Достигли порога', s.present],
      ['Без отметок', s.absent],
      ['Мало данных', s.lowData],
      ['Пар без измерения', s.unmeasured],
      ['Измеренное присутствие (мкс)', s.measured ? s.presentUs : ''],
      ['Сумма длительностей измеримых пар (мкс)', s.measured ? s.actualUs : ''],
      ['Доля времени присутствия (%)', s.timeShare ?? '']
    );
  }
  const details: ExportCell[][] = [
    [
      'Лекция',
      'Дата',
      'Дата (RFC 3339)',
      'Часовой пояс',
      'По расписанию (мин)',
      'Группа',
      'ИСУ',
      'ФИО',
      'Наблюдений',
      'Последняя отметка (RFC 3339)',
      'Присутствие (сек)',
      'Статус',
      'Последний раз',
      'Присутствие (мкс)',
      'Присутствие',
      'Фактическая длительность (мкс)',
      'Фактическая длительность',
      'Доля времени (%)',
      'Доля времени',
      'Состояние занятия',
      'Оценка занятия',
      'Причины',
      'В итогах',
    ],
    ...report.items.map((r) => {
      const l = byId.get(r.lecture_id)!;
      const localZone = l.time_zone || siteZone;
      const assessment = 'journal' in data && data.incomplete ? 'incomplete' : l.assessment;
      const share = percentValue(r.present_us, l.actual_duration_us, assessment);
      const status = rules?.status(r);
      const fact = !r.detection_count
        ? assessment === 'final'
          ? 'Без отметок'
          : 'Нет наблюдений'
        : r.present_us
          ? 'Распознан'
          : 'Мало данных';
      const thresholds = rules
        ? [rules.config.partialThreshold, rules.config.presentThreshold]
        : undefined;
      return [
        l.lecture_id,
        formatSchedule(l.date, localZone),
        l.date,
        localZone,
        l.duration_minutes,
        r.group_code,
        r.isu,
        studentName(r),
        r.detection_count,
        r.last_seen_at ?? '',
        r.present_us ? r.present_us / US_PER_SECOND : '',
        status ? statusLabels[status] : fact,
        formatSeen(r.last_seen_at, l.date, localZone),
        r.present_us,
        !r.detection_count && assessment !== 'final'
          ? 'Нет наблюдений'
          : formatPresence(r.present_us, r.detection_count),
        l.actual_duration_us ?? '',
        formatActual(l.actual_duration_us),
        share ?? '',
        formatPercent(share, thresholds),
        l.state,
        assessmentLabel(assessment),
        issuesLabel(l.issues),
        assessment === 'final' ? 'Да' : 'Нет',
      ];
    }),
  ];
  const sheets: ExportSheet[] = [
    { name: 'Параметры', rows: metadata },
    { name: 'Отметки', rows: details },
  ];
  if (rules) {
    for (const [kind, name] of [
      ['lectures', 'Лекции'],
      ['groups', 'Группы'],
      ['students', 'Студенты'],
      ['weeks', 'Недели'],
    ] as const) {
      const rows: ExportCell[][] = [
        [
          'Раздел',
          'Лекций в итогах',
          'Уникальных студентов',
          'Пар студент–лекция',
          'Распознано пар',
          'Достигли порога',
          'Без отметок',
          'Доля достигших порога (%)',
          'Доля времени присутствия (%)',
          'Пар с измерением',
          'Пар без измерения',
          'Мало данных',
          'Занятий вне итогов',
          'Сумма присутствия (мкс)',
          'Сумма длительностей измеримых пар (мкс)',
          ...(kind === 'lectures'
            ? [
                'Состояние занятия',
                'Оценка занятия',
                'Причины',
                'Фактическая длительность (мкс)',
                'Вне списка до фильтров',
              ]
            : []),
        ],
        ...reportBuckets(report, kind).map((b) => {
          const s = summarizeAttendance(b.rows, rules);
          const l = kind === 'lectures' ? byId.get(Number(b.key)) : undefined;
          return [
            l ? `${formatSchedule(l.date, l.time_zone || siteZone)} · №${b.key}` : b.label,
            b.finalCount,
            s.students,
            s.total,
            s.recognized,
            s.present,
            s.absent,
            s.attendance ?? '',
            s.timeShare ?? '',
            s.measured,
            s.unmeasured,
            s.lowData,
            b.lectureCount - b.finalCount,
            s.measured ? s.presentUs : '',
            s.measured ? s.actualUs : '',
            ...(l
              ? [
                  l.state,
                  assessmentLabel(l.assessment),
                  issuesLabel(l.issues),
                  l.actual_duration_us ?? '',
                  l.outside_count ?? '',
                ]
              : []),
          ];
        }),
      ];
      sheets.push({ name, rows });
    }
  }
  return sheets;
}

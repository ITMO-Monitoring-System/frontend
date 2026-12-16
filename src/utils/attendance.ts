import type { Assessment } from '../types';

export const GAP_SECONDS = 900;
export const US_PER_SECOND = 1_000_000;

export function exactSeconds(us: number) {
  return (us / US_PER_SECOND)
    .toFixed(6)
    .replace(/\.?0+$/, '')
    .replace('.', ',');
}

export function formatActual(us: number | null) {
  if (us === null || !Number.isSafeInteger(us) || us <= 0) return '—';
  if (us < 60 * US_PER_SECOND) return '< 1 мин';
  const minutes = Math.round(us / (60 * US_PER_SECOND));
  return minutes < 60
    ? `≈ ${minutes} мин`
    : `≈ ${Math.floor(minutes / 60)} ч ${String(minutes % 60).padStart(2, '0')} мин`;
}

export function formatPresence(presentUs: number, count: number) {
  if (!count) return 'Без отметок';
  return presentUs === 0 ? 'Мало данных' : formatActual(presentUs);
}

export function percentValue(presentUs: number, actualUs: number | null, assessment: Assessment) {
  if (assessment !== 'final' && assessment !== 'provisional') return null;
  if (
    !Number.isSafeInteger(actualUs) ||
    !actualUs ||
    actualUs < 0 ||
    !Number.isSafeInteger(presentUs) ||
    presentUs <= 0 ||
    presentUs > actualUs
  )
    return null;
  return (presentUs * 100) / actualUs;
}

export function formatPercent(value: number | null, thresholds = [30, 80]) {
  if (value === null || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 10) / 10;
  const bound = [...thresholds, 100].find((t) => value < t && rounded >= t);
  if (bound !== undefined) return '< ' + String(bound).replace('.', ',') + '%';
  if (value > 0 && !rounded) return '< 0,1%';
  return '≈ ' + String(rounded).replace('.', ',') + '%';
}

const labels = {
  not_started: 'Не началась',
  provisional: 'Предварительно',
  incomplete: 'Неполные данные',
  final: 'Итог',
};

export function assessmentLabel(assessment: Assessment) {
  return labels[assessment] ?? labels.incomplete;
}

const reasons: Record<string, string> = {
  interrupted: 'запуск прерван',
  rejected: 'часть отметок не принята',
  missing_bounds: 'неизвестны границы запуска',
  invalid_bounds: 'время запуска противоречиво',
  overlap: 'время запусков пересекается',
  unassigned_history: 'есть отметки без привязки к запуску',
  outside_bounds: 'есть отметки за пределами запуска',
  no_observations: 'нет подтверждённых отметок за занятие',
  legacy: 'нужно обновить сервис посещаемости',
  unsynced: 'ожидаем сверки с сервером',
};

export function issuesLabel(issues: string[]) {
  return [
    ...new Set(issues.map((issue) => reasons[issue] ?? 'не удалось подтвердить полноту данных')),
  ].join(', ');
}

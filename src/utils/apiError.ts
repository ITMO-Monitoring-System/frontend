import axios from 'axios';

export function apiError(error: unknown, fallback: string): string {
  if (!axios.isAxiosError(error)) return fallback;
  const status = error.response?.status;
  const message = error.response?.data?.error;
  const code = error.response?.data?.code;
  if (
    status === 409 &&
    (code === 'group_changed' || code === 'protected_user') &&
    typeof message === 'string'
  )
    return message;
  if (status === 409 && message === 'role already assigned')
    return 'Эта роль уже назначена пользователю.';
  if (status === 409 && message === 'Группа с таким кодом уже существует.') return message;
  if (status === 409)
    return 'Запись с таким кодом, ИСУ или псевдонимом уже существует либо используется. Проверьте данные.';
  if (status === 403) return 'Недостаточно прав для этого действия.';
  if (status === 404) {
    if (message === 'Группа не найдена.' || message === 'Направление не найдено.') return message;
    return 'Запись не найдена. Обновите список и проверьте выбранные данные.';
  }
  if (status === 400 && typeof message === 'string') return message.replace(/^invalid input: /, '');
  return fallback;
}

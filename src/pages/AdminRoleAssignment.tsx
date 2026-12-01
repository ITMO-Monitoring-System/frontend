import { isAxiosError } from 'axios';
import { useState, type FormEvent } from 'react';
import { addUserRoles, getUserRoles } from '../services/api';
import { apiError } from '../utils/apiError';

type Props = {
  initialUser?: { isu: string; first_name: string; last_name: string; roles: string[] };
  roleNames: Record<string, string>;
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
  onRolesChanged: () => void;
};

type Target = { isu: string; roles: string[]; name?: string };

export default function AdminRoleAssignment({
  initialUser,
  roleNames,
  disabled,
  onBusyChange,
  onRolesChanged,
}: Props) {
  const [isu, setIsu] = useState(initialUser?.isu ?? '');
  const [target, setTarget] = useState<Target | null>(() =>
    initialUser
      ? {
          isu: initialUser.isu,
          roles: initialUser.roles ?? [],
          name: [initialUser.last_name, initialUser.first_name].filter(Boolean).join(' '),
        }
      : null
  );
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState<'lookup' | 'save'>();
  const [notice, setNotice] = useState<{ text: string; error: boolean }>();
  const hasAvailableRoles = Object.keys(roleNames).some((role) => !target?.roles.includes(role));

  async function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const requestedIsu = isu.trim();
    if (!requestedIsu || disabled || pending) return;

    setTarget(null);
    setSelected([]);
    setNotice(undefined);
    setPending('lookup');
    onBusyChange(true);
    try {
      const { data } = await getUserRoles(requestedIsu);
      setTarget({ isu: data.isu, roles: data.roles ?? [] });
    } catch (error) {
      setNotice({
        text:
          isAxiosError(error) && error.response?.status === 404
            ? 'Пользователь не найден. Проверьте ИСУ.'
            : apiError(error, 'Не удалось загрузить роли. Попробуйте ещё раз.'),
        error: true,
      });
    } finally {
      setPending(undefined);
      onBusyChange(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!target || !selected.length || disabled || pending) return;

    setNotice(undefined);
    setPending('save');
    onBusyChange(true);
    try {
      const { data } = await addUserRoles(target.isu, selected);
      setTarget({ ...target, roles: [...new Set([...target.roles, ...data.roles])] });
      setSelected([]);
      setNotice({ text: 'Роли сохранены.', error: false });
      onRolesChanged();
    } catch (error) {
      if (isAxiosError(error) && error.response?.status === 409) {
        try {
          const { data } = await getUserRoles(target.isu);
          const roles = data.roles ?? [];
          const remaining = selected.filter((role) => !roles.includes(role));
          setTarget({ ...target, roles });
          setSelected(remaining);
          setNotice({
            text: remaining.length
              ? 'Роли пользователя изменились. Проверьте оставшийся выбор и сохраните ещё раз.'
              : 'Выбранные роли уже назначены.',
            error: remaining.length > 0,
          });
          onRolesChanged();
        } catch (refreshError) {
          if (isAxiosError(refreshError) && refreshError.response?.status === 404) {
            setTarget(null);
            setSelected([]);
          }
          setNotice({
            text: apiError(refreshError, 'Не удалось обновить роли. Найдите пользователя ещё раз.'),
            error: true,
          });
        }
      } else {
        if (isAxiosError(error) && error.response?.status === 404) {
          setTarget(null);
          setSelected([]);
        }
        setNotice({ text: apiError(error, 'Не удалось назначить роли.'), error: true });
      }
    } finally {
      setPending(undefined);
      onBusyChange(false);
    }
  }

  return (
    <>
      <form aria-label="Поиск пользователя по ИСУ" onSubmit={lookup}>
        <fieldset className="admin-inline-form" disabled={disabled || !!pending}>
          <label>
            ИСУ пользователя
            <input
              required
              inputMode="numeric"
              value={isu}
              onChange={(event) => {
                setIsu(event.target.value.replace(/\D/g, ''));
                setTarget(null);
                setSelected([]);
                setNotice(undefined);
              }}
            />
          </label>
          <button className="admin-btn" type="submit" disabled={!isu.trim()}>
            {pending === 'lookup' ? 'Ищем…' : 'Найти пользователя'}
          </button>
        </fieldset>
      </form>

      {target && (
        <form className="admin-role-editor" aria-label="Назначение ролей" onSubmit={save}>
          <p className="admin-role-target">
            {target.name && <strong>{target.name}</strong>}
            <span>ИСУ {target.isu}</span>
          </p>
          <fieldset disabled={disabled || !!pending}>
            <legend>Роли пользователя</legend>
            <div className="admin-role-options">
              {Object.entries(roleNames).map(([role, label]) => {
                const assigned = target.roles.includes(role);
                return (
                  <label key={role} className="admin-role-option">
                    <input
                      type="checkbox"
                      checked={assigned || selected.includes(role)}
                      disabled={assigned}
                      onChange={(event) =>
                        setSelected((current) =>
                          event.target.checked
                            ? [...current, role]
                            : current.filter((value) => value !== role)
                        )
                      }
                    />
                    <span>
                      {label}
                      {assigned && <small>Уже назначена</small>}
                    </span>
                  </label>
                );
              })}
            </div>
            <div className="admin-actions admin-role-save">
              <button className="admin-btn primary" type="submit" disabled={!selected.length}>
                {pending === 'save' ? 'Сохраняем…' : 'Сохранить роли'}
              </button>
              {!hasAvailableRoles && <span>Все доступные роли назначены.</span>}
            </div>
          </fieldset>
        </form>
      )}
      {notice && (
        <p
          className={`admin-notice admin-role-notice ${notice.error ? 'error' : 'success'}`}
          role={notice.error ? 'alert' : 'status'}
        >
          {notice.text}
        </p>
      )}
    </>
  );
}

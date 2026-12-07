import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { getAdminUserProfile, type AdminUserProfile as UserProfile } from '../services/api';
import { apiError } from '../utils/apiError';
import { adminRoleNames } from './adminRoles';
import './admin.css';

export default function AdminUserProfile() {
  const [params] = useSearchParams();
  const isu = params.get('isu')?.trim() || '';
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ isu: string; profile?: UserProfile; error?: string }>();

  useEffect(() => {
    if (!isu) return;
    const controller = new AbortController();
    getAdminUserProfile(isu, controller.signal)
      .then(({ data }) => {
        if (!controller.signal.aborted) setResult({ isu, profile: data });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setResult({ isu, error: apiError(error, 'Не удалось загрузить профиль.') });
        }
      });
    return () => controller.abort();
  }, [isu, retry]);

  const current = result?.isu === isu ? result : undefined;
  const profile = current?.profile;

  return (
    <main className="admin-page">
      <header className="admin-header">
        <h1>Профиль пользователя</h1>
        <Link className="admin-profile-link" to="/">
          К списку пользователей
        </Link>
      </header>
      <section className="admin-card">
        {!isu && (
          <p role="alert" className="admin-notice error">
            ИСУ не указан.
          </p>
        )}
        {isu && !current && (
          <p role="status" className="admin-empty">
            Загрузка…
          </p>
        )}
        {current?.error && (
          <>
            <p role="alert" className="admin-notice error">
              {current.error}
            </p>
            <button
              type="button"
              className="admin-btn"
              onClick={() => {
                setResult(undefined);
                setRetry((value) => value + 1);
              }}
            >
              Повторить загрузку
            </button>
          </>
        )}
        {profile && (
          <>
            <h2>
              {[profile.last_name, profile.first_name, profile.patronymic]
                .filter(Boolean)
                .join(' ')}
            </h2>
            <dl className="admin-profile-fields">
              <dt>ИСУ</dt>
              <dd>{profile.isu}</dd>
              <dt>Направление</dt>
              <dd>{profile.department_name || '—'}</dd>
              <dt>Группа</dt>
              <dd>{profile.group_code || '—'}</dd>
              <dt>Роли</dt>
              <dd className="admin-badges">
                {profile.roles.length
                  ? profile.roles.map((role) => (
                      <span key={role} className={`admin-badge ${role}`}>
                        {adminRoleNames[role] || role}
                      </span>
                    ))
                  : '—'}
              </dd>
            </dl>
          </>
        )}
      </section>
    </main>
  );
}

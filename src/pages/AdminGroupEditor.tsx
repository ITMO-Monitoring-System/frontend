import { useEffect, useRef, useState } from 'react';
import type { Department, Group } from '../types';

type Props = {
  group: Group;
  departments: Department[];
  busy: boolean;
  needsRefresh: boolean;
  onSave: (code: string, departmentID: number) => void;
  onCancel: () => void;
  onRefresh: () => void;
};

export default function AdminGroupEditor({
  group,
  departments,
  busy,
  needsRefresh,
  onSave,
  onCancel,
  onRefresh,
}: Props) {
  const [code, setCode] = useState(group.code);
  const [departmentID, setDepartmentID] = useState(group.department_id ?? 0);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    heading.current?.focus();
  }, []);

  const nextCode = code === group.code ? code : code.trim();
  const unchanged = nextCode === group.code && departmentID === group.department_id;
  const department = departments.find(({ id }) => id === departmentID);
  const canSave = !needsRefresh && !!group.revision && !unchanged && !!nextCode && !!department;

  return (
    <section className="admin-card" aria-labelledby="admin-group-editor-title">
      <h3 ref={heading} id="admin-group-editor-title" tabIndex={-1}>
        Редактирование группы {group.code}
      </h3>
      {!group.revision && (
        <p className="admin-help">Редактирование станет доступно после обновления сервера.</p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (canSave && !busy) onSave(nextCode, departmentID);
        }}
      >
        <fieldset className="admin-form-grid" disabled={busy}>
          <label>
            Код группы
            <input
              required
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
          </label>
          <div>
            <label>
              Направление
              <select
                value={departmentID}
                aria-describedby={department && 'admin-group-department-name'}
                onChange={(event) => setDepartmentID(Number(event.target.value))}
              >
                <option value={0} disabled>
                  Выберите направление
                </option>
                {departments.map(({ id, code, name, alias }) => (
                  <option key={id} value={id}>
                    {code} — {alias || name}
                  </option>
                ))}
              </select>
            </label>
            {department && (
              <span className="admin-group-department-name" id="admin-group-department-name">
                {department.name}
              </span>
            )}
          </div>
          <div className="admin-actions full">
            <button type="submit" className="admin-btn primary" disabled={!canSave}>
              Сохранить группу
            </button>
            <button type="button" className="admin-btn" onClick={onCancel}>
              Отменить
            </button>
            {needsRefresh && (
              <button type="button" className="admin-btn" onClick={onRefresh}>
                Закрыть форму и обновить список
              </button>
            )}
          </div>
        </fieldset>
      </form>
    </section>
  );
}

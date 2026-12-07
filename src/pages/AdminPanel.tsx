import { useCallback, useContext, useEffect, useRef, useState, type FormEvent } from 'react';
import { isAxiosError } from 'axios';
import { Link } from 'react-router-dom';
import { AuthContext } from '../contexts/AuthContext';
import * as api from '../services/api';
import type { Department, Group, Subject } from '../types';
import { apiError } from '../utils/apiError';
import AdminBulkGroupForm from './AdminBulkGroupForm';
import AdminGroupEditor from './AdminGroupEditor';
import AdminRoleAssignment from './AdminRoleAssignment';
import AdminSubjectRow from './AdminSubjectRow';
import { adminRoleNames as roleNames } from './adminRoles';
import './admin.css';

type Section = 'users' | 'departments' | 'groups' | 'subjects';
type UsersPage = {
  items: api.UserListItem[];
  total: number | null;
  hasNext: boolean;
  bulkDeleteLimit: number | null;
};
const USERS_PAGE_SIZE = 50;
function pluralizeUsers(count: number): string {
  const mod100 = count % 100;
  if (mod100 >= 11 && mod100 <= 14) return 'пользователей';
  const mod10 = count % 10;
  if (mod10 >= 1 && mod10 <= 4) return 'пользователя';
  return 'пользователей';
}
const USERS_SORT_OPTIONS: { value: string; label: string }[] = [
  { value: 'last_name', label: 'Фамилия (А→Я)' },
  { value: '-last_name', label: 'Фамилия (Я→А)' },
  { value: 'first_name', label: 'Имя (А→Я)' },
  { value: '-first_name', label: 'Имя (Я→А)' },
  { value: 'isu', label: 'ИСУ (по возрастанию)' },
  { value: '-isu', label: 'ИСУ (по убыванию)' },
];
const sections: { id: Section; title: string; description: string; icon: string }[] = [
  { id: 'users', title: 'Пользователи', description: 'Учётные записи, роли и доступ', icon: '01' },
  {
    id: 'departments',
    title: 'Направления',
    description: 'Коды, названия и псевдонимы',
    icon: '02',
  },
  { id: 'groups', title: 'Группы', description: 'Учебные группы и состав студентов', icon: '03' },
  { id: 'subjects', title: 'Предметы', description: 'Каталог учебных дисциплин', icon: '04' },
];
function useResource<T>(loader: () => Promise<T>, refresh: number, initial: T, keepData = false) {
  const [state, setState] = useState({ data: initial, loading: true, error: '' });
  useEffect(() => {
    let active = true;
    setState((current) => ({ data: keepData ? current.data : initial, loading: true, error: '' }));
    loader()
      .then((data) => {
        if (active) setState({ data, loading: false, error: '' });
      })
      .catch((error) => {
        if (active)
          setState({
            data: initial,
            loading: false,
            error: apiError(error, 'Не удалось загрузить данные. Повторите попытку.'),
          });
      });
    return () => {
      active = false;
    };
    // The initial empty value is used only when the loader or refresh key changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loader, refresh, keepData]);
  const updateData = (update: (data: T) => T) => {
    setState((current) => ({ ...current, data: update(current.data) }));
  };
  return { ...state, updateData };
}

function LoadState({ loading, error, empty }: { loading: boolean; error: string; empty: boolean }) {
  if (loading)
    return (
      <p className="admin-empty" role="status">
        Загрузка…
      </p>
    );
  if (error)
    return (
      <p className="admin-notice error" role="alert">
        {error}
      </p>
    );
  if (empty) return <p className="admin-empty">Пока нет записей</p>;
  return null;
}

function DepartmentGroups({
  department,
  refresh,
  busy,
  onEdit,
  onOpen,
}: {
  department: Department;
  refresh: number;
  busy: boolean;
  onEdit: (group: Group, trigger: HTMLButtonElement) => void;
  onOpen: (group: Group) => void;
}) {
  const [retry, setRetry] = useState(0);
  const groups = useResource<Group[]>(
    useCallback(
      async () => (await api.listGroupsByDepartment(department.id)).data || [],
      [department.id]
    ),
    refresh + retry,
    []
  );
  if (groups.error)
    return (
      <>
        <LoadState {...groups} empty={false} />
        <button
          type="button"
          className="admin-btn small"
          onClick={() => setRetry((value) => value + 1)}
        >
          Повторить загрузку
        </button>
      </>
    );
  if (groups.loading) return <LoadState {...groups} empty={false} />;
  if (!groups.data.length) return <p className="admin-empty">В этом направлении пока нет групп.</p>;
  return (
    <table
      className="admin-table admin-department-groups-table"
      aria-label={`Группы направления ${department.name}`}
    >
      <thead>
        <tr>
          <th scope="col">Группа</th>
          <th scope="col">Студентов</th>
          <th scope="col">Действия</th>
        </tr>
      </thead>
      <tbody>
        {groups.data.map((group) => (
          <tr key={group.code}>
            <th scope="row" className="admin-code">
              {group.code}
            </th>
            <td>{group.student_count ?? '—'}</td>
            <td>
              <div className="admin-actions">
                <button
                  type="button"
                  className="admin-btn small"
                  disabled={busy}
                  onClick={(event) => onEdit(group, event.currentTarget)}
                >
                  Изменить
                </button>
                <button
                  type="button"
                  className="admin-btn small"
                  disabled={busy}
                  onClick={() => onOpen(group)}
                >
                  Состав
                </button>
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function AdminPanel() {
  const auth = useContext(AuthContext);
  const [section, setSection] = useState<Section>('users');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const [usersRole, setUsersRole] = useState('');
  const [usersDept, setUsersDept] = useState('');
  const [usersGroup, setUsersGroup] = useState('');
  const [usersSort, setUsersSort] = useState('last_name');
  const [usersPage, setUsersPage] = useState(0);
  const [selectedUserIsus, setSelectedUserIsus] = useState<Set<string>>(new Set());
  const [userForm, setUserForm] = useState({
    isu: '',
    name: '',
    last_name: '',
    patronymic: '',
    password: '',
  });
  const [roles, setRoles] = useState<string[]>(['student']);
  const [userDept, setUserDept] = useState('');
  const [userGroup, setUserGroup] = useState('');
  const [roleSelection, setRoleSelection] = useState<{
    user: api.UserListItem;
    revision: number;
  }>();
  const roleAssignmentRef = useRef<HTMLElement>(null);
  const [editingDept, setEditingDept] = useState<number | null>(null);
  const deptCodeRef = useRef<HTMLInputElement>(null);
  const [deptForm, setDeptForm] = useState({ code: '', name: '', alias: '' });
  const [expandedDepartment, setExpandedDepartment] = useState<number | null>(null);
  const [editingGroup, setEditingGroup] = useState<Group | null>(null);
  const [groupNeedsRefresh, setGroupNeedsRefresh] = useState(false);
  const groupEditTrigger = useRef<HTMLButtonElement | null>(null);
  const [groupMode, setGroupMode] = useState<'single' | 'bulk'>('single');
  const [groupDept, setGroupDept] = useState('');
  const [groupCode, setGroupCode] = useState('');
  const [bindDept, setBindDept] = useState('');
  const [bindGroup, setBindGroup] = useState('');
  const [bindIsu, setBindIsu] = useState('');
  const [subjectName, setSubjectName] = useState('');
  const [editingSubjectId, setEditingSubjectId] = useState<number | null>(null);

  useEffect(() => {
    if (editingDept !== null) deptCodeRef.current?.focus();
  }, [editingDept]);

  const departments = useResource<Department[]>(
    useCallback(async () => {
      const all: Department[] = [];
      for (let offset = 0; ; offset += 200) {
        const { data } = await api.listDepartments({ limit: 200, offset });
        all.push(...(data.departments || []));
        if (!data.has_more) return all;
      }
    }, []),
    refresh,
    []
  );
  const subjects = useResource<Subject[]>(
    useCallback(async () => {
      const all: Subject[] = [];
      for (let offset = 0; ; offset += 200) {
        const { data } = await api.listSubjects({ limit: 200, offset });
        all.push(...(data || []));
        if (!data || data.length < 200) return all;
      }
    }, []),
    refresh,
    []
  );
  const users = useResource<UsersPage>(
    useCallback(async () => {
      const offset = usersPage * USERS_PAGE_SIZE;
      const { data } = await api.listUsers({
        limit: USERS_PAGE_SIZE + 1,
        offset,
        role: usersRole || undefined,
        department_id: usersDept ? Number(usersDept) : undefined,
        group_code: usersGroup || undefined,
        sort: usersSort,
      });
      const items = data.users || [];
      const total = data.total ?? null;
      return {
        items: items.slice(0, USERS_PAGE_SIZE),
        total,
        hasNext: total === null ? items.length > USERS_PAGE_SIZE : offset + USERS_PAGE_SIZE < total,
        bulkDeleteLimit: data.bulk_delete_limit ?? null,
      };
    }, [usersPage, usersRole, usersDept, usersGroup, usersSort]),
    refresh,
    { items: [], total: null, hasNext: false, bulkDeleteLimit: null },
    true
  );
  const { bulkDeleteLimit, total: usersTotal } = users.data;
  const hasUsersFilters = usersTotal !== null;
  const usersFilterGroups = useResource<Group[]>(
    useCallback(async () => {
      if (!hasUsersFilters) return [];
      if (usersDept) {
        return (await api.listGroupsByDepartment(Number(usersDept))).data || [];
      }
      if (!departments.data.length) return [];
      const perDepartment = await Promise.all(
        departments.data.map((d) =>
          api
            .listGroupsByDepartment(d.id)
            .then((r) => r.data || [])
            .catch(() => [])
        )
      );
      return perDepartment
        .flat()
        .sort((a, b) => a.code.localeCompare(b.code, 'ru', { numeric: true }));
    }, [hasUsersFilters, usersDept, departments.data]),
    refresh,
    []
  );
  useEffect(() => {
    if (!users.loading && !users.error && usersPage > 0 && users.data.items.length === 0) {
      setUsersPage((p) => Math.max(0, p - 1));
    }
  }, [users.loading, users.error, users.data.items.length, usersPage]);
  const userGroups = useResource<Group[]>(
    useCallback(
      async () => (userDept ? (await api.listGroupsByDepartment(Number(userDept))).data || [] : []),
      [userDept]
    ),
    refresh,
    []
  );
  const groups = useResource<Group[]>(
    useCallback(
      async () => (bindDept ? (await api.listGroupsByDepartment(Number(bindDept))).data || [] : []),
      [bindDept]
    ),
    refresh,
    []
  );
  const students = useResource<string[]>(
    useCallback(
      async () => (bindGroup ? (await api.listStudentsByGroup(bindGroup)).data.user_ids || [] : []),
      [bindGroup]
    ),
    refresh,
    []
  );

  const run = async (action: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await action();
      setNotice({ text: message, error: false });
      setRefresh((value) => value + 1);
    } catch (error) {
      setNotice({
        text: apiError(error, 'Не удалось сохранить изменения. Попробуйте ещё раз.'),
        error: true,
      });
    } finally {
      setBusy(false);
    }
  };
  const submit = (event: FormEvent, action: () => Promise<unknown>, message: string) => {
    event.preventDefault();
    if (!busy) void run(action, message);
  };
  const resetDept = () => {
    setEditingDept(null);
    setDeptForm({ code: '', name: '', alias: '' });
  };
  const switchSection = (value: Section) => {
    if (value !== section) {
      setEditingSubjectId(null);
      setEditingGroup(null);
    }
    setSection(value);
    setNotice(null);
  };
  const renameSubject = async (id: number, name: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const { data } = await api.updateSubject(id, name);
      subjects.updateData((current) =>
        current.map((subject) => (subject.id === id ? data : subject))
      );
      setNotice({ text: 'Название предмета сохранено', error: false });
    } finally {
      setBusy(false);
    }
  };
  const createGroups = async (codes: string[]) => {
    setBusy(true);
    setNotice(null);
    try {
      const { data } = await api.bulkCreateGroups({ department_id: Number(groupDept), codes });
      return data;
    } finally {
      setRefresh((value) => value + 1);
      setBusy(false);
    }
  };
  const deptOptions = departments.data.map((d) => (
    <option key={d.id} value={d.id}>
      {d.code} — {d.name}
    </option>
  ));
  const currentISU = auth?.user?.isu;
  const selectableUsers = users.data.items.filter((user) => user.isu !== currentISU);
  const allUsersOnPageSelected =
    selectableUsers.length > 0 && selectableUsers.every((user) => selectedUserIsus.has(user.isu));
  const exceedsBulkDeleteLimit =
    bulkDeleteLimit !== null && selectedUserIsus.size > bulkDeleteLimit;
  const updateUsersRole = (value: string) => {
    setUsersRole(value);
    setUsersPage(0);
    setSelectedUserIsus(new Set());
  };
  const updateUsersDept = (value: string) => {
    setUsersDept(value);
    setUsersGroup('');
    setUsersPage(0);
    setSelectedUserIsus(new Set());
  };
  const updateUsersGroup = (value: string) => {
    setUsersGroup(value);
    setUsersPage(0);
    setSelectedUserIsus(new Set());
  };
  const updateUsersSort = (value: string) => {
    setUsersSort(value);
    setUsersPage(0);
  };
  const resetUsersFilters = () => {
    setUsersRole('');
    setUsersDept('');
    setUsersGroup('');
    setUsersSort('last_name');
    setUsersPage(0);
    setSelectedUserIsus(new Set());
  };
  const toggleSelectAllUsers = (checked: boolean) => {
    setSelectedUserIsus((current) => {
      const next = new Set(current);
      selectableUsers.forEach((u) => (checked ? next.add(u.isu) : next.delete(u.isu)));
      return next;
    });
  };
  const toggleSelectUser = (isu: string, checked: boolean) => {
    setSelectedUserIsus((current) => {
      const next = new Set(current);
      if (checked) next.add(isu);
      else next.delete(isu);
      return next;
    });
  };
  const bulkDeleteSelectedUsers = async () => {
    const isus = Array.from(selectedUserIsus);
    if (!bulkDeleteLimit || !isus.length || exceedsBulkDeleteLimit || users.loading || busy) return;
    if (!confirm(`Удалить ${isus.length} ${pluralizeUsers(isus.length)}? Действие необратимо.`))
      return;
    setBusy(true);
    setNotice(null);
    try {
      const { data } = await api.bulkDeleteUsers(isus);
      const deletedCount = data.deleted?.length || 0;
      const skipped = data.skipped || [];
      setSelectedUserIsus(new Set());
      setRefresh((v) => v + 1);
      if (skipped.length) {
        setNotice({
          text: `Удалено: ${deletedCount}. Пропущено: ${skipped
            .map((s) => `${s.isu} (${s.reason})`)
            .join(', ')}`,
          error: deletedCount === 0,
        });
      } else {
        setNotice({ text: `Удалено пользователей: ${deletedCount}`, error: false });
      }
    } catch (error) {
      setNotice({ text: apiError(error, 'Не удалось выполнить массовое удаление.'), error: true });
    } finally {
      setBusy(false);
    }
  };
  const groupDepartment = departments.data.find(
    (department) => String(department.id) === groupDept
  );
  const groupDepartmentField = (
    <label>
      Направление
      <select
        required
        value={groupDept}
        disabled={departments.loading || !!departments.error}
        onChange={(event) => setGroupDept(event.target.value)}
      >
        <option value="">Выберите направление</option>
        {deptOptions}
      </select>
    </label>
  );
  const openGroup = (group: Group) => {
    switchSection('groups');
    setBindDept(String(group.department_id ?? expandedDepartment ?? ''));
    setBindGroup(group.code);
    setBindIsu('');
  };
  const openGroupEditor = (group: Group, trigger: HTMLButtonElement) => {
    groupEditTrigger.current = trigger;
    setNotice(null);
    setGroupNeedsRefresh(false);
    setEditingGroup(group);
  };
  const saveGroup = (code: string, departmentID: number) => {
    const revision = editingGroup?.revision;
    if (!editingGroup || !revision || busy || groupNeedsRefresh) return;
    void run(async () => {
      try {
        const { data } = await api.updateGroup(editingGroup.code, {
          code,
          department_id: departmentID,
          expected_revision: revision,
        });
        if (bindGroup === editingGroup.code) {
          setBindDept(String(data.department_id ?? departmentID));
          setBindGroup(data.code);
        }
        setEditingGroup(null);
      } catch (error) {
        const errorCode = isAxiosError<{ code?: string }>(error)
          ? error.response?.data?.code
          : undefined;
        if (errorCode === 'group_changed' || errorCode === 'group_not_found')
          setGroupNeedsRefresh(true);
        throw error;
      }
    }, 'Изменения группы сохранены.');
  };
  const current = sections.find((s) => s.id === section)!;
  const isStudent = roles.includes('student');
  const selectedGroup = groups.data.find(({ code }) => code === bindGroup);

  if (!auth?.user || auth.user.role !== 'admin')
    return <div className="no-access">Нет доступа</div>;

  return (
    <div className="admin-page">
      <header className="admin-header">
        <div>
          <span className="admin-eyebrow">Управление системой</span>
          <h1>Администрирование</h1>
        </div>
        <span className="admin-account">{auth.user.name || auth.user.isu || auth.user.id}</span>
      </header>
      <div className="admin-layout">
        <nav className="admin-nav" aria-label="Разделы администрирования">
          {sections.map((s) => (
            <button
              key={s.id}
              type="button"
              disabled={busy}
              aria-current={section === s.id ? 'page' : undefined}
              onClick={() => switchSection(s.id)}
            >
              <span className="admin-nav-number">{s.icon}</span>
              <span>
                {s.title}
                <small>{s.description}</small>
              </span>
            </button>
          ))}
        </nav>
        <main className="admin-main">
          <div className="admin-section-heading">
            <div>
              <h2>{current.title}</h2>
              <p>{current.description}</p>
            </div>
            <button
              className="admin-btn"
              type="button"
              disabled={busy || editingSubjectId !== null}
              onClick={() => setRefresh((v) => v + 1)}
            >
              Обновить
            </button>
          </div>
          {notice && (
            <div
              className={`admin-notice ${notice.error ? 'error' : 'success'}`}
              role={notice.error ? 'alert' : 'status'}
            >
              {notice.text}
            </div>
          )}
          {departments.error && (
            <p className="admin-notice error" role="alert">
              Направления: {departments.error}
            </p>
          )}

          {section === 'users' && (
            <>
              <section className="admin-card">
                <h3>Новый пользователь</h3>
                <p className="admin-help">Учётная запись, роли и группа сохраняются за один шаг.</p>
                <form
                  onSubmit={(e) =>
                    submit(
                      e,
                      async () => {
                        await api.createUser({
                          ...userForm,
                          isu: userForm.isu.trim(),
                          name: userForm.name.trim(),
                          last_name: userForm.last_name.trim(),
                          roles,
                          ...(isStudent
                            ? { department_id: Number(userDept), group_code: userGroup }
                            : {}),
                        });
                        setUserForm({
                          isu: '',
                          name: '',
                          last_name: '',
                          patronymic: '',
                          password: '',
                        });
                        setUserGroup('');
                        setUserDept('');
                        setUsersPage(0);
                      },
                      'Пользователь создан. Роли и группа назначены.'
                    )
                  }
                >
                  <fieldset disabled={busy} className="admin-form-grid">
                    <label>
                      ИСУ
                      <input
                        required
                        inputMode="numeric"
                        value={userForm.isu}
                        onChange={(e) =>
                          setUserForm({ ...userForm, isu: e.target.value.replace(/\D/g, '') })
                        }
                      />
                    </label>
                    <label>
                      Фамилия
                      <input
                        required
                        maxLength={125}
                        value={userForm.last_name}
                        onChange={(e) => setUserForm({ ...userForm, last_name: e.target.value })}
                      />
                    </label>
                    <label>
                      Имя
                      <input
                        required
                        maxLength={125}
                        value={userForm.name}
                        onChange={(e) => setUserForm({ ...userForm, name: e.target.value })}
                      />
                    </label>
                    <label>
                      Отчество <span className="admin-optional">необязательно</span>
                      <input
                        maxLength={125}
                        value={userForm.patronymic}
                        onChange={(e) => setUserForm({ ...userForm, patronymic: e.target.value })}
                      />
                    </label>
                    <label>
                      Пароль
                      <input
                        required
                        type="password"
                        autoComplete="new-password"
                        value={userForm.password}
                        onChange={(e) => setUserForm({ ...userForm, password: e.target.value })}
                      />
                    </label>
                    <fieldset className="admin-roles">
                      <legend>Роли</legend>
                      {Object.entries(roleNames).map(([value, label]) => (
                        <label key={value}>
                          <input
                            type="checkbox"
                            checked={roles.includes(value)}
                            onChange={(e) => {
                              setRoles(
                                e.target.checked
                                  ? [...roles, value]
                                  : roles.filter((r) => r !== value)
                              );
                              if (value === 'student' && !e.target.checked) {
                                setUserDept('');
                                setUserGroup('');
                              }
                            }}
                          />
                          {label}
                        </label>
                      ))}
                    </fieldset>
                    {isStudent && (
                      <>
                        <label>
                          Направление
                          <select
                            required
                            disabled={departments.loading || !!departments.error}
                            value={userDept}
                            onChange={(e) => {
                              setUserDept(e.target.value);
                              setUserGroup('');
                            }}
                          >
                            <option value="">Выберите направление</option>
                            {deptOptions}
                          </select>
                        </label>
                        <label>
                          Группа
                          <select
                            required
                            value={userGroup}
                            disabled={!userDept || userGroups.loading || !!userGroups.error}
                            onChange={(e) => setUserGroup(e.target.value)}
                          >
                            <option value="">
                              {userGroups.loading ? 'Загрузка…' : 'Выберите группу'}
                            </option>
                            {userGroups.data.map((g) => (
                              <option key={g.code} value={g.code}>
                                {g.code}
                              </option>
                            ))}
                          </select>
                        </label>
                        {userGroups.error && (
                          <p role="alert" className="admin-notice error">
                            {userGroups.error}
                          </p>
                        )}
                        {userDept &&
                          !userGroups.loading &&
                          !userGroups.error &&
                          !userGroups.data.length && (
                            <p className="admin-help">
                              В этом направлении нет групп. Добавьте группу в разделе «Группы».
                            </p>
                          )}
                      </>
                    )}
                    <div className="admin-actions full">
                      <button
                        className="admin-btn primary"
                        disabled={
                          busy ||
                          !roles.length ||
                          (isStudent &&
                            (!userDept ||
                              !userGroup ||
                              userGroups.loading ||
                              !!userGroups.error ||
                              !userGroups.data.some((g) => g.code === userGroup)))
                        }
                        type="submit"
                      >
                        {busy ? 'Сохранение…' : 'Создать пользователя'}
                      </button>
                    </div>
                  </fieldset>
                </form>
              </section>
              <section
                className="admin-card admin-role-assignment"
                aria-labelledby="admin-role-assignment-heading"
                ref={roleAssignmentRef}
                tabIndex={-1}
              >
                <h3 id="admin-role-assignment-heading">Назначить роли</h3>
                <p className="admin-help">
                  Найдите пользователя по ИСУ или выберите его из списка.
                </p>
                <AdminRoleAssignment
                  key={roleSelection?.revision}
                  initialUser={roleSelection?.user}
                  roleNames={roleNames}
                  disabled={busy}
                  onBusyChange={setBusy}
                  onRolesChanged={() => setRefresh((value) => value + 1)}
                />
              </section>
              <section className="admin-card">
                <div className="admin-table-heading">
                  <h3>
                    Список пользователей{' '}
                    {usersTotal !== null && <span className="admin-count">{usersTotal}</span>}
                  </h3>
                </div>
                <div className="admin-users-filters">
                  <label>
                    Роль
                    <select value={usersRole} onChange={(e) => updateUsersRole(e.target.value)}>
                      <option value="">Все роли</option>
                      {Object.entries(roleNames).map(([v, title]) => (
                        <option key={v} value={v}>
                          {title}
                        </option>
                      ))}
                    </select>
                  </label>
                  {hasUsersFilters && (
                    <>
                      <label>
                        Направление
                        <select
                          value={usersDept}
                          disabled={departments.loading || !!departments.error}
                          onChange={(e) => updateUsersDept(e.target.value)}
                        >
                          <option value="">Все направления</option>
                          {deptOptions}
                        </select>
                      </label>
                      <label>
                        Группа
                        <select
                          value={usersGroup}
                          disabled={usersFilterGroups.loading || !!usersFilterGroups.error}
                          onChange={(e) => updateUsersGroup(e.target.value)}
                        >
                          <option value="">Все группы</option>
                          {usersFilterGroups.data.map((g) => (
                            <option key={g.code} value={g.code}>
                              {g.code}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Сортировка
                        <select value={usersSort} onChange={(e) => updateUsersSort(e.target.value)}>
                          {USERS_SORT_OPTIONS.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    </>
                  )}
                  {(usersRole || usersDept || usersGroup || usersSort !== 'last_name') && (
                    <button
                      type="button"
                      className="admin-btn small"
                      disabled={busy}
                      onClick={resetUsersFilters}
                    >
                      Сбросить фильтры
                    </button>
                  )}
                </div>
                {usersFilterGroups.error && (
                  <p role="alert" className="admin-notice error">
                    {usersFilterGroups.error}
                  </p>
                )}
                {!users.loading && !users.error && bulkDeleteLimit === null && (
                  <p className="admin-help">
                    Профили и массовое удаление станут доступны после обновления сервера.
                  </p>
                )}
                {bulkDeleteLimit !== null && selectedUserIsus.size > 0 && (
                  <div className="admin-bulk-bar">
                    <div>
                      <span>
                        Выбрано пользователей: {selectedUserIsus.size}. Лимит: {bulkDeleteLimit}.
                      </span>
                      {exceedsBulkDeleteLimit && (
                        <p className="admin-bulk-limit" role="status">
                          Снимите часть выделения, чтобы удалить выбранных.
                        </p>
                      )}
                    </div>
                    <div className="admin-actions">
                      <button
                        type="button"
                        className="admin-btn small"
                        disabled={busy}
                        onClick={() => setSelectedUserIsus(new Set())}
                      >
                        Снять выделение
                      </button>
                      <button
                        type="button"
                        className="admin-btn danger small"
                        disabled={busy || users.loading || exceedsBulkDeleteLimit}
                        onClick={bulkDeleteSelectedUsers}
                      >
                        Удалить выбранных
                      </button>
                    </div>
                  </div>
                )}
                <LoadState
                  loading={users.loading}
                  error={users.error}
                  empty={!users.loading && !users.error && !users.data.items.length}
                />
                {!users.loading && !users.error && users.data.items.length > 0 && (
                  <div className="admin-table-scroll">
                    <table className="admin-table">
                      <thead>
                        <tr>
                          {bulkDeleteLimit !== null && (
                            <th className="admin-checkbox-col">
                              <input
                                type="checkbox"
                                aria-label="Выбрать всех доступных для удаления пользователей на странице"
                                checked={allUsersOnPageSelected}
                                disabled={busy || selectableUsers.length === 0}
                                onChange={(e) => toggleSelectAllUsers(e.target.checked)}
                              />
                            </th>
                          )}
                          <th>Пользователь</th>
                          <th>ИСУ</th>
                          <th>Группа</th>
                          <th>Роли</th>
                          <th>
                            <span className="admin-sr-only">Действия</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {users.data.items.map((u) => (
                          <tr key={u.isu}>
                            {bulkDeleteLimit !== null && (
                              <td className="admin-checkbox-col">
                                <input
                                  type="checkbox"
                                  aria-label={`Выбрать пользователя ${u.last_name} ${u.first_name} (${u.isu})`}
                                  checked={selectedUserIsus.has(u.isu)}
                                  disabled={busy || u.isu === currentISU}
                                  onChange={(e) => toggleSelectUser(u.isu, e.target.checked)}
                                />
                              </td>
                            )}
                            <td>
                              {bulkDeleteLimit !== null ? (
                                <Link
                                  className="admin-profile-link"
                                  to={`/admin/users/profile?isu=${encodeURIComponent(u.isu)}`}
                                >
                                  {u.last_name} {u.first_name} {u.patronymic || ''}
                                </Link>
                              ) : (
                                <>
                                  {u.last_name} {u.first_name} {u.patronymic || ''}
                                </>
                              )}
                            </td>
                            <td className="admin-code">{u.isu}</td>
                            <td className="admin-code">{u.group_code || '—'}</td>
                            <td>
                              <div className="admin-badges">
                                {(u.roles || []).map((role) => (
                                  <span key={role} className={`admin-badge ${role}`}>
                                    {roleNames[role] || role}
                                  </span>
                                ))}
                              </div>
                            </td>
                            <td>
                              <div className="admin-actions">
                                <button
                                  disabled={busy}
                                  className="admin-btn small"
                                  type="button"
                                  aria-label={`Назначить роли пользователю ${u.last_name} ${u.first_name} (${u.isu})`}
                                  onClick={() => {
                                    setRoleSelection((selection) => ({
                                      user: u,
                                      revision: (selection?.revision ?? 0) + 1,
                                    }));
                                    roleAssignmentRef.current?.focus({ preventScroll: true });
                                    roleAssignmentRef.current?.scrollIntoView({ block: 'start' });
                                  }}
                                >
                                  Назначить роли
                                </button>
                                <button
                                  disabled={
                                    busy ||
                                    u.isu === currentISU ||
                                    (bulkDeleteLimit === null && u.roles.includes('admin'))
                                  }
                                  className="admin-btn danger small"
                                  type="button"
                                  onClick={() => {
                                    if (
                                      confirm(
                                        `Удалить пользователя ${u.last_name} ${u.first_name} (${u.isu})?`
                                      )
                                    )
                                      void run(async () => {
                                        await api.deleteUser(u.isu);
                                        setSelectedUserIsus((current) => {
                                          const next = new Set(current);
                                          next.delete(u.isu);
                                          return next;
                                        });
                                      }, 'Пользователь удалён');
                                  }}
                                >
                                  Удалить
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="admin-pagination">
                  {!users.loading && !users.error && usersTotal !== null && (
                    <span>
                      {users.data.items.length === 0
                        ? 'Нет записей'
                        : `${usersPage * USERS_PAGE_SIZE + 1}–${usersPage * USERS_PAGE_SIZE + users.data.items.length} из ${usersTotal}`}
                    </span>
                  )}
                  <button
                    className="admin-btn small"
                    disabled={!usersPage || users.loading || busy}
                    onClick={() => setUsersPage((p) => p - 1)}
                  >
                    Назад
                  </button>
                  <span>Страница {usersPage + 1}</span>
                  <button
                    className="admin-btn small"
                    disabled={users.loading || busy || !!users.error || !users.data.hasNext}
                    onClick={() => setUsersPage((p) => p + 1)}
                  >
                    Далее
                  </button>
                </div>
              </section>
            </>
          )}

          {editingGroup && (section === 'departments' || section === 'groups') && (
            <AdminGroupEditor
              key={editingGroup.code}
              group={editingGroup}
              departments={departments.data}
              busy={busy || departments.loading}
              needsRefresh={groupNeedsRefresh}
              onSave={saveGroup}
              onCancel={() => {
                setEditingGroup(null);
                setNotice(null);
                groupEditTrigger.current?.focus();
              }}
              onRefresh={() => {
                if (bindGroup === editingGroup.code) {
                  setBindGroup('');
                  setBindIsu('');
                }
                setEditingGroup(null);
                setNotice(null);
                setRefresh((value) => value + 1);
              }}
            />
          )}

          {section === 'departments' && (
            <>
              <section className="admin-card">
                <h3>{editingDept === null ? 'Новое направление' : 'Редактирование направления'}</h3>
                {editingDept !== null && (
                  <p className="admin-help">
                    При смене кода группы и студенты сохранят связь с направлением.
                  </p>
                )}
                <form
                  onSubmit={(e) =>
                    submit(
                      e,
                      async () => {
                        const payload = {
                          code: deptForm.code.trim(),
                          name: deptForm.name.trim(),
                          alias: deptForm.alias.trim(),
                        };
                        if (editingDept === null)
                          await api.createDepartment({
                            ...payload,
                            alias: payload.alias || undefined,
                          });
                        else
                          await api.updateDepartment(editingDept, {
                            ...payload,
                            alias: payload.alias || null,
                          });
                        resetDept();
                      },
                      editingDept === null ? 'Направление создано' : 'Направление обновлено'
                    )
                  }
                >
                  <fieldset disabled={busy} className="admin-form-grid">
                    <label>
                      Код
                      <input
                        ref={deptCodeRef}
                        required
                        maxLength={125}
                        value={deptForm.code}
                        onChange={(e) => setDeptForm({ ...deptForm, code: e.target.value })}
                        placeholder="09.03.01"
                      />
                    </label>
                    <label>
                      Название
                      <input
                        required
                        maxLength={125}
                        value={deptForm.name}
                        onChange={(e) => setDeptForm({ ...deptForm, name: e.target.value })}
                      />
                    </label>
                    <label>
                      Псевдоним <span className="admin-optional">необязательно</span>
                      <input
                        maxLength={125}
                        value={deptForm.alias}
                        onChange={(e) => setDeptForm({ ...deptForm, alias: e.target.value })}
                        placeholder="ИВТ"
                      />
                    </label>
                    <div className="admin-actions full">
                      <button className="admin-btn primary" type="submit">
                        {editingDept === null ? 'Создать направление' : 'Сохранить изменения'}
                      </button>
                      {editingDept !== null && (
                        <button className="admin-btn" type="button" onClick={resetDept}>
                          Отменить
                        </button>
                      )}
                    </div>
                  </fieldset>
                </form>
              </section>
              <section className="admin-card">
                <h3>
                  Все направления <span className="admin-count">{departments.data.length}</span>
                </h3>
                <LoadState {...departments} empty={!departments.data.length} />
                {!departments.loading && !departments.error && departments.data.length > 0 && (
                  <ul className="admin-department-list">
                    {departments.data.map((department) => {
                      const expanded = expandedDepartment === department.id;
                      const groupsID = `department-groups-${department.id}`;
                      return (
                        <li key={department.id} className="admin-department-item">
                          <div className="admin-department-summary">
                            <div className="admin-department-label">
                              <h4>{department.name}</h4>
                              <span className="admin-code">{department.code}</span>
                              {department.alias && <span>{department.alias}</span>}
                            </div>
                            <div className="admin-actions">
                              <button
                                className="admin-btn small admin-department-toggle"
                                disabled={busy}
                                type="button"
                                aria-label={`Группы направления ${department.name}`}
                                aria-expanded={expanded}
                                aria-controls={groupsID}
                                onClick={() =>
                                  setExpandedDepartment(expanded ? null : department.id)
                                }
                              >
                                Группы
                              </button>
                              <button
                                className="admin-btn small"
                                disabled={busy}
                                type="button"
                                aria-label={`Изменить направление ${department.name}`}
                                onClick={() => {
                                  setEditingDept(department.id);
                                  const { code, name, alias } = department;
                                  setDeptForm({ code, name, alias: alias || '' });
                                  deptCodeRef.current?.scrollIntoView({ block: 'center' });
                                }}
                              >
                                Изменить
                              </button>
                              <button
                                className="admin-btn danger small"
                                disabled={busy}
                                type="button"
                                aria-label={`Удалить направление ${department.name}`}
                                onClick={() => {
                                  if (
                                    confirm(
                                      `Удалить направление «${department.code} — ${department.name}»?`
                                    )
                                  )
                                    void run(async () => {
                                      await api.deleteDepartment(department.id);
                                      if (editingDept === department.id) resetDept();
                                    }, 'Направление удалено');
                                }}
                              >
                                Удалить
                              </button>
                            </div>
                          </div>
                          <div id={groupsID} className="admin-department-groups" hidden={!expanded}>
                            {expanded && (
                              <DepartmentGroups
                                department={department}
                                refresh={refresh}
                                busy={busy}
                                onEdit={openGroupEditor}
                                onOpen={openGroup}
                              />
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </>
          )}

          {section === 'groups' && (
            <>
              <section className="admin-card">
                <div className="admin-group-heading">
                  <h3>Создание групп</h3>
                  <div
                    className="admin-group-modes"
                    role="group"
                    aria-label="Способ создания групп"
                  >
                    <button
                      type="button"
                      aria-pressed={groupMode === 'single'}
                      disabled={busy}
                      onClick={() => setGroupMode('single')}
                    >
                      Одна группа
                    </button>
                    <button
                      type="button"
                      aria-pressed={groupMode === 'bulk'}
                      disabled={busy}
                      onClick={() => {
                        setGroupMode('bulk');
                        setNotice(null);
                      }}
                    >
                      Списком
                    </button>
                  </div>
                </div>
                {groupMode === 'single' && (
                  <form
                    onSubmit={(e) =>
                      submit(
                        e,
                        async () => {
                          await api.createGroup({
                            code: groupCode.trim(),
                            department_id: Number(groupDept),
                          });
                          setGroupCode('');
                        },
                        'Группа создана'
                      )
                    }
                  >
                    <fieldset disabled={busy} className="admin-form-grid">
                      {groupDepartmentField}
                      <label>
                        Код группы
                        <input
                          required
                          maxLength={25}
                          value={groupCode}
                          onChange={(e) => setGroupCode(e.target.value)}
                          placeholder="P3215"
                        />
                      </label>
                      <div className="admin-actions full">
                        <button type="submit" className="admin-btn primary" disabled={!groupDept}>
                          Создать группу
                        </button>
                      </div>
                    </fieldset>
                  </form>
                )}
                <AdminBulkGroupForm
                  hidden={groupMode !== 'bulk'}
                  busy={busy}
                  department={groupDepartmentField}
                  departmentName={
                    groupDepartment && groupDepartment.code + ' — ' + groupDepartment.name
                  }
                  onCreate={createGroups}
                />
              </section>
              <section className="admin-card">
                <h3>Состав группы</h3>
                <div className="admin-form-grid">
                  <label>
                    Направление
                    <select
                      value={bindDept}
                      disabled={busy || departments.loading || !!departments.error}
                      onChange={(e) => {
                        setBindDept(e.target.value);
                        setBindGroup('');
                      }}
                    >
                      <option value="">Выберите направление</option>
                      {deptOptions}
                    </select>
                  </label>
                  <label>
                    Группа
                    <select
                      value={bindGroup}
                      disabled={busy || !bindDept || groups.loading || !!groups.error}
                      onChange={(e) => setBindGroup(e.target.value)}
                    >
                      <option value="">Выберите группу</option>
                      {groups.data.map((g) => (
                        <option key={g.code} value={g.code}>
                          {g.code}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {groups.error && (
                  <p role="alert" className="admin-notice error">
                    {groups.error}
                  </p>
                )}
                {bindDept && !groups.loading && !groups.error && !groups.data.length && (
                  <p className="admin-help">В этом направлении пока нет групп.</p>
                )}
                {bindGroup && (
                  <>
                    <div className="admin-table-heading">
                      <h4>Группа {bindGroup}</h4>
                      <div className="admin-actions">
                        <button
                          type="button"
                          className="admin-btn small"
                          disabled={busy || !selectedGroup}
                          onClick={(event) => {
                            if (selectedGroup) openGroupEditor(selectedGroup, event.currentTarget);
                          }}
                        >
                          Изменить группу
                        </button>
                        <button
                          className="admin-btn danger small"
                          disabled={busy}
                          type="button"
                          onClick={() => {
                            if (confirm(`Удалить группу «${bindGroup}»?`))
                              void run(async () => {
                                await api.deleteGroup(bindGroup);
                                if (editingGroup?.code === bindGroup) setEditingGroup(null);
                                setBindGroup('');
                              }, 'Группа удалена');
                          }}
                        >
                          Удалить группу
                        </button>
                      </div>
                    </div>
                    <form
                      onSubmit={(e) =>
                        submit(
                          e,
                          async () => {
                            await api.setStudentGroup(bindIsu, {
                              user_id: bindIsu,
                              group_code: bindGroup,
                            });
                            setBindIsu('');
                          },
                          'Студент добавлен в группу'
                        )
                      }
                    >
                      <fieldset className="admin-inline-form" disabled={busy}>
                        <label>
                          ИСУ студента
                          <input
                            required
                            inputMode="numeric"
                            value={bindIsu}
                            onChange={(e) => setBindIsu(e.target.value.replace(/\D/g, ''))}
                          />
                        </label>
                        <button type="submit" className="admin-btn primary">
                          Добавить в группу
                        </button>
                      </fieldset>
                    </form>
                    <LoadState {...students} empty={!students.data.length} />
                    {!students.loading && !students.error && students.data.length > 0 && (
                      <div className="admin-table-scroll">
                        <table className="admin-table">
                          <thead>
                            <tr>
                              <th>ИСУ студента</th>
                              <th>Действия</th>
                            </tr>
                          </thead>
                          <tbody>
                            {students.data.map((isu) => (
                              <tr key={isu}>
                                <td className="admin-code">{isu}</td>
                                <td>
                                  <button
                                    className="admin-btn danger small"
                                    disabled={busy}
                                    type="button"
                                    onClick={() => {
                                      if (confirm(`Убрать студента ${isu} из группы ${bindGroup}?`))
                                        void run(
                                          () => api.removeStudentGroup(isu),
                                          'Студент убран из группы'
                                        );
                                    }}
                                  >
                                    Убрать из группы
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                )}
              </section>
            </>
          )}

          {section === 'subjects' && (
            <>
              <section className="admin-card">
                <h3>Новый предмет</h3>
                <form
                  onSubmit={(e) =>
                    submit(
                      e,
                      async () => {
                        await api.createSubject({ name: subjectName.trim() });
                        setSubjectName('');
                      },
                      'Предмет создан'
                    )
                  }
                >
                  <fieldset
                    className="admin-inline-form"
                    disabled={busy || editingSubjectId !== null}
                  >
                    <label>
                      Название предмета
                      <input
                        required
                        maxLength={125}
                        value={subjectName}
                        onChange={(e) => setSubjectName(e.target.value)}
                      />
                    </label>
                    <button className="admin-btn primary" type="submit">
                      Создать предмет
                    </button>
                  </fieldset>
                </form>
              </section>
              <section className="admin-card">
                <h3>
                  Все предметы <span className="admin-count">{subjects.data.length}</span>
                </h3>
                <LoadState {...subjects} empty={!subjects.data.length} />
                {!subjects.loading && !subjects.error && subjects.data.length > 0 && (
                  <div className="admin-table-scroll">
                    <table className="admin-table admin-subject-table">
                      <thead>
                        <tr>
                          <th>Название</th>
                          <th>Действия</th>
                        </tr>
                      </thead>
                      <tbody>
                        {subjects.data.map((subject) => (
                          <AdminSubjectRow
                            key={subject.id}
                            subject={subject}
                            editing={editingSubjectId === subject.id}
                            actionsDisabled={busy || editingSubjectId !== null}
                            saving={busy}
                            onEdit={() => {
                              setNotice(null);
                              setEditingSubjectId(subject.id);
                            }}
                            onClose={() => setEditingSubjectId(null)}
                            onSave={renameSubject}
                            onDelete={() => {
                              if (confirm(`Удалить предмет «${subject.name}»?`))
                                void run(() => api.deleteSubject(subject.id), 'Предмет удалён');
                            }}
                          />
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          )}
        </main>
      </div>
    </div>
  );
}

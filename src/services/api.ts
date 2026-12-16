import { checkJournal, type LectureJournal } from '../utils/journal';
import axios, { type AxiosProgressEvent } from 'axios';
import type { TeacherReport, ReportLecture } from '../utils/teacherReport';
import { AuthTokenStorage } from './authToken';
import type {
  Department,
  Detection,
  Face,
  Group,
  Lecture,
  Practice,
  Subject,
  User,
} from '../types';

const API_BASE = (import.meta.env.VITE_API_BASE?.trim() || window.location.origin).replace(
  /\/$/,
  ''
);
const LOGIN_ENDPOINT = '/api/auth/login';
const AUTH_TIMEOUT_MS = 15_000;
const api = axios.create({ baseURL: API_BASE });

api.interceptors.request.use((cfg) => {
  const token = AuthTokenStorage.get();
  if (token && cfg.url !== LOGIN_ENDPOINT) cfg.headers.set('Authorization', `Bearer ${token}`);
  return cfg;
});

api.interceptors.response.use(
  (response) => response,
  (error: unknown) => {
    if (axios.isAxiosError(error) && error.response?.status === 401) {
      const token = AuthTokenStorage.get();
      if (!token || error.config?.headers.get('Authorization') !== `Bearer ${token}`) {
        return Promise.reject(error);
      }

      AuthTokenStorage.clear();
      const loginPath = `${import.meta.env.BASE_URL}login`;
      if (window.location.pathname.replace(/\/+$/, '') !== loginPath) {
        window.location.replace(loginPath);
      }
    }
    return Promise.reject(error);
  }
);

export const login = (isu: string, password: string, role: string) =>
  api.post<{ token?: string; access_token?: string }>(
    LOGIN_ENDPOINT,
    { isu, password, role },
    { timeout: AUTH_TIMEOUT_MS }
  );

export const changePassword = (oldPassword: string, newPassword: string) =>
  api.post<{ success: boolean }>('/api/auth/change-password', {
    old_password: oldPassword,
    new_password: newPassword,
  });

export const getMe = () =>
  api.get<{
    isu: string;
    role: string;
    first_name: string;
    last_name: string;
    patronymic?: string;
    group?: string;
    has_photos?: boolean;
  }>('/api/auth/me', { timeout: AUTH_TIMEOUT_MS });

export const register = (payload: {
  isu: string;
  first_name: string;
  last_name: string;
  patronymic?: string;
  password: string;
  group_code?: string;
  pd_consent_accepted: boolean;
}) => api.post<{ success: boolean }>('/api/auth/register', payload);

export type ConsentRecord = {
  type: string;
  doc_version: string;
  accepted_at: string;
  revoked_at?: string;
  active: boolean;
};

export const getConsents = () =>
  api.get<{ isu: string; consents: ConsentRecord[] }>('/api/user/consents');

export const giveBiometricConsent = () =>
  api.post<{ success: boolean }>('/api/user/consents/biometric');

export const revokeBiometricConsent = () =>
  api.delete<{ success: boolean }>('/api/user/consents/biometric');

export type ProfileFields = {
  first_name: string;
  last_name: string;
  patronymic?: string | null;
};

export const updateProfile = (payload: ProfileFields) =>
  api.put<ProfileFields & { isu: string }>('/api/user/me', payload);

export const uploadFace = (userId: string, fileBase64: string) =>
  api.post(`/users/${encodeURIComponent(userId)}/faces`, { fileBase64 });

export const createUser = (payload: {
  isu: string;
  name: string;
  last_name: string;
  patronymic: string;
  password: string;
  roles?: string[];
  department_id?: number;
  group_code?: string;
}) => api.post('/api/user/admin/create', payload);

export const getUserRoles = (isu: string) =>
  api.get<{ isu: string; roles: string[] | null }>('/api/user/roles', { params: { isu } });

export const addUserRoles = (isu: string, roles: string[]) =>
  api.post<{ isu: string; roles: string[] }>('/api/user/admin/roles', { isu, roles });

export type UserListItem = {
  isu: string;
  first_name: string;
  last_name: string;
  patronymic?: string;
  group_code?: string;
  roles: string[];
};

export type ListUsersParams = {
  limit?: number;
  offset?: number;
  role?: string;
  department_id?: number;
  group_code?: string;
  sort?: string;
};

type ListUsersResult = {
  users: UserListItem[];
  total?: number;
  bulk_delete_limit?: number;
};

export const listUsers = (params?: ListUsersParams) =>
  api.get<ListUsersResult>('/api/users', { params });

export type AdminUserProfile = UserListItem & { department_name?: string };

export const getAdminUserProfile = (isu: string, signal?: AbortSignal) =>
  api.get<AdminUserProfile>('/api/user/admin/profile', { params: { isu }, signal });

export const getUser = (userId: string) => api.get<User>(`/users/${encodeURIComponent(userId)}`);
export const deleteUser = (isu: string) => api.delete(`/api/users/${encodeURIComponent(isu)}`);

export type BulkDeleteUsersResult = {
  deleted: string[];
  skipped: { isu: string; reason: string }[];
};

export const bulkDeleteUsers = (isus: string[]) =>
  api.delete<BulkDeleteUsersResult>('/api/users', { data: { isus } });

export const listDepartments = (params?: { limit?: number; offset?: number }) =>
  api.get<{ departments: Department[]; has_more: boolean }>('/api/departments', { params });

export const getDepartmentByCode = (code: string) =>
  api.get<Department>(`/api/departments/code/${encodeURIComponent(code)}`);

export const getDepartmentById = (id: number) =>
  api.get<Department>(`/api/departments/${encodeURIComponent(String(id))}`);

export const listGroupsByDepartment = (departmentId: number) =>
  api.get<Group[]>(`/api/departments/${encodeURIComponent(String(departmentId))}/groups`);

export const getGroupByCode = (code: string) =>
  api.get<Group>(`/api/groups/${encodeURIComponent(code)}`);

export const listGroups = () => api.get('/groups');

export const createDepartment = (payload: { code: string; name: string; alias?: string }) =>
  api.post<{ id: number; code: string; name: string; alias?: string }>('/api/departments', payload);

export const updateDepartment = (
  id: number,
  payload: { code: string; name: string; alias: string | null }
) => api.put<Department>(`/api/departments/${encodeURIComponent(String(id))}`, payload);

export const deleteDepartment = (id: number) =>
  api.delete(`/api/departments/${encodeURIComponent(String(id))}`);

export const createGroup = (payload: { code: string; department_id: number }) =>
  api.post<{ code: string; department_id: number }>('/api/groups', payload);

export const updateGroup = (
  currentCode: string,
  payload: { code: string; department_id: number; expected_revision: number }
) => api.put<Group>(`/api/groups/${encodeURIComponent(currentCode)}`, payload);

export type BulkCreateGroupsResult = {
  created: Group[];
  skipped: { code: string; reason: string }[];
};

export const bulkCreateGroups = (payload: { department_id: number; codes: string[] }) =>
  api.post<BulkCreateGroupsResult>('/api/groups/bulk', payload);

export const deleteGroup = (code: string) => api.delete(`/api/groups/${encodeURIComponent(code)}`);

export const removeUserFromGroup = (groupId: string, isu: string) =>
  api.post(`/groups/${encodeURIComponent(groupId)}/removeUser`, { isu });

export const listGroupUsers = (groupId: string) =>
  api.get<{ users: User[] }>(`/groups/${encodeURIComponent(groupId)}/users`);

export const listLecturesByGroup = (code: string, from?: string, to?: string) =>
  api.get<Lecture[]>(`/api/groups/${encodeURIComponent(code)}/lectures`, {
    params: { from, to },
  });

export type LecturePayload = {
  date: string;
  group_ids: string[];
  subject_id: number;
  duration_minutes: number;
  room: string;
  camera: string;
};

export const createLecture = (payload: LecturePayload) =>
  api.post<Lecture>('/api/lectures', payload);

export const updateLecture = (id: number, payload: LecturePayload, expectedRevision: number) =>
  api.put<Lecture>(`/api/lectures/${id}`, { ...payload, expected_revision: expectedRevision });

export const deleteLecture = (id: number) => api.delete<void>(`/api/lectures/${id}`);

export const getLectureById = (id: number) =>
  api.get<Lecture>(`/api/lectures/${encodeURIComponent(String(id))}`);

export const listLecturesBySubject = (subjectId: number, from?: string, to?: string) =>
  api.get<Lecture[]>(`/api/subjects/${encodeURIComponent(String(subjectId))}/lectures`, {
    params: { from, to },
  });

export const listLecturesByTeacher = (
  isu: string,
  from?: string,
  to?: string,
  signal?: AbortSignal
) =>
  api.get<Lecture[]>(`/api/teachers/${encodeURIComponent(isu)}/lectures`, {
    params: { from, to },
    signal,
    timeout: 5_000,
  });

export const startLecture = async (
  lectureId?: string,
  body: Record<string, unknown> = { durable: true, auto_delete: false }
) => {
  const lid = lectureId ?? `lec-${Date.now()}`;
  return api.post(`/api/lectures/${encodeURIComponent(lid)}/start`, body);
};

export const endLecture = async (
  lectureId: string,
  body: Record<string, unknown> = { if_unused: false, if_empty: false }
) => {
  return api.post(`/api/lectures/${encodeURIComponent(lectureId)}/end`, body);
};

export const startLectureProcessing = () => api.post('/api/lecture/start');
export const stopLectureProcessing = () => api.post('/api/lecture/stop');

export const listPracticesByGroup = (code: string, from?: string, to?: string) =>
  api.get<Practice[]>(`/api/groups/${encodeURIComponent(code)}/practices`, {
    params: { from, to },
  });

export const getPracticeById = (id: number) =>
  api.get<Practice>(`/api/practices/${encodeURIComponent(String(id))}`);

export const listPracticesBySubject = (subjectId: number, from?: string, to?: string) =>
  api.get<Practice[]>(`/api/subjects/${encodeURIComponent(String(subjectId))}/practices`, {
    params: { from, to },
  });

export const listPracticesByTeacher = (isu: string, from?: string, to?: string) =>
  api.get<Practice[]>(`/api/teachers/${encodeURIComponent(isu)}/practices`, {
    params: { from, to },
  });

export const listStudentsByGroup = (code: string) =>
  api.get<{ user_ids: string[] }>(`/api/groups/${encodeURIComponent(code)}/students`);

export const getStudentGroup = (isu: string) =>
  api.get<{ group_code: string; user_id: string }>(
    `/api/students/${encodeURIComponent(isu)}/group`
  );

export const setStudentGroup = (isu: string, body: { group_code: string; user_id: string }) =>
  api.put<string>(`/api/students/${encodeURIComponent(isu)}/group`, body);

export const removeStudentGroup = (isu: string) =>
  api.delete<string>(`/api/students/${encodeURIComponent(isu)}/group`);

export const listSubjects = (params?: { limit?: number; offset?: number }) =>
  api.get<Subject[]>('/api/subjects', { params });

export const createSubject = (payload: { name: string }) =>
  api.post<Subject>('/api/subjects', payload);

export const updateSubject = (id: number, name: string) =>
  api.put<Subject>(`/api/subjects/${encodeURIComponent(String(id))}`, { name });

export const deleteSubject = (id: number) =>
  api.delete(`/api/subjects/${encodeURIComponent(String(id))}`);

export const getSubjectByName = (name: string) =>
  api.get<Subject>(`/api/subjects/by-name/${encodeURIComponent(name)}`);

export const getSubjectById = (id: number) =>
  api.get<Subject>(`/api/subjects/${encodeURIComponent(String(id))}`);

export const uploadFaces = (
  files: Partial<Record<'left' | 'right' | 'center', File>>,
  onUploadProgress?: (progressEvent: AxiosProgressEvent) => void
) => {
  const formData = new FormData();
  for (const [slot, file] of Object.entries(files)) {
    if (file) formData.append(`${slot}_face`, file);
  }
  return api.post('/api/user/upload/faces', formData, {
    headers: {
      Accept: 'application/json',
    },
    onUploadProgress,
    timeout: 165000,
  });
};

export const listFaces = (userIdOrIsu: string) =>
  api.get<Face[]>(`/users/${encodeURIComponent(userIdOrIsu)}/faces`);

export type FacesMeta = {
  max_photo_mib?: number;
  has_faces: boolean;
  updated_at?: string;
  slots?: Array<'left' | 'center' | 'right'>;
};

export const getMyFacesMeta = () => api.get<FacesMeta>('/api/user/faces/me/meta');

export const getMyFaceBlob = (slot: 'left' | 'center' | 'right') =>
  api.get<Blob>(`/api/user/faces/me/${slot}`, { responseType: 'blob' });

export const deleteFace = (userIdOrIsu: string, faceId: string) =>
  api.delete(`/users/${encodeURIComponent(userIdOrIsu)}/faces/${encodeURIComponent(faceId)}`);

export type AttendanceRecord = {
  isu: string;
  lectureId: string;
  status: 'present' | 'absent' | 'late';
  ts: string;
};

export const getMyAttendance = () => api.get<{ attended: number; total: number }>('/attendance/me');

export const markAttendance = (
  lectureId: string,
  isu: string,
  status: AttendanceRecord['status']
) => api.post(`/attendance/${encodeURIComponent(lectureId)}/mark`, { isu, status });

export const listAttendanceForLecture = (lectureId: string) =>
  api.get<AttendanceRecord[]>(`/attendance/lectures/${encodeURIComponent(lectureId)}`);

export const healthCheck = () => api.get('/api/health');

export const getVisitSubjects = (signal?: AbortSignal) =>
  api.get<{ isu: string; subjects: Array<{ id: number; name: string }> }>(
    '/api/visits/lectures/subjects',
    { signal, timeout: 15_000 }
  );

export const getVisitLecturesBySubject = (
  subjectId: number,
  params?: {
    date_from?: string;
    date_to?: string;
    order?: 'asc' | 'desc';
    page?: number;
    page_size?: number;
  },
  signal?: AbortSignal
) =>
  api.get<import('../types').StudentVisitPage>(
    `/api/visits/lectures/${encodeURIComponent(String(subjectId))}`,
    { params, signal, timeout: 15_000 }
  );

export const getTeacherSubjects = (signal?: AbortSignal) =>
  api.get<{ subjects: Array<{ id: number; name: string }>; teacher_isu: string }>(
    '/api/visits/teacher/subjects',
    { signal }
  );

type TeacherAssessment = Omit<ReportLecture, 'date' | 'groups' | 'lecture_id'>;
type AttendanceSnapshot = Pick<TeacherReport, 'gap_seconds' | 'server_now'>;

export const getTeacherLecturesBySubject = (
  subjectId: number,
  params?: {
    date_from?: string;
    date_to?: string;
    order?: 'asc' | 'desc';
    page?: number;
    page_size?: number;
  }
) =>
  api.get<
    AttendanceSnapshot & {
      items: Array<TeacherAssessment & { date: string; lecture_id: number }>;
      meta: { page: number; page_size: number; total: number };
      subject_id: number;
      teacher_isu: string;
    }
  >(`/api/visits/teacher/${encodeURIComponent(String(subjectId))}/lectures`, { params });

export const getLectureGroups = (lectureId: number) =>
  api.get<
    AttendanceSnapshot &
      TeacherAssessment & { groups: Array<{ group_code: string }>; lecture_id: number }
  >(`/api/visits/teacher/${encodeURIComponent(String(lectureId))}/groups`);

export async function getLectureJournal(lectureId: number, runId?: string, signal?: AbortSignal) {
  const result = await api.get<LectureJournal>(
    `/api/visits/teacher/lectures/${lectureId}/journal`,
    {
      params: runId === undefined ? undefined : { run_id: runId },
      signal,
      timeout: 8000,
    }
  );
  checkJournal(result.data, lectureId, runId);
  return result;
}

export async function getCompletedJournal(lectureId: number, runId: string, signal: AbortSignal) {
  const { data } = await getLectureJournal(lectureId, runId, signal);
  if (data.state !== 'completed' || !['final', 'incomplete'].includes(data.assessment)) {
    throw new Error('Сервер ещё не подтвердил итог журнала. Повторите выгрузку после завершения.');
  }
  return data;
}

export type RunObservation = {
  request_id?: string | null;
  lecture_id: number;
  run_id: string;
  observed_at: string;
  user: NonNullable<Detection['user']>;
  group: string | null;
};

export const getRunObservations = (lectureId: number, runId: string, signal?: AbortSignal) =>
  api.get<{
    lecture_id: number;
    run_id: string;
    state: 'running' | 'stopping' | 'completed' | 'interrupted';
    rejected_count?: number;
    observations: RunObservation[];
  }>(`/api/visits/teacher/lectures/${lectureId}/runs/${encodeURIComponent(runId)}/observations`, {
    signal,
    timeout: 5000,
  });

export const getLectureGroupStudents = (
  lectureId: number,
  groupCode: string,
  params?: { page?: number; page_size?: number }
) =>
  api.get<
    AttendanceSnapshot &
      TeacherAssessment & {
        group_code: string;
        items: Array<{
          isu: string;
          last_name: string;
          first_name: string;
          patronymic: string | null;
          present_us: number;
          detection_count: number;
          last_seen_at: string | null;
          present_seconds: number;
        }>;
        lecture_id: number;
        meta: { page: number; page_size: number; total: number };
      }
  >(
    `/api/visits/teacher/${encodeURIComponent(String(lectureId))}/${encodeURIComponent(groupCode)}/students`,
    { params }
  );

export const getTeacherReport = (
  subjectId: number,
  params: { date_from: string; date_to: string; gap_seconds?: number },
  signal?: AbortSignal
) =>
  api.get<TeacherReport>(`/api/visits/teacher/${encodeURIComponent(String(subjectId))}/report`, {
    params,
    signal,
  });

export default api;

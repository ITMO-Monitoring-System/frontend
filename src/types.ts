export type Role = 'student' | 'teacher' | 'admin';

export type Assessment = 'not_started' | 'provisional' | 'incomplete' | 'final';

export interface User {
  id: string;
  role: Role;
  groups?: string[];
  photos?: string[];
}

export interface Detection {
  group?: string | null;
  id?: string;
  name?: string;
  score?: number;
  bbox?: number[];
  user?: {
    isu: string;
    name?: string;
    last_name?: string;
    patronymic?: string;
  };
}

export interface FrameMessage {
  type: 'frame' | 'frame_with_boxes';
  imageBase64: string;
}

export interface DetectionsMessage {
  type: 'detections';
  detections: Detection[];
  ts?: string;
}

export type Department = {
  id: number
  code: string
  alias?: string
  name: string
}

export type Group = {
  code: string
  department_id?: number
  name?: string
  student_count: number
  revision?: number
}

export type Lecture = {
  subject_name: string
  group_ids: string[]
  department_ids: number[]
  department_codes: string[]
  status: 'scheduled' | 'running' | 'completed'
  date: string
  time_zone?: string
  duration_minutes: number
  room: string
  camera: string
  has_attendance: boolean
  revision: number
  id: number
  subject_id: number
  teacher_id: string
}

export const lectureStatus: Record<Lecture['status'], string> = {
  scheduled: 'Запланирована',
  running: 'Идёт',
  completed: 'Завершена',
}

export type Practice = {
  id: number
  date: string
  subject_id?: number
  teacher_id?: string
  group_ids?: string[]
}

export type Subject = {
  id: number
  name: string
}

export type Face = {
  id: string
  user_id?: string
  created_at?: string
}

export type WsMessage = FrameMessage | DetectionsMessage | {
  lecture_id: number
  run_id: string
  request_id?: string
  observed_at: string
  user: NonNullable<Detection['user']>
  group?: string | null
};

export type StudentVisit = {
  lecture_id: number
  date: string
  duration_minutes: number
  time_zone?: string
  state: 'scheduled' | 'running' | 'stopping' | 'completed' | 'interrupted'
  assessment: Assessment
  issues: string[]
  actual_duration_us: number | null
  present_us: number
  present_seconds: number
  detection_count: number
  last_seen_at: string | null
}

export type StudentVisitPage = {
  isu: string
  subject_id: number
  server_now: string
  gap_seconds: number
  items: StudentVisit[]
  meta: { page: number; page_size: number; total: number }
}

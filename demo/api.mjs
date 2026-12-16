import { setTimeout as wait } from 'node:timers/promises';
import {
  catalogItem,
  createLectures,
  fillStress,
  groups,
  inPeriod,
  journal,
  makeLecture,
  members,
  newRun,
  observation,
  officialGap,
  paginate,
  report,
  startTime,
  subjects,
  stressLecture,
  student,
  studentVisits,
} from './model.mjs';
import { tracks } from './scene.mjs';

export const prefix = /^\/sandbox\/([\da-f-]{36})(\/.*)$/;

async function readJson(request) {
  let data = '';
  for await (const chunk of request) data += chunk;
  return JSON.parse(data || '{}');
}

export function createApi({ clock = () => performance.now(), delay = wait } = {}) {
  const started = clock();
  let elapsed = 0;
  let offline = false;
  let waiting = false;
  let nextStudent = '';
  let failStop = false;
  let failJournal = false;
  let selected = 701;
  let nextId = 900;
  const lectures = createLectures();
  const sockets = new Set();
  const now = () =>
    new Date(startTime + clock() - started + elapsed).toISOString().replace('.000Z', 'Z');
  const get = (id) => lectures.find((item) => item.id === Number(id));
  const welcome = () => {
    const active = lectures.find((lecture) =>
      ['running', 'stopping'].includes(lecture.runs.at(-1)?.state)
    );
    const current = active ?? get(selected) ?? lectures[0];
    return {
      selected: current?.id,
      join: current?.runs.at(-1)?.state === 'running',
      offline,
      waiting,
      stress: !!get(804),
    };
  };

  function publish(entry) {
    if (offline || waiting) return;
    const message = JSON.stringify(entry);
    for (const ws of sockets) {
      if (ws.lectureId === entry.lecture_id && ws.readyState === 1) ws.send(message);
    }
  }

  function socket(ws, path, query) {
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    ws.on('error', () => ws.terminate());
    if (path === '/api/ws') {
      if (offline) return ws.close(4001, 'offline');
      ws.on('message', (data) => {
        let message;
        try {
          message = JSON.parse(data);
        } catch {
          return ws.close(1003);
        }
        ws.lectureId = null;
        if (message.action !== 'subscribe') return;
        const lecture = get(message.lecture_id);
        if (!lecture) return ws.close(1008);
        ws.lectureId = lecture.id;
        ws.send(
          JSON.stringify({
            type: 'subscribed',
            lecture_id: lecture.id,
            request_id: message.request_id,
            run_id: lecture.runs.at(-1)?.meta.run_id,
          })
        );
      });
    } else if (path === '/tracking/ws/stream') {
      const current = get(query.get('lecture_id'))?.runs.at(-1);
      if (current?.state !== 'running' || current.meta.run_id !== query.get('run_id'))
        return ws.close(1008);
      let sequence = 0;
      ws.on('message', (_, binary) => {
        if (!binary) return;
        sequence++;
        if (offline || current.state !== 'running') return;
        ws.send(
          JSON.stringify({
            type: 'faces',
            frame_wh: [1920, 1080],
            input_sequence: sequence,
            ts: sequence,
            tracks,
            faces: tracks.map((track) => track.bbox),
          })
        );
      });
    } else ws.close(1008, 'unknown local socket');
  }

  async function handle(request, response, path, query) {
    const reply = (value, status = 200) => {
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify(value));
    };
    const error = (text, status = 404) => reply({ message: text, error: text }, status);
    const method = request.method;
    const body = await readJson(request);
    if (method === 'GET') {
      if (path === '/demo') {
        if (query.get('scenario') === 'load' && !get(804)) {
          // A separate tab scenario, without an active example run from lecture 701.
          lectures.splice(0, 1, stressLecture(now()));
          selected = 804;
        }
        return reply(welcome());
      }
      if (path === '/api/user/consents') return reply({ isu: student, consents: [] });
      if (path === '/api/user/faces/me/meta') return reply({ has_faces: false, max_photo_mib: 5 });
      if (path === '/api/visits/lectures/subjects') return reply({ isu: student, subjects });
      const visits = path.match(/^\/api\/visits\/lectures\/(\d+)$/);
      if (visits) {
        const mode = nextStudent;
        nextStudent = '';
        const data = studentVisits(lectures, Number(visits[1]), now(), query);
        if (mode === 'slowStudent' || mode === 'failStudent') await delay(1200);
        if (mode === 'failStudent') return error('Не удалось получить посещения.', 503);
        if (mode === 'legacyStudent') {
          const { isu, subject_id, meta } = data;
          return reply({
            isu,
            subject_id,
            meta,
            items: data.items.map(({ date, lecture_id, present_seconds }) => ({
              date,
              lecture_id,
              present_seconds,
            })),
          });
        }
        return reply(data);
      }
      if (path === '/api/teachers/990001/lectures')
        return reply(lectures.filter((lecture) => inPeriod(lecture, query)).map(catalogItem));
      if (path === '/api/visits/teacher/subjects')
        return reply({ subjects, teacher_isu: '990001' });
      if (path === '/api/subjects') return reply(subjects);
      if (path === '/api/departments')
        return reply({
          departments: [{ id: 1, code: '01.03.02', name: 'Прикладная математика и информатика' }],
          has_more: false,
        });
      if (path === '/api/departments/1/groups') return reply(groups);
      const collection = path.match(
        /^\/api\/(visits\/teacher|subjects)\/(\d+)\/(report|lectures)$/
      );
      if (collection) {
        const list = lectures.filter((lecture) => lecture.subject_id === Number(collection[2]));
        if (collection[1] === 'subjects' && collection[3] === 'lectures')
          return reply(list.map(catalogItem));
        if (collection[1] === 'visits/teacher') {
          if (collection[3] === 'report') {
            const custom = query.get('gap_seconds');
            if (
              custom !== null &&
              (!/^\d+$/.test(custom) || Number(custom) < 5 || Number(custom) > officialGap)
            ) {
              return error('Разрыв должен быть целым числом от 5 до 900 секунд.', 400);
            }
            const result = report(list, now(), query);
            if (result.items.length > 50_000) return error('Слишком много данных для отчёта.', 413);
            return reply(result);
          }
          const current = now();
          const response = report(
            list,
            current,
            new URLSearchParams([...query].filter(([key]) => key !== 'gap_seconds'))
          );
          return reply({
            ...paginate(response.lectures, query),
            subject_id: Number(collection[2]),
            teacher_isu: '990001',
            server_now: current,
            gap_seconds: officialGap,
          });
        }
      }
      const group = path.match(/^\/api\/visits\/teacher\/(\d+)\/([^/]+)\/students$/);
      if (group) {
        const lecture = get(group[1]);
        if (!lecture) return error('Лекция не найдена.');
        const group_code = decodeURIComponent(group[2]);
        const { items, ...meta } = journal(lecture, now());
        return reply({
          ...meta,
          group_code,
          ...paginate(
            items.filter((row) => row.group_code === group_code),
            query
          ),
        });
      }
      const history = path.match(
        /^\/api\/visits\/teacher\/lectures\/(\d+)\/(?:journal|runs\/([^/]+)\/observations)$/
      );
      if (history) {
        const lecture = get(history[1]);
        if (!lecture) return error('Лекция не найдена.');
        const id = history[2] ?? query.get('run_id');
        const run = lecture.runs.find((item) => item.meta.run_id === id);
        if (id !== null && !run) return error('Запуск не найден.');
        if (history[2])
          return reply({
            lecture_id: lecture.id,
            run_id: id,
            state: run.state === 'stopping' ? 'running' : run.state,
            observations: run.observations,
            rejected_count: run.rejected,
          });
        if (failJournal) {
          failJournal = false;
          return error('Журнал временно недоступен. Повторите запрос.', 503);
        }
        // The slow lecture makes it possible to test switching to another lecture in flight.
        if (lecture.id === 702) await delay(2800);
        return reply(journal(lecture, now(), run));
      }
    }

    const tracking = path.match(/^\/tracking\/api\/lectures\/(\d+)\/(start|end|run-state)$/);
    if (tracking) {
      const lecture = get(tracking[1]);
      if (!lecture) return error('Лекция не найдена.');
      const current = lecture.runs.at(-1);
      selected = lecture.id;
      if (method === 'GET' && tracking[2] === 'run-state') {
        // Historical interrupted runs are available in the journal, with no pending stop on the camera side.
        const tracked = current?.state === 'interrupted' ? null : current;
        return reply({
          lecture_id: selected,
          run_id: tracked?.meta.run_id ?? null,
          state: tracked?.state ?? 'none',
          cleanup_pending: false,
          can_resume: tracked?.state === 'running',
        });
      }
      if (method === 'POST' && tracking[2] === 'start') {
        const join = current?.state === 'running';
        if (
          current?.state === 'stopping' ||
          body.expected_run_id !== (join ? current.meta.run_id : null)
        ) {
          return error('Состояние запуска изменилось.', 409);
        }
        if (!join) lecture.runs.push(newRun(now()));
        return reply({ lecture_id: lecture.id, run_id: lecture.runs.at(-1).meta.run_id, ok: true });
      }
      if (method === 'POST' && tracking[2] === 'end') {
        if (!current || body.run_id !== current.meta.run_id) return error('Запуск изменился.', 409);
        current.meta.drain_requested_at ??= now();
        if (current.state !== 'completed') {
          current.state = 'stopping';
          if (failStop) {
            failStop = false;
            return error('Не удалось подтвердить остановку. Повторите её.', 503);
          }
          await delay(800);
          current.state = 'completed';
        }
        return reply({ lecture_id: lecture.id, run_id: body.run_id, ok: true });
      }
    }

    if (method === 'POST' && path === '/demo') {
      switch (body.action) {
        case 'slowStudent':
        case 'failStudent':
        case 'legacyStudent':
          nextStudent = body.action;
          break;
        case 'advance':
          elapsed += 76_000;
          break;
        case 'disconnect':
          offline = true;
          for (const ws of sockets) if (ws.lectureId) ws.close(4001, 'offline');
          break;
        case 'restore':
          waiting = false;
          offline = false;
          failJournal = false;
          break;
        case 'failJournal':
          failJournal = true;
          break;
        case 'failStop':
          failStop = true;
          break;
        case 'bulk': {
          const lecture = get(selected);
          const run = lecture?.runs.at(-1);
          if (
            selected !== 804 ||
            run?.state !== 'running' ||
            run.observations.length ||
            lecture.runs.length !== 1
          ) {
            return error('Сначала откройте сценарий «100 студентов».', 409);
          }
          const events = fillStress(lecture);
          for (const [index, entry] of events.entries()) {
            publish(entry);
            if (index % 100 === 0) publish(entry);
          }
          return reply({ ...welcome(), count: events.length, duplicates: events.length / 100 });
        }
        case 'pause':
        case 'miss':
        case 'observe': {
          const lecture = get(selected);
          const run = lecture?.runs.at(-1);
          if (run?.state !== 'running') return error('Сначала запустите лекцию.', 409);
          const people = members(lecture);
          const seen = new Set(run.observations.map((row) => row.user.isu));
          const person =
            people.find((row) => !seen.has(row.isu)) ??
            people[run.observations.length % people.length];
          if (body.action === 'pause') {
            waiting = true;
            elapsed += 301_000;
          }
          const mark = observation(lecture, run, person?.isu ?? '009999', now());
          run.observations.push(mark);
          if (body.action !== 'miss') publish(mark);
          break;
        }
        default:
          return error('Неизвестный сценарий.');
      }
      return reply(welcome());
    }

    const editing = path.match(/^\/api\/lectures(?:\/(\d+))?$/);
    if (editing) {
      const lecture = get(editing[1]);
      if (method === 'GET' && lecture) return reply(catalogItem(lecture));
      if (method === 'DELETE' && lecture) {
        if (catalogItem(lecture).has_attendance || catalogItem(lecture).status === 'running')
          return error('Лекция уже проводилась.', 409);
        lectures.splice(lectures.indexOf(lecture), 1);
        return reply({});
      }
      if ((method === 'POST' && !editing[1]) || (method === 'PUT' && lecture)) {
        const update = makeLecture(
          lecture?.id ?? ++nextId,
          body.date,
          body.duration_minutes,
          body.group_ids,
          body.subject_id,
          body.room,
          body.camera
        );
        if (lecture) {
          if (
            lecture.revision !== body.expected_revision ||
            catalogItem(lecture).status === 'running'
          )
            return error('Лекция изменилась.', 409);
          Object.assign(lecture, update, {
            revision: lecture.revision + 1,
            runs: lecture.runs,
            unassigned: lecture.unassigned,
          });
        } else lectures.push(update);
        return reply(catalogItem(lecture ?? update));
      }
    }
    error('В локальном демо нет такого запроса.');
  }

  return { handle, socket, hasSockets: () => sockets.size > 0 };
}

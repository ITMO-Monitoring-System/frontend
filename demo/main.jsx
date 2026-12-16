import { createRoot } from 'react-dom/client';
import { useState, useEffect, useRef } from 'react';
import { AuthContext } from '../src/contexts/AuthContext';
import LectureView from '../src/components/LectureView';
import StudentProfile from '../src/components/StudentProfile';
import '../src/index.css';
import './demo.css';

const teacher = { id: '990001', isu: '990001', role: 'teacher', name: 'Виктор Егоров' };
const controls = globalThis.demoOrigins.api + '/demo';
const student = {
  id: '001001',
  isu: '001001',
  role: 'student',
  first_name: 'Вера',
  last_name: 'Андреева',
  patronymic: 'Олеговна',
  group: 'M3101',
};
const load = sessionStorage.getItem('lecture-demo-load') === 'yes';
sessionStorage.removeItem('lecture-demo-load');
const initial = await fetch(controls + (load ? '?scenario=load' : '')).then((response) =>
  response.json()
);

function reset(scenario) {
  sessionStorage.removeItem('lecture-demo-id');
  sessionStorage.removeItem('lecture-demo-role');
  if (scenario === 'load') sessionStorage.setItem('lecture-demo-load', 'yes');
  location.reload();
}

async function command(action) {
  const response = await fetch(controls, { method: 'POST', body: JSON.stringify({ action }) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message);
  return result;
}

function StudentDemo({ onTeacher }) {
  const [notice, setNotice] = useState('');
  async function simulate(action) {
    try {
      await command(action);
      const refresh = [...document.querySelectorAll('#student-visits button:enabled')].find(
        (item) => item.textContent === 'Обновить'
      );
      if (!refresh) return setNotice('Сценарий включён для следующего запроса.');
      refresh.click();
      setNotice(
        action === 'legacyStudent'
          ? 'Ответ старой версии. Нажмите «Обновить», чтобы вернуть текущие данные.'
          : 'Запрос задержан на 1,2 с. Смените предмет, чтобы проверить поздний ответ.'
      );
    } catch (reason) {
      setNotice(reason.message);
    }
  }
  return (
    <div className="demo-student">
      <header className="demo-header">
        <strong>Демо · вымышленные данные</strong>
        <button className="demo-role" onClick={onTeacher}>
          Преподаватель
        </button>
        <nav aria-label="Сценарии студента">
          <button onClick={() => simulate('slowStudent')}>Медленный ответ</button>
          <button onClick={() => simulate('failStudent')}>Поздняя ошибка</button>
          <button onClick={() => simulate('legacyStudent')}>Старый API</button>
        </nav>
        <button onClick={() => reset()}>Сбросить демо</button>
      </header>
      <div className="demo-help">
        <b>Андреева Вера · ИСУ 001001</b>
        <span>
          Физика №25 · 16 декабря 2026 года. За 15 декабря список пуст, лекцию не запускали.
        </span>
        {notice && <span role="status">{notice}</span>}
      </div>
      <div onClick={() => setNotice('')} onChange={() => setNotice('')}>
        <StudentProfile />
      </div>
    </div>
  );
}
const buttons = (labels) =>
  [
    ...document.querySelectorAll(
      '.lecture-workspace:not([hidden]) .lecture-actions button:enabled'
    ),
  ].find((button) => labels.includes(button.textContent.trim()));
const stopButton = () => buttons(['Остановить лекцию', 'Повторить остановку']);
const startButton = () => buttons(['Начать лекцию', 'Подключиться']);

// Use the normal teacher actions, including the server lookup, camera lifecycle and final read.
function TeacherDemo({ initial, onStudent }) {
  const [offline, setOffline] = useState(initial.offline || initial.waiting);
  const [message, setMessage] = useState('');
  const [available, setAvailable] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const menu = useRef(null);
  useEffect(() => {
    const catalog = document.querySelector('.lecture-catalog');
    const open = () => {
      const row = catalog.querySelector('[data-lecture-id="' + initial.selected + '"]');
      const action = row?.querySelector(initial.join ? 'button.primary' : 'button.catalog-open');
      if (!action) return;
      ready.disconnect();
      action.click();
    };
    const ready = new MutationObserver(open);
    ready.observe(catalog, { childList: true, subtree: true });
    open();
    const sync = () => {
      const stop = stopButton();
      const start = startButton();
      if (stop?.textContent.trim() === 'Повторить остановку') setAvailable('retry');
      else if (stop) setAvailable(start ? 'remote' : 'stop');
      else setAvailable(start ? 'start' : '');
    };
    const state = new MutationObserver(sync);
    const workspace = document.querySelector('.lecture-workspace');
    state.observe(workspace, { attributes: true, attributeFilter: ['hidden'] });
    state.observe(workspace.querySelector('.lecture-actions'), {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['disabled'],
    });
    sync();
    const dismiss = (event) => {
      if (!menu.current) return;
      if (!menu.current.contains(event.target) || event.key === 'Escape') menu.current.open = false;
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', dismiss);
    return () => {
      ready.disconnect();
      state.disconnect();
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', dismiss);
    };
  }, []);

  const act = async (action) => {
    setError('');
    setMessage('');
    menu.current.open = false;
    if (action === 'reset' || action === 'load') return reset(action);
    if (action === 'start') return startButton()?.click();
    if (action === 'stop') return stopButton()?.click();
    setBusy(true);
    try {
      const result = await command(action);
      setOffline(result.offline || result.waiting);
      if (action === 'bulk')
        setMessage('Отправлено 18 100 отметок в обратном порядке и 181 повтор.');
      if (action === 'miss') setMessage('Событие сохранено без WS. В журнале нажмите «Обновить».');
      if (action === 'pause')
        setMessage('Время сервера сдвинуто на 301 с. «Восстановить» вернёт пропущенную отметку.');
      if (action === 'failStop') stopButton()?.click();
      if (['restore', 'advance', 'failJournal'].includes(action))
        window.dispatchEvent(new Event('online'));
    } catch (reason) {
      setError(reason.message);
    } finally {
      setBusy(false);
    }
  };
  const button = (action, label, enabled = true) => (
    <button disabled={busy || !enabled} onClick={() => act(action)}>
      {label}
    </button>
  );
  const live = available === 'stop';
  const mark = button('observe', 'Новая отметка', live);
  return (
    <div
      onClick={(event) => {
        if (event.target.closest('.lecture-workspace button')) setMessage('');
      }}
    >
      <header className="demo-header">
        <strong>Демо · вымышленные данные</strong>
        <button className="demo-role" onClick={onStudent}>
          Студент
        </button>
        <nav aria-label="Управление демо">
          {mark}
          {button('advance', '+76 секунд', live || available === 'retry')}
          {offline
            ? button('restore', 'Восстановить')
            : button('disconnect', 'Потерять связь', live)}
          {button('stop', 'Остановить', live || available === 'retry' || available === 'remote')}
          {button('start', 'Новый запуск', available === 'start')}
          <details ref={menu}>
            <summary>Сценарии</summary>
            <div>
              {button('failJournal', 'Сбой журнала', !!available)}
              {button('failStop', 'Сбой остановки', live || available === 'remote')}
              {button('miss', 'Пропустить событие WS', live && !offline)}
              {button('pause', 'Пауза WS 301 с', live && !offline)}
              {button('load', '100 студентов')}
              {initial.stress && button('bulk', '18 100 отметок', live && !offline)}
              <span>В списке лекций</span>
              <p>Физика №25 · 54 отметки за 18 минут</p>
              <p>Физика 9 декабря · медленный ответ</p>
              <p>Физика 2 декабря · отклонённые отметки</p>
              <p>Физика 25 ноября · прерванный запуск</p>
              <p>Оптика 15 декабря · 240 студентов</p>
              <p>Оптика · Калининград · через полночь</p>
            </div>
          </details>
        </nav>
        {button('reset', 'Сбросить демо')}
        {error && <span role="alert">{error}</span>}
        {message && <span role="status">{message}</span>}
      </header>
      <LectureView
        previewControls={
          live && (
            <div className="demo-mark">
              {mark}
              <span>Демо · активный запуск</span>
            </div>
          )
        }
      />
    </div>
  );
}

function Demo() {
  const [asStudent, setStudent] = useState(
    sessionStorage.getItem('lecture-demo-role') === 'student'
  );
  const [current, setCurrent] = useState(initial);
  const switchRole = async () => {
    if (asStudent) setCurrent(await fetch(controls).then((response) => response.json()));
    sessionStorage.setItem('lecture-demo-role', asStudent ? 'teacher' : 'student');
    setStudent(!asStudent);
    window.scrollTo(0, 0);
  };
  return (
    <AuthContext.Provider value={{ user: asStudent ? student : teacher }}>
      {asStudent ? (
        <StudentDemo onTeacher={switchRole} />
      ) : (
        <TeacherDemo initial={current} onStudent={switchRole} />
      )}
    </AuthContext.Provider>
  );
}

createRoot(document.getElementById('root')).render(<Demo />);

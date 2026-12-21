import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { CameraStream, canQueueJpeg, JPEG_QUEUE_BUDGET, JPEG_SINGLE_FRAME_LIMIT } from '../src/services/cameraStream.ts'
import * as attendance from '../src/utils/attendance.ts'
import * as presence from '../src/utils/lecturePresence.ts'
import * as time from '../src/utils/lectureTime.ts'
import * as journal from '../src/utils/journal.ts'

// Execute the actual TSX components and their canvas effects with a deterministic
// hook/timer host. No camera, browser permissions or network is needed for these tests.
function renderComponent(file, extraModules = {}, props = {}, host = {}) {
  let now = 0, nextTimer = 1, cursor = 0, dirty = true, tree
  const slots = [], pendingEffects = [], timers = new Map(), strokes = []
  const context = {
    drawImage() { host.onDraw?.() },
    setTransform() {}, clearRect() { strokes.length = 0 },
    strokeRect(...box) { strokes.push(box) },
    measureText() { return { width: 10 } }, fillRect() {}, fillText() {},
  }
  const video = Object.assign(new EventTarget(), {
    srcObject: null, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
  })
  Object.assign(video, host.video)
  const canvas = {
    style: {}, width: 0, height: 0, getContext: () => context, toBlob: callback => host.toBlob?.(callback),
    getBoundingClientRect: () => host.canvasRect?.() ?? video.getBoundingClientRect(),
  }
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((x, i) => !Object.is(x, b[i]))
  const hooks = {
    useState(initial) {
      const i = cursor++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
      return [slots[i], value => {
        const next = typeof value === 'function' ? value(slots[i]) : value
        if (!Object.is(next, slots[i])) { slots[i] = next; dirty = true }
      }]
    },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial } },
    useCallback(callback, deps) {
      const i = cursor++
      if (!slots[i] || changed(slots[i].deps, deps)) slots[i] = { callback, deps }
      return slots[i].callback
    },
    useMemo(factory, deps) {
      const i = cursor++
      if (!slots[i] || changed(slots[i].deps, deps)) slots[i] = { value: factory(), deps }
      return slots[i].value
    },
    useEffect(effect, deps) {
      const i = cursor++
      if (!slots[i] || changed(slots[i].deps, deps)) {
        const previous = slots[i]
        slots[i] = { deps }
        pendingEffects.push(() => { previous?.cleanup?.(); slots[i].cleanup = effect() })
      }
    },
    useContext: () => host.auth ?? null,
    useImperativeHandle() {},
    forwardRef: render => props => render(props, null),
  }
  hooks.useLayoutEffect = hooks.useEffect
  const setTimeout = (callback, delay) => {
    const id = nextTimer++
    timers.set(id, { callback, at: now + delay })
    return id
  }
  const window = Object.assign(new EventTarget(), {
    location: { origin: 'https://example.test', protocol: 'https:', host: 'example.test' },
    devicePixelRatio: host.dpr ?? 1, setTimeout, clearTimeout: id => timers.delete(id),
    setInterval: setTimeout, clearInterval: id => timers.delete(id),
    scrollY: 0, scrollTo() {},
    requestAnimationFrame: callback => setTimeout(callback, host.animationFrameMs ?? 0),
    cancelAnimationFrame: id => timers.delete(id),
  })
  const modules = {
    react: hooks,
    '../utils/lecturePresence': presence,
    '../utils/attendance': attendance,
    '../utils/lectureTime': time,
    '../utils/journal': journal,
    './LectureJournalTable': { default: 'LectureJournalTable', __esModule: true },
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    axios: { create: () => ({ interceptors: { request: { use() {} } } }) },
    './CameraSender': { default: 'CameraSender', __esModule: true },
    ...extraModules,
  }
  if (file.endsWith('LectureView.tsx')) {
    // Unless a case supplies a journal, hold the roster request open so that the
    // assertions exercise the independent fallback for live, verified events.
    modules['../services/api'] = {
      getLectureJournal: () => new Promise(() => {}),
      getCompletedJournal: async (lecture_id, run_id) => ({
        lecture_id, run: { run_id }, state: 'completed', assessment: 'final', issues: [],
        actual_duration_us: 100_000_000, items: [], time_zone: 'Europe/Moscow',
      }),
      ...modules['../services/api'],
    }
    const source = readFileSync(new URL('../src/hooks/useLectureJournal.ts', import.meta.url), 'utf8')
    const hook = ts.transpileModule(source, { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    } }).outputText
    const exports = {}
    vm.runInNewContext(hook, {
      exports, require: name => modules[name], performance: { now: () => now }, window, AbortController,
    })
    modules['../hooks/useLectureJournal'] = exports
  }
  // Render the actual stateless workspace too, so refs and actions passed through
  // its slots remain visible to the deterministic camera/canvas test host.
  const workspaceExports = {}
  const workspaceSource = readFileSync(new URL('../src/components/LectureWorkspace.tsx', import.meta.url), 'utf8')
  const workspaceCompiled = ts.transpileModule(workspaceSource, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText
  vm.runInNewContext(workspaceCompiled, {
    exports: workspaceExports, require: name => modules[name] ?? {}, Date,
  })
  modules['./LectureWorkspace'] = workspaceExports
  const presentationComponents = new Set([
    workspaceExports.default, workspaceExports.LectureVideoPlaceholder,
  ])
  const source = readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll('import.meta.env', '({})')
  const compiled = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText
  const exports = {}
  vm.runInNewContext(compiled, {
    exports, require: name => modules[name] ?? {}, window, console, Date,
    performance: { now: () => now }, setTimeout, clearTimeout: window.clearTimeout,
    URLSearchParams, AbortController,
    document: Object.assign(new EventTarget(), { createElement: () => canvas }), HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
    WebSocket: host.WebSocket ?? { OPEN: 1 }, alert: host.alert ?? (() => {}),
    ResizeObserver: host.ResizeObserver,
  }, { filename: file })
  const nodes = []
  function visit(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (presentationComponents.has(node.type)) { visit(node.type(node.props)); return }
    nodes.push(node)
    if (node.type === 'video' && node.props.ref) node.props.ref.current = video
    if (node.type === 'canvas' && node.props.ref) node.props.ref.current = canvas
    if (node.type === 'CameraSender' && node.props.ref && host.sender) node.props.ref.current = host.sender
    visit(node.props?.children)
  }
  function renderOnly() {
    dirty = false; cursor = 0; nodes.length = 0
    tree = exports.default(props)
    visit(tree)
  }
  function flushEffects() { pendingEffects.splice(0).forEach(effect => effect()) }
  function flush() {
    for (let count = 0; dirty || pendingEffects.length; count++) {
      assert.ok(count < 30, 'render loop must settle')
      if (dirty) renderOnly()
      flushEffects()
    }
  }
  flush()
  return {
    strokes,
    canvas,
    online: () => window.dispatchEvent(new Event('online')),
    camera: () => nodes.find(node => node.type === 'CameraSender').props,
    find: predicate => nodes.find(predicate)?.props,
    flush, renderOnly, flushEffects,
    advanceWithoutTimers(ms) { now += ms },
    tick(ms) {
      const until = now + ms
      while (true) {
        const due = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        now = Math.max(now, due[1].at); timers.delete(due[0]); due[1].callback(); flush()
      }
      now = until
    },
    timerCount: () => timers.size,
    unmount() { slots.forEach(slot => slot?.cleanup?.()) },
  }
}

const snapshot = (url, state = 'none', run_id = null) => ({ data: {
  lecture_id: Number(url.split('/').at(-2)), run_id, state, can_resume: state === 'running',
  cleanup_pending: state === 'cleanup_pending',
} })

test('attendance reconnect and retrying a failed stop preserve observations for the same run', async t => {
  const sockets = [], reads = [], exports = [], lectureExports = [], alerts = [], stopRuns = []
  class EventsSocket {
    static OPEN = 1
    static CONNECTING = 0
    readyState = 0
    sent = []
    constructor() { sockets.push(this) }
    send(message) { this.sent.push(JSON.parse(message)) }
    open() { this.readyState = 1; this.onopen?.() }
    close() { this.readyState = 3; this.onclose?.() }
    message(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
    ack() {
      const { request_id, lecture_id } = this.sent.at(-1)
      this.message({ type: 'subscribed', request_id, lecture_id })
    }
  }
  const item = (run_id, isu, seconds) => ({
    lecture_id: 9, run_id, user: { isu, name: isu },
    observed_at: new Date(1700000000000 + seconds * 1000).toISOString(),
  })
  const reply = (run_id, observations, state = 'running') => ({ data: { lecture_id: 9, run_id, observations, state } })
  let run = runA
  let activeRun = null
  const view = renderComponent('../src/components/LectureView.tsx', {
    './TeacherLectureList': { default: 'TeacherLectureList', __esModule: true },
    '../services/api': {
      getRunObservations: (id, runId, signal) =>
        new Promise(resolve => reads.push({ id, runId, signal, resolve })),
    },
    '../utils/lectureStatusSync': { waitForLectureStatus: async () => true },
    '../utils/exportXlsx': {
      exportAttendanceToXlsx: rows => exports.push(JSON.parse(JSON.stringify(rows))),
      exportSessionsToXlsx: sessions => lectureExports.push([...sessions[9]]),
    },
    axios: {
      isAxiosError: () => false,
      create: () => ({ interceptors: { request: { use() {} } },
        get: async url => activeRun ? snapshot(url, 'running', activeRun) : snapshot(url),
        post: async (url, body) => {
          if (!url.endsWith('/end')) {
            activeRun = run
            return { data: { ok: true, lecture_id: 9, run_id: run } }
          }
          stopRuns.push(body.run_id)
          if (stopRuns.length === 1) throw new Error('Временная ошибка RabbitMQ')
          activeRun = null
          return { data: { archive_error: 'lecture_archive_stop_failed' } }
        } }),
    },
  }, {}, {
    WebSocket: EventsSocket, alert: message => alerts.push(message),
    sender: { prepare: async () => {}, start: async () => {}, stop() {}, isRunning: () => true },
  })
  t.after(() => view.unmount())
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); view.flush(); view.tick(0) }
  const choose = () => view.find(node => node.type === 'TeacherLectureList').onStart({ id: 9 }, { action: 'create' })
  const button = label => view.find(node => node.type === 'button' && node.props.children === label)
  const count = () => view.find(node => node.type === 'span' && node.props.className === 'badge').children
  choose()
  await settle()
  sockets[0].open()
  assert.equal(reads.length, 0)
  sockets[0].ack()
  reads[0].resolve(reply(runA, [item(runA, '101', 0)]))
  await settle()
  assert.equal(count(), 1)

  sockets[0].close()
  view.tick(2000)
  sockets[1].open()
  sockets[1].ack()
  sockets[1].message(item(runA, '101', 10))
  reads[1].resolve(reply(runA, [item(runA, '101', 0), item(runA, '101', 10), item(runA, '102', 4)]))
  await settle()
  assert.equal(count(), 2)

  view.camera().onStateChange('error')
  view.flush()
  await button('Подключить видео повторно').onClick()
  await settle()
  assert.equal(view.camera().getRunId(), runA)
  assert.equal(button('Подключить видео повторно'), undefined)

  await button('Остановить лекцию').onClick()
  await settle()
  assert.match(view.find(node => node.props.role === 'alert').children, /Временная ошибка RabbitMQ/)
  assert.equal(view.camera().getRunId(), runA)
  assert.equal(button('Подключить видео повторно'), undefined)
  await button('Повторить остановку').onClick()
  await settle()
  assert.deepEqual(stopRuns, [runA, runA])
  assert.match(view.find(node => node.props.role === 'alert').children, /архивацию лекции/)
  assert.equal(view.camera().getRunId(), null)
  assert.equal(reads[2].runId, runA)
  assert.equal(view.find(node => node.props.className === 'lecture-status').children[1].props.children, 'Завершается')
  assert.equal(button('Скачать .csv (сессия)').disabled, true)
  assert.equal(button('Скачать .csv (по лекциям)').disabled, true)
  await button('Скачать .csv (сессия)').onClick()
  await button('Скачать .csv (по лекциям)').onClick()
  assert.equal(reads.length, 3)
  assert.deepEqual(exports, [])
  reads[2].resolve(reply(runA, [item(runA, '101', 10)]))
  await settle()
  assert.equal(button('Скачать .csv (сессия)').disabled, true)
  view.tick(2000)
  assert.equal(reads[3].runId, runA)
  const completed = reply(runA, [
    item(runA, '101', 0), item(runA, '101', 10), item(runA, '102', 4), item(runA, '103', 15),
  ], 'completed')
  reads[3].resolve(completed)
  await settle()
  assert.equal(button('Скачать .csv (сессия)').disabled, false)
  assert.equal(count(), 3)
  const late = button('Скачать .csv (сессия)').onClick()
  reads[4].resolve(completed)
  await late
  assert.deepEqual(exports[0].map(row => [row.id, row.presentUs]), [['101', 10000000], ['102', 0], ['103', 0]])
  const byLectures = button('Скачать .csv (по лекциям)').onClick()
  reads[5].resolve(completed)
  await byLectures
  assert.deepEqual(lectureExports, [['101', '102', '103']])
  const obsoleteExport = button('Скачать .csv (сессия)').onClick()
  run = runB
  choose()
  await settle()
  reads[6].resolve(reply(runA, [item(runA, '104', 20)], 'completed'))
  await obsoleteExport
  await settle()
  assert.equal(count(), 0)
  assert.equal(exports.length, 1)
  assert.deepEqual(alerts, [])
})

test('leaving while preparing cancels the pending start and keeps new errors on the correct card', async t => {
  const alerts = []
  let rejectCamera
  const view = renderComponent('../src/components/LectureView.tsx', {
    './TeacherLectureList': { default: 'TeacherLectureList', __esModule: true },
    axios: {
      isAxiosError: () => false,
      create: () => ({ interceptors: { request: { use() {} } }, get: async url => snapshot(url) }),
    },
  }, {}, {
    sender: { prepare: () => new Promise((_, reject) => { rejectCamera = reject }), stop() {} },
    alert: message => alerts.push(message),
  })
  t.after(() => view.unmount())
  const catalog = () => view.find(node => node.type === 'TeacherLectureList')
  const status = () => view.find(node => node.props.className === 'lecture-status').children[1].props.children
  const back = () => { view.find(node => node.props.className === 'btn workspace-back').onClick(); view.flush() }

  catalog().onStart({ id: 8 }, { action: 'create' })
  await new Promise(resolve => setImmediate(resolve))
  view.flush()
  assert.equal(status(), 'Подключение')
  back()
  assert.equal(catalog().busy, false)
  assert.equal(catalog().activeId, null)
  catalog().onOpen({ id: 8 })
  rejectCamera(new Error('Нет камеры'))
  await new Promise(resolve => setImmediate(resolve))
  view.flush()
  assert.equal(status(), 'Ожидание')
  assert.deepEqual(alerts, [])
  // A failure in a new, explicit attempt still belongs to the current card.
  catalog().onStart({ id: 8 }, { action: 'create' })
  await new Promise(resolve => setImmediate(resolve))
  rejectCamera(new Error('Нет камеры'))
  await new Promise(resolve => setImmediate(resolve))
  view.flush()
  assert.equal(status(), 'Ошибка')
  assert.match(alerts[0], /Нет камеры/)
  back()
  assert.equal(catalog().busy, false)
  catalog().onOpen({ id: 9 })
  view.flush()
  assert.equal(status(), 'Ожидание')
})

test('attendance and a pending session CSV stay with their lecture across catalog navigation', async t => {
  const reads = [], exports = [], alerts = []
  let socket
  const view = renderComponent('../src/components/LectureView.tsx', {
    './TeacherLectureList': { default: 'TeacherLectureList', __esModule: true },
    '../services/api': {
      getRunObservations: (id, runId, signal) =>
        new Promise(resolve => reads.push({ id, runId, signal, resolve })),
    },
    '../utils/lectureStatusSync': { waitForLectureStatus: async () => true },
    '../utils/exportXlsx': {
      exportAttendanceToXlsx: rows => exports.push(Array.from(rows, row => row.id)),
    },
    axios: {
      isAxiosError: () => false,
      create: () => ({ interceptors: { request: { use() {} } },
        get: async url => url.includes('/1/') && socket
          ? snapshot(url, reads.length ? 'completed' : 'running', runA) : snapshot(url),
        post: async url => url.endsWith('/end')
          ? { data: { archive_error: 'delayed' } }
          : { data: { ok: true, lecture_id: 1, run_id: runA } },
      }),
    },
  }, {}, {
    WebSocket: class {
      static OPEN = 1
      readyState = 0
      constructor() { socket = this }
      close() {}
    },
    alert: message => alerts.push(message),
    sender: { prepare: async () => {}, start: async () => {}, stop() {}, isRunning: () => true },
  })
  t.after(() => view.unmount())
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); view.flush(); view.tick(0) }
  const catalog = () => view.find(node => node.type === 'TeacherLectureList')
  const visit = id => { catalog().onOpen({ id }); view.flush() }
  const back = () => { view.find(node => node.props.className === 'btn workspace-back').onClick(); view.flush() }
  const button = label => view.find(node => node.type === 'button' && node.props.children === label)
  const csv = () => button('Скачать .csv (сессия)')
  const count = () => view.find(node => node.props.className === 'badge').children
  const status = () => view.find(node => node.props.className === 'lecture-status').children[1].props.children
  const observation = isu => ({
    lecture_id: 1, run_id: runA, user: { isu }, observed_at: '2026-03-01T10:00:00Z',
  })
  const completed = {
    data: { lecture_id: 1, run_id: runA, state: 'completed', observations: [observation('101'), observation('102')] },
  }

  catalog().onStart({ id: 1 }, { action: 'create' })
  await settle()
  const hint = view.find(node => node.props.className === 'workspace-attendance-empty').children[1].props.children
  assert.doesNotMatch(hint, /после запуска/)
  socket.onmessage({ data: JSON.stringify(observation('101')) })
  view.tick(0)
  assert.equal(count(), 1)
  back()
  visit(1)
  assert.equal(count(), 0, 'old events stay hidden until the run ID is verified')
  assert.equal(button('Остановить лекцию').disabled, true)
  await settle()
  assert.equal(count(), 1)
  await button('Остановить лекцию').onClick()
  await settle()
  assert.equal(status(), 'Завершается')

  back()
  visit(2)
  assert.equal(count(), 0)
  assert.equal(status(), 'Ожидание')
  assert.equal(view.find(node => node.props.role === 'alert'), undefined)
  reads[0].resolve(completed)
  await settle()
  assert.equal(count(), 0)
  assert.equal(status(), 'Ожидание')
  assert.equal(csv().disabled, true)
  await csv().onClick()
  assert.equal(reads.length, 1)
  assert.equal(button('Скачать .csv (по лекциям)').disabled, false)

  back()
  visit(1)
  assert.equal(count(), 0, 'do not reuse a completed run before verification')
  assert.equal(status(), 'Остановлена')
  await settle()
  assert.equal(count(), 2)
  assert.equal(csv().disabled, false)
  const abandoned = csv().onClick()
  back()
  visit(2)
  assert.equal(reads[1].signal.aborted, true)
  reads[1].resolve(completed)
  await abandoned
  assert.deepEqual(exports, [])
  assert.deepEqual(alerts, [])
  back()
  visit(1)
  await settle()
  const current = csv().onClick()
  reads[2].resolve(completed)
  await current
  assert.deepEqual(exports, [['101', '102']])
})

test('a timed-out final read allows the same stop to be retried after visiting another lecture', async t => {
  const posts = [], reads = [], exports = [], alertMessages = []
  const view = renderComponent('../src/components/LectureView.tsx', {
    './TeacherLectureList': { default: 'TeacherLectureList', __esModule: true },
    '../services/api': {
      getRunObservations: (id, runId, signal) =>
        new Promise(resolve => reads.push({ id, runId, signal, resolve })),
    },
    '../utils/lectureStatusSync': { waitForLectureStatus: async () => true },
    '../utils/exportXlsx': {
      exportAttendanceToXlsx: rows => exports.push(Array.from(rows, row => row.id)),
      exportSessionsToXlsx: sessions => exports.push([...sessions[1]]),
    },
    axios: {
      isAxiosError: () => false,
      create: () => ({
        interceptors: { request: { use() {} } },
        get: async url => url.includes('/1/') && posts.length
          ? snapshot(url, 'stopping', runA) : snapshot(url),
        post: (url, body, options) => url.endsWith('/end')
          ? new Promise(resolve => posts.push({ url, body, options, resolve }))
          : Promise.resolve({ data: { ok: true, lecture_id: 1, run_id: runA } }),
      }),
    },
  }, {}, {
    alert: message => alertMessages.push(message),
    sender: { prepare: async () => {}, start: async () => {}, stop() {}, isRunning: () => true },
  })
  t.after(() => view.unmount())
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); view.flush(); view.tick(0) }
  const catalog = () => view.find(node => node.type === 'TeacherLectureList')
  const visit = id => { catalog().onOpen({ id }); view.flush() }
  const back = () => { view.find(node => node.props.className === 'btn workspace-back').onClick(); view.flush() }
  const button = label => view.find(node => node.type === 'button' && node.props.children === label)
  const csv = () => button('Скачать .csv (сессия)')
  const allCsv = () => button('Скачать .csv (по лекциям)')
  const count = () => view.find(node => node.props.className === 'badge').children
  const status = () => view.find(node => node.props.className === 'lecture-status').children[1].props.children
  const completed = isu => ({
    data: {
      lecture_id: 1, run_id: runA, state: 'completed', observations: [{
        lecture_id: 1, run_id: runA, user: { isu }, observed_at: '2026-03-01T10:00:00Z',
      }],
    },
  })

  catalog().onStart({ id: 1 }, { action: 'create' })
  await settle()
  const stop = button('Остановить лекцию').onClick
  const first = stop()
  view.flush()
  await stop()
  assert.equal(posts.length, 1)
  assert.equal(posts[0].options.timeout, 22_000)
  assert.equal(posts[0].body.run_id, runA)
  assert.equal(status(), 'Остановка')
  assert.equal(csv().disabled, true)
  assert.equal(allCsv().disabled, true)
  back()
  assert.equal(catalog().busy, true)
  assert.equal(catalog().canBrowseWhileBusy, true)
  visit(2)
  assert.equal(status(), 'Ожидание')
  assert.equal(button('Начать лекцию').disabled, true)
  assert.equal(button('Остановить лекцию'), undefined)

  posts[0].resolve({ data: {} })
  await first
  await settle()
  assert.equal(reads[0].runId, runA)
  assert.equal(count(), 0)
  view.tick(15_000)
  assert.equal(reads[0].signal.aborted, true)
  reads[0].resolve(completed('999'))
  await settle()
  assert.equal(count(), 0)
  assert.equal(status(), 'Ожидание')
  assert.equal(view.find(node => node.props.role === 'alert'), undefined)
  assert.equal(allCsv().disabled, true)

  back()
  visit(1)
  assert.equal(status(), 'Ошибка')
  assert.match(view.find(node => node.props.role === 'alert').children, /Повторите остановку/)
  assert.equal(button('Повторить остановку').disabled, true)
  await settle()
  assert.equal(button('Повторить остановку').disabled, false)
  const retry = button('Повторить остановку').onClick()
  assert.equal(posts[1].body.run_id, runA)
  posts[1].resolve({ data: {} })
  await retry
  await settle()
  assert.equal(status(), 'Завершается')
  assert.equal(csv().disabled, true)
  assert.equal(allCsv().disabled, true)
  reads[1].resolve(completed('101'))
  await settle()
  assert.equal(status(), 'Остановлена')
  assert.equal(count(), 1)
  assert.equal(csv().disabled, false)
  assert.equal(allCsv().disabled, false)
  const one = csv().onClick()
  reads[2].resolve(completed('101'))
  await one
  const all = allCsv().onClick()
  reads[3].resolve(completed('101'))
  await all
  assert.deepEqual(exports, [['101'], ['101']])
  assert.deepEqual(alertMessages, [])
})

function overlay(t) {
  const view = renderComponent('../src/components/LectureView.tsx', {}, {}, { animationFrameMs: 16 })
  t.after(() => view.unmount())
  view.camera().onStream({})
  view.flush()
  view.detect = tracks => {
    view.camera().onLocalDetections(tracks.map(track => track.bbox), [1920, 1080], 1, tracks)
    view.flush()
  }
  return view
}

const box = [0.1, 0.2, 0.1, 0.1]
const pixels = bbox => bbox.map((value, i) => value * (i % 2 ? 1080 : 1920))
const frame = (sequence, capturedAt, markRendered = () => {}, markDiscardedByAge = () => {}) =>
  ({ sequence, capturedAt, markRendered, markDiscardedByAge })

function receiveTracks(view, tracks, timing, cameraShift, cameraProjection) {
  view.camera().onLocalDetections(tracks.map(track => track.bbox), [1920, 1080], 1, tracks, timing,
    cameraShift, cameraProjection)
}

function receive(view, track, timing, cameraShift, cameraProjection) {
  receiveTracks(view, track ? [track] : [], timing, cameraShift, cameraProjection)
}

test('one missed frame holds the box; a new observation moves it immediately; silence expires at 350ms', t => {
  const view = overlay(t)
  view.detect([{ id: 1, bbox: box }])
  view.tick(100)
  view.detect([])
  assert.deepEqual(view.strokes, [pixels(box)])
  view.tick(50)
  const moved = [0.12, 0.2, 0.1, 0.1]
  view.detect([{ id: 1, bbox: moved }])
  assert.deepEqual(view.strokes, [pixels(moved)])
  view.tick(349)
  assert.equal(view.strokes.length, 1)
  view.tick(1)
  assert.deepEqual(view.strokes, [])
  assert.equal(view.timerCount(), 0)
})

test('overlay accounts for letterboxing, pillarboxing, canvas offset and resize', t => {
  let resize, disconnected = false
  let rect = { left: 15, top: 25, width: 360, height: 320 }
  const view = renderComponent('../src/components/LectureView.tsx', {}, {}, {
    ResizeObserver: class {
      constructor(callback) { resize = callback }
      observe() {}
      disconnect() { disconnected = true }
    },
    video: { videoWidth: 1920, videoHeight: 1080, getBoundingClientRect: () => rect },
    canvasRect: () => ({ ...rect, left: 10, top: 20 }),
    dpr: 2,
  })
  view.camera().onStream({})
  let rendered = 0
  const bbox = [0, 0, .5, .5]
  receive(view, { id: 1, bbox }, frame(1, 0, () => rendered++))
  view.flush()
  assert.deepEqual(view.strokes, [[5, 63.75, 180, 101.25]])
  assert.equal(view.canvas.width, 720)
  assert.equal(view.canvas.height, 640)
  rect = { ...rect, width: 640, height: 270 }
  resize()
  view.flush()
  assert.deepEqual(view.strokes, [[85, 5, 240, 135]])
  assert.equal(rendered, 1)
  view.unmount()
  assert.equal(disconnected, true)
})

test('one missed frame at 5 FPS holds the original box through a 140ms late update', t => {
  const view = overlay(t)
  receive(view, { id: 1, bbox: box }, frame(1, 0))
  view.flush()
  view.tick(340)
  receive(view, null, frame(2, 200))
  view.flush()
  view.tick(200)
  assert.deepEqual(view.strokes, [pixels(box)])
  const moved = [0.102, 0.2, 0.1, 0.1]
  receive(view, { id: 1, bbox: moved }, frame(3, 400))
  view.flush()
  assert.deepEqual(view.strokes, [pixels(moved)])
  view.tick(459)
  assert.deepEqual(view.strokes, [pixels(moved)])
  view.tick(1)
  assert.deepEqual(view.strokes, [])
})

test('old, repeated and out-of-order responses cannot update or revive a box', t => {
  const view = overlay(t)
  let discarded = 0, rendered = 0
  const currentlyVisible = { id: 1, bbox: box }
  const differentBox = { id: 1, bbox: [0.4, 0.3, 0.1, 0.1] }
  view.tick(600)
  receive(view, currentlyVisible, frame(3, 400, () => rendered++))
  view.flush()
  receive(view, differentBox, frame(2, 200))
  receive(view, differentBox, frame(3, 400))
  receive(view, differentBox, frame(1, 0, () => rendered++, () => discarded++))
  view.flush()
  assert.deepEqual(view.strokes, [pixels(box)])
  view.tick(400)
  receive(view, differentBox, frame(3, 400, () => rendered++, () => discarded++))
  view.flush()
  assert.deepEqual(view.strokes, [])
  assert.equal(rendered, 1)
  assert.equal(discarded, 2)
})

test('a box that expires between commit and drawing records only an age discard', t => {
  const view = overlay(t)
  let rendered = 0, discarded = 0
  view.tick(590)
  receive(view, { id: 1, bbox: box }, frame(1, 0, () => rendered++, () => discarded++))
  view.renderOnly()
  view.advanceWithoutTimers(10)
  view.flushEffects()
  assert.deepEqual(view.strokes, [])
  assert.equal(rendered, 0)
  assert.equal(discarded, 1)
  view.tick(0)
  assert.equal(view.timerCount(), 0)
})

test('expiry also counts a fresh response whose React update never committed', t => {
  const view = overlay(t)
  let rendered = 0, discarded = 0
  receive(view, { id: 1, bbox: box }, frame(1, 0, () => rendered++, () => discarded++))
  view.tick(600)
  view.flush()
  assert.deepEqual(view.strokes, [])
  assert.equal(rendered, 0)
  assert.equal(discarded, 1)
})

test('reconnect and source replacement invalidate a committed draw and reset the sequence', t => {
  for (const reset of [view => view.camera().onStateChange('connecting'), view => view.camera().onStream({})]) {
    const view = overlay(t)
    let rendered = 0
    receive(view, { id: 1, bbox: box }, frame(20, 0, () => rendered++))
    view.renderOnly()
    reset(view)
    view.flushEffects()
    assert.deepEqual(view.strokes, [])
    assert.equal(rendered, 0)
    assert.equal(view.timerCount(), 0)
    receive(view, { id: 1, bbox: box }, frame(1, 0, () => rendered++))
    view.flush()
    assert.deepEqual(view.strokes, [pixels(box)])
    assert.equal(rendered, 1)
  }
})

test('each modern track has its own capture deadline and empty responses do not extend it', t => {
  const view = overlay(t)
  receive(view, { id: 1, bbox: box }, frame(1, 0))
  view.flush()
  view.tick(300)
  const second = [0.5, 0.2, 0.1, 0.1]
  receive(view, { id: 2, bbox: second }, frame(2, 200))
  view.flush()
  assert.deepEqual(view.strokes, [pixels(box), pixels(second)])
  view.tick(200)
  receive(view, null, frame(3, 400))
  view.flush()
  view.tick(100)
  assert.deepEqual(view.strokes, [pixels(second)])
  view.tick(100)
  assert.deepEqual(view.strokes, [pixels(second)])
  view.tick(100)
  assert.deepEqual(view.strokes, [])
})

test('only an unambiguous held nested duplicate is removed when fresh boxes arrive', t => {
  const view = overlay(t)
  const outer = [.4, .4, .45, .45]
  const inner = [.535, .535, .18, .18]
  const neighbor = [.675, .55, .18, .18]
  view.detect([{ id: 1, bbox: outer }])
  view.tick(100)
  view.detect([{ id: 2, bbox: inner }, { id: 3, bbox: neighbor }])
  assert.deepEqual(view.strokes, [pixels(inner), pixels(neighbor)])

  view.camera().onStateChange('connecting')
  view.detect([{ id: 1, bbox: outer }])
  view.detect([{ id: 2, bbox: inner }, { id: 3, bbox: inner }])
  assert.equal(view.strokes.length, 3)

  view.camera().onStateChange('connecting')
  view.detect([{ id: 1, bbox: outer }, { id: 2, bbox: inner }])
  assert.deepEqual(view.strokes, [pixels(outer), pixels(inner)])
})

test('a new ID replaces an unambiguous overlapping box of similar size', t => {
  const view = overlay(t)
  receive(view, { id: 1, bbox: box }, frame(1, 0))
  view.flush()
  view.tick(200)
  const moved = [0.14, 0.2, 0.1, 0.1]
  receive(view, { id: 2, bbox: moved }, frame(2, 200))
  view.flush()
  assert.deepEqual(view.strokes, [pixels(moved)])
})

test('similar held boxes survive when a fresh ID has two plausible predecessors', t => {
  const view = overlay(t)
  const previous = [box, [0.18, 0.2, 0.1, 0.1]]
  view.camera().onLocalDetections(previous, [1920, 1080], 1,
    previous.map((bbox, i) => ({ id: i + 1, bbox })), frame(1, 0))
  view.flush()
  view.tick(200)
  const between = [0.14, 0.2, 0.1, 0.1]
  receive(view, { id: 3, bbox: between }, frame(2, 200))
  view.flush()
  assert.deepEqual(view.strokes, [...previous, between].map(pixels))
})

test('a returning ID keeps its neighbor visible after its own hold expired', t => {
  const view = overlay(t)
  const neighbor = [0.14, 0.2, 0.1, 0.1]
  view.tick(140)
  view.camera().onLocalDetections([box, neighbor], [1920, 1080], 1,
    [{ id: 1, bbox: box }, { id: 2, bbox: neighbor }], frame(1, 0))
  view.flush()
  view.tick(400)
  receive(view, { id: 1, bbox: box }, frame(2, 400))
  view.flush()
  view.tick(200)
  receive(view, { id: 2, bbox: neighbor }, frame(3, 600))
  view.flush()
  assert.deepEqual(view.strokes, [pixels(box), pixels(neighbor)])
  view.tick(259)
  assert.deepEqual(view.strokes, [pixels(box), pixels(neighbor)])
  view.tick(1)
  assert.deepEqual(view.strokes, [pixels(neighbor)])
})

test('a late response records its ID without drawing and its return keeps the neighbor visible', t => {
  const view = overlay(t)
  const neighbor = [0.14, 0.2, 0.1, 0.1]
  let discarded = 0, rendered = 0
  view.tick(810)
  receive(view, { id: 2, bbox: neighbor }, frame(1, 200, () => rendered++, () => discarded++))
  view.flush()
  assert.deepEqual(view.strokes, [])
  assert.equal(view.timerCount(), 0)
  assert.equal(discarded, 1)
  assert.equal(rendered, 0)

  view.tick(10)
  receive(view, { id: 1, bbox: box }, frame(2, 600))
  view.flush()
  assert.deepEqual(view.strokes, [pixels(box)])

  view.tick(120)
  receive(view, { id: 2, bbox: neighbor }, frame(3, 800))
  view.flush()
  assert.deepEqual(view.strokes, [pixels(box), pixels(neighbor)])
  view.tick(259)
  assert.deepEqual(view.strokes, [pixels(box), pixels(neighbor)])
  view.tick(1)
  assert.deepEqual(view.strokes, [pixels(neighbor)])
  assert.equal(discarded, 1)
  assert.equal(rendered, 0)
})

test('a brief preview loss keeps ID history when the same camera returns on the same socket', t => {
  const view = overlay(t)
  const source = {}
  const neighbor = [0.14, 0.2, 0.1, 0.1]
  view.camera().onStream(source)
  receive(view, { id: 2, bbox: neighbor }, frame(1, 0))
  view.flush()
  view.tick(100)
  view.camera().onStream(null)
  view.flush()
  assert.deepEqual(view.strokes, [])
  view.camera().onStream(source)
  view.tick(100)
  receive(view, { id: 1, bbox: box }, frame(2, 200))
  view.flush()
  view.tick(200)
  receive(view, { id: 2, bbox: neighbor }, frame(3, 400))
  view.flush()
  assert.deepEqual(view.strokes, [pixels(box), pixels(neighbor)])
})

test('a new socket may reuse low IDs and all IDs in a frame share the previous maximum', t => {
  for (const reverse of [false, true]) {
    const view = overlay(t)
    receive(view, { id: 50, bbox: box }, frame(20, 0))
    view.flush()
    view.camera().onStateChange('connecting')
    view.flush()
    receive(view, { id: 1, bbox: box }, frame(1, 0))
    view.flush()
    view.tick(200)
    const tracks = [{ id: 2, bbox: [0.14, 0.2, 0.1, 0.1] }, { id: 3, bbox: [0.6, 0.2, 0.1, 0.1] }]
    if (reverse) tracks.reverse()
    view.camera().onLocalDetections(tracks.map(track => track.bbox), [1920, 1080], 2, tracks, frame(2, 200))
    view.flush()
    assert.deepEqual(view.strokes, tracks.map(track => pixels(track.bbox)))
  }
})

const pan = { fromInputSequence: 1, dx: 0.1, dy: 0.03 }
const afterPan = ([x, y, w, h]) => [x + pan.dx, y + pan.dy, w, h]

test('a camera turn replaces every held ID with its unique fresh match', t => {
  const secondBox = [0.2, 0.2, 0.1, 0.1]
  const before = [{ id: 1, bbox: box }, { id: 2, bbox: secondBox }]
  const after = before.map(({ bbox }, index) => ({ id: index + 3, bbox: afterPan(bbox) }))
  for (const shift of [undefined, pan]) {
    const view = overlay(t)
    receiveTracks(view, before, frame(1, 0))
    view.flush()
    view.tick(200)
    receiveTracks(view, after, frame(2, 200), shift)
    view.flush()
    // At the old coordinates the first fresh box would replace the wrong held box.
    const drawn = shift ? after : [before[0], ...after]
    assert.deepEqual(view.strokes, drawn.map(({ bbox }) => pixels(bbox)))
  }
})

test('a turn with ambiguous matches keeps the two neighbors at their measured coordinates', t => {
  const view = overlay(t)
  const neighbor = [0.18, 0.2, 0.1, 0.1]
  const before = [{ id: 1, bbox: box }, { id: 2, bbox: neighbor }]
  const after = [{ id: 3, bbox: afterPan([0.14, 0.2, 0.1, 0.1]) },
    { id: 4, bbox: afterPan([0.2, 0.2, 0.1, 0.1]) }]
  receiveTracks(view, before, frame(1, 0))
  view.flush()
  view.tick(200)
  receiveTracks(view, after, frame(2, 200), pan)
  view.flush()
  assert.deepEqual(view.strokes, [...before, ...after].map(({ bbox }) => pixels(bbox)))
  view.tick(400)
  assert.deepEqual(view.strokes, after.map(({ bbox }) => pixels(bbox)))
})

test('a stationary camera holds one missed face when a different face still has a detection', t => {
  const view = overlay(t)
  const second = { id: 2, bbox: [0.5, 0.2, 0.1, 0.1] }
  receiveTracks(view, [{ id: 1, bbox: box }, second], frame(1, 0))
  view.flush()
  view.tick(200)
  receive(view, second, frame(2, 200))
  view.flush()
  assert.deepEqual(view.strokes, [pixels(box), pixels(second.bbox)])
  view.tick(400)
  assert.deepEqual(view.strokes, [pixels(second.bbox)])
})

test('an empty pan response neither moves a held face nor makes it eligible for the next shift', t => {
  const view = overlay(t)
  const moved = afterPan(box)
  receive(view, { id: 1, bbox: box }, frame(1, 0))
  view.flush()
  view.tick(200)
  receive(view, null, frame(2, 200), pan)
  view.flush()
  assert.deepEqual(view.strokes, [pixels(box)])
  view.tick(200)
  receive(view, { id: 2, bbox: moved }, frame(3, 400), { ...pan, fromInputSequence: 2 })
  view.flush()
  assert.deepEqual(view.strokes, [pixels(box), pixels(moved)])
  view.tick(200)
  assert.deepEqual(view.strokes, [pixels(moved)])
})

test('an expired or out-of-order camera shift cannot replace, move or refresh a held face', t => {
  const view = overlay(t)
  const moved = afterPan(box)
  let discarded = 0
  view.tick(800)
  receive(view, { id: 1, bbox: box }, frame(4, 600))
  view.flush()
  view.tick(10)
  receive(view, { id: 2, bbox: moved }, frame(2, 200, undefined, () => discarded++), pan)
  receive(view, { id: 3, bbox: moved }, frame(3, 400), { ...pan, fromInputSequence: 2 })
  view.flush()
  assert.equal(discarded, 1)
  assert.deepEqual(view.strokes, [pixels(box)])
  view.tick(130)
  receive(view, { id: 4, bbox: moved }, frame(5, 800))
  view.flush()
  assert.deepEqual(view.strokes, [pixels(box), pixels(moved)])
  view.tick(260)
  assert.deepEqual(view.strokes, [pixels(moved)])
})

test('camera reconnect and source replacement clear held faces before any new shift', t => {
  for (const reset of [view => view.camera().onStateChange('connecting'), view => view.camera().onStream({})]) {
    const view = overlay(t)
    receive(view, { id: 50, bbox: box }, frame(1, 0))
    view.flush()
    view.tick(200)
    reset(view)
    view.flush()
    assert.deepEqual(view.strokes, [])
    receive(view, { id: 1, bbox: box }, frame(1, 200))
    view.flush()
    view.tick(200)
    const moved = afterPan(box)
    receive(view, { id: 2, bbox: moved }, frame(2, 400), pan)
    view.flush()
    assert.deepEqual(view.strokes, [pixels(moved)])
  }
})

test('a new ID shifted by 35 pixels for a 50 pixel face leaves the held box until expiry', t => {
  const view = overlay(t)
  const bbox = [0.1, 0.2, 50 / 1920, 50 / 1080]
  const moved = [bbox[0] + 35 / 1920, ...bbox.slice(1)]
  receive(view, { id: 1, bbox }, frame(1, 0))
  view.flush()
  view.tick(200)
  receive(view, { id: 2, bbox: moved }, frame(2, 200))
  view.flush()
  assert.deepEqual(view.strokes, [pixels(bbox), pixels(moved)])
  view.tick(400)
  assert.deepEqual(view.strokes, [pixels(moved)])
})

test('stop, reconnect, error, stream removal and unmount clear boxes and timers', t => {
  for (const state of ['idle', 'connecting', 'error']) {
    const view = overlay(t)
    view.detect([{ id: 1, bbox: box }])
    view.camera().onStateChange(state)
    view.flush()
    assert.deepEqual(view.strokes, [])
    assert.equal(view.timerCount(), 0)
    view.tick(500)
    assert.deepEqual(view.strokes, [])
  }
  const view = overlay(t)
  view.detect([{ id: 1, bbox: box }])
  view.camera().onStream(null)
  view.flush()
  assert.deepEqual(view.strokes, [])
  assert.equal(view.timerCount(), 0)
  view.detect([{ id: 1, bbox: box }])
  view.unmount()
  assert.equal(view.timerCount(), 0)
})

test('faces-only servers remain supported without inventing track IDs', t => {
  const view = overlay(t)
  view.camera().onLocalDetections([box], [1920, 1080], 1)
  view.flush()
  assert.deepEqual(view.strokes, [pixels(box)])
  view.camera().onLocalDetections([], [1920, 1080], 2)
  view.flush()
  assert.deepEqual(view.strokes, [])
})

test('CameraSender forwards validated tracks, empty tracks and legacy faces', t => {
  let controller
  let source = null
  const received = [], appliedFps = []
  const camera = {
    videoRef: { current: null }, devices: [], activeDeviceId: '', cameraMode: null,
    closeStream() {}, getCurrentStream: () => source,
  }
  const view = renderComponent('../src/components/CameraSender.tsx', {
    '../hooks/useCamera': { __esModule: true, default: () => camera },
    '../services/cameraStream': { CameraStream: class {
      constructor(options) { controller = options }
      stop() {}
      setFps(fps) { appliedFps.push(fps) }
    } },
  }, { getLectureId: () => 1, onLocalDetections: (...args) => received.push(JSON.parse(JSON.stringify(args))) })
  t.after(() => view.unmount())
  const slider = () => view.find(node => node.type === 'input' && node.props.type === 'range')
  assert.equal(slider().value, 5)
  slider().onChange({ target: { value: '7' } })
  view.flush()
  assert.deepEqual(appliedFps, [5, 7])
  const send = (payload, timing) => controller.onMessage(
    { data: JSON.stringify({ type: 'faces', frame_wh: [1920, 1080], ts: 1, ...payload }) }, timing,
  )
  send({ faces: [box], tracks: [{ id: 1, bbox: box }, { id: 'bad', bbox: box }, { id: 2, bbox: [0, 0] }] })
  assert.deepEqual(received[0][3], [{ id: 1, bbox: box }])
  send({ faces: [], tracks: [] })
  assert.deepEqual(received[1][3], [])
  send({ faces: [box] })
  assert.equal(received[2][3], null) // JSON array representation of undefined.
  send({ faces: [box], input_sequence: 4 })
  assert.equal(received.length, 3)
  send({ faces: [box], input_sequence: 4 }, frame(4, 100))
  assert.deepEqual(received[3][4], { sequence: 4, capturedAt: 100 })
  const shift = { from_input_sequence: 4, dx: -0.07, dy: 0.04 }
  send({ faces: [box], input_sequence: 5, camera_shift: shift }, frame(5, 200))
  assert.deepEqual(received.at(-1)[5], { fromInputSequence: 4, dx: -0.07, dy: 0.04 })
  assert.equal(received.at(-1)[6], null)
  send({ faces: [box], input_sequence: 5, camera_projection: shift }, frame(5, 200))
  assert.equal(received.at(-1)[5], null)
  assert.deepEqual(received.at(-1)[6], { fromInputSequence: 4, dx: -0.07, dy: 0.04 })
  for (const invalid of [{ ...shift, from_input_sequence: 3 }, { ...shift, dx: 1 }, { ...shift, dy: '0.04' }]) {
    send({ faces: [box], input_sequence: 5, camera_shift: invalid, camera_projection: invalid }, frame(5, 200))
    assert.equal(received.at(-1)[5], null)
    assert.equal(received.at(-1)[6], null)
  }
  send({ faces: [box], camera_shift: shift, camera_projection: shift })
  assert.equal(received.at(-1)[5], null)
  assert.equal(received.at(-1)[6], null)
  const beforeSourceChange = received.length
  source = {}
  send({ faces: [box], input_sequence: 5, camera_shift: shift }, frame(5, 200))
  assert.equal(received.length, beforeSourceChange)
  controller.onStateChange('sending')
  send({ faces: [box], input_sequence: 1 }, frame(1, 400))
  assert.equal(received.at(-1)[4].sequence, 1)
})

async function cameraConnection(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const sockets = [], encodes = [], states = [], received = [], stats = new Map()
  let controller
  class Socket extends EventTarget {
    static OPEN = 1
    readyState = 1
    bufferedAmount = 0
    sent = []
    constructor(url) { super(); this.url = url; sockets.push(this) }
    send(data) { this.sent.push(data) }
    close() { this.readyState = 3 }
    faces(input_sequence) {
      this.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'faces', faces: [box], input_sequence }),
      }))
    }
  }
  const makeSource = () => ({ active: true, getVideoTracks: () => [{ readyState: 'live',
    getSettings: () => ({ width: 1920, height: 1080, resizeMode: 'none' }) }] })
  const original = makeSource()
  let source = original
  let mode = { width: 1920, height: 1080 }
  const camera = {
    videoRef: { current: null }, devices: [], activeDeviceId: 'camera',
    get cameraMode() { return mode },
    getCurrentStream: () => source, openDevice: async () => source, closeStream() {},
  }
  const view = renderComponent('../src/components/CameraSender.tsx', {
    '../hooks/useCamera': { __esModule: true, default: () => camera, FULL_HD_WIDTH: 1920, FULL_HD_HEIGHT: 1080 },
    '../services/cameraStream': {
      CameraStream: class extends CameraStream {
        constructor(options) {
          super({
            ...options,
            createSocket: url => new Socket(url),
            capture: (socket, signal, captureStats, timing) => {
              stats.set(socket, captureStats)
              return options.capture(socket, signal, captureStats, timing)
            },
          })
          controller = this
        }
      },
      JPEG_QUEUE_BUDGET, JPEG_SINGLE_FRAME_LIMIT, canQueueJpeg,
    },
  }, {
    getLectureId: () => 1, getRunId: () => 'current-run', active: true,
    onLocalDetections: (_, __, ___, ____, frame) => received.push(frame.sequence),
    onStateChange: state => states.push(state),
  }, {
    WebSocket: Socket,
    video: { srcObject: source, videoWidth: 1920, videoHeight: 1080, readyState: 2 },
    toBlob: callback => encodes.push(callback),
  })
  t.after(() => view.unmount())
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); view.flush() }
  const finishEncode = (arrayBuffer = async () => new ArrayBuffer(100)) =>
    encodes.shift()({ size: 100, arrayBuffer })
  const setSource = (stream, render = true) => {
    source = camera.videoRef.current.srcObject = stream
    mode = stream ? { width: 1920, height: 1080 } : null
    if (render) {
      view.renderOnly()
      view.flushEffects()
    }
  }
  const tick = async ms => { t.mock.timers.tick(ms); await settle() }
  await settle()
  return { controller, view, sockets, encodes, states, received, stats, original, makeSource,
    setSource, finishEncode, settle, tick }
}

test('replacing a verified camera mid-encode resumes frames on a new socket in the same run', async t => {
  const { sockets, encodes, states, received, original, makeSource, setSource, finishEncode,
    settle, tick } = await cameraConnection(t)
  finishEncode()
  await settle()
  assert.equal(sockets[0].sent.length, 1)
  sockets[0].faces(1)
  original.active = false
  await tick(200)
  assert.equal(encodes.length, 0)
  assert.equal(sockets[0].readyState, 1)

  original.active = true
  await tick(200)
  assert.equal(encodes.length, 1)

  setSource(null)
  finishEncode()
  await settle()
  await tick(200)
  assert.equal(sockets[0].sent.length, 1)
  assert.equal(sockets[0].readyState, 1)

  setSource(makeSource())
  await tick(200)
  assert.equal(sockets.length, 2)
  assert.equal(sockets[0].readyState, 3)
  assert.equal(sockets[1].url, sockets[0].url)
  sockets[0].faces(2)
  finishEncode()
  await settle()
  assert.equal(sockets[1].sent.length, 1)
  sockets[1].faces(1)
  assert.deepEqual(received, [1, 1])
  assert.deepEqual(states, ['connecting', 'sending', 'connecting', 'sending'])
})

test('missing camera times out 3 seconds after detection even during a stuck JPEG encode', async t => {
  const { sockets, states, stats, encodes, setSource, tick, view } = await cameraConnection(t)
  assert.equal(encodes.length, 1)
  setSource(null)
  await tick(200)
  await tick(2999)
  assert.equal(sockets[0].readyState, 1)
  assert.ok(stats.get(sockets[0]).skipped_source_changed > 1)
  await tick(1)
  assert.equal(sockets[0].readyState, 3)
  assert.equal(encodes.length, 1)
  assert.deepEqual(states, ['connecting', 'sending', 'error'])
  assert.ok(view.find(node => typeof node.props.children === 'string' &&
    /Камера отключилась/.test(node.props.children)))
})

test('the loss deadline rechecks the recovered camera and keeps its socket', async t => {
  const { controller, sockets, states, original, setSource, finishEncode, settle, tick } = await cameraConnection(t)
  finishEncode()
  await settle()
  setSource(null)
  await tick(200)
  await tick(50)
  controller.setFps(1) // The next capture tick after the deadline will be at 3250ms.
  await tick(2949)
  setSource(original, false)
  await tick(1)
  assert.deepEqual(states, ['connecting', 'sending'])
  assert.equal(sockets[0].readyState, 1)
  await tick(50)
  finishEncode()
  await settle()
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].sent.length, 2)
})

test('manual stop during source loss cancels its deadline', async t => {
  const { controller, sockets, states, setSource, tick } = await cameraConnection(t)
  setSource(null)
  await tick(200)
  controller.stop()
  await tick(4000)
  assert.deepEqual(states, ['connecting', 'sending', 'idle'])
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].readyState, 3)
})

for (const when of ['during loss', 'after replacement', 'with a live source']) {
  test(`JPEG read rejection ${when} is classified by the capture's source`, async t => {
    const { sockets, states, stats, received, makeSource, setSource, finishEncode, settle, tick } =
      await cameraConnection(t)
    let rejectRead
    finishEncode(() => new Promise((_, reject) => { rejectRead = reject }))
    await settle()
    const old = sockets[0]
    if (when === 'with a live source') {
      rejectRead(new Error('JPEG read failed'))
      await settle()
      assert.equal(stats.get(old).encode_errors, 1)
      assert.equal(old.readyState, 3)
      assert.equal(states.at(-1), 'error')
      return
    }

    setSource(null)
    await tick(200)
    if (when === 'during loss') {
      rejectRead(new Error('Stale JPEG read'))
      await settle()
      assert.equal(old.readyState, 1)
    }
    // Let the scheduler notice the replacement independently of React's camera effect.
    setSource(makeSource(), false)
    await tick(200)
    assert.equal(sockets.length, 2)
    assert.equal(sockets[1].url, old.url)
    old.faces(1)
    if (when === 'after replacement') rejectRead(new Error('Aborted JPEG read'))
    finishEncode()
    await settle()
    sockets[1].faces(1)
    await tick(3000)
    assert.equal(stats.get(old).encode_errors, 0)
    if (when === 'after replacement') assert.equal(stats.get(old).skipped_aborted, 1)
    else assert.ok(stats.get(old).skipped_source_changed >= 2)
    assert.deepEqual(received, [1])
    assert.deepEqual(states, ['connecting', 'sending', 'connecting', 'sending'])
  })
}

test('only drawing fresh boxes records latency; holding and empty results do not', t => {
  const view = overlay(t)
  let draws = 0
  receive(view, { id: 1, bbox: box }, frame(1, 0, () => draws++))
  view.flush()
  assert.equal(draws, 1)
  view.tick(100)
  receive(view, null, frame(2, 100, () => draws++))
  view.flush()
  view.tick(500)
  assert.equal(draws, 1)
})

function expectBox(view, bbox) {
  const [stroke] = view.strokes
  assert.equal(view.strokes.length, 1)
  pixels(bbox).forEach((value, i) => assert.ok(Math.abs(stroke[i] - value) < 0.00001))
}

const projection = (fromInputSequence, x = 40, y = 0) => ({ fromInputSequence, dx: x / 1920, dy: y / 1080 })

test('a fresh pan projects the original box once, with browser capture times and no extra ID velocity', t => {
  for (const sign of [-1, 1]) {
    const view = overlay(t)
    const measured = Object.freeze([0.12, 0.21, 0.1, 0.1])
    let rendered = 0
    receive(view, { id: 1, bbox: box }, frame(1, 0))
    view.flush()
    view.tick(350)
    receive(view, { id: 1, bbox: measured }, frame(2, 200, () => rendered++), undefined,
      projection(1, sign * 40, -sign * 40))
    view.flush()
    expectBox(view, [0.12 + sign * 30 / 1920, 0.21 - sign * 30 / 1080, 0.1, 0.1])
    view.tick(64)
    expectBox(view, [0.12 + sign * 40 / 1920, 0.21 - sign * 40 / 1080, 0.1, 0.1])
    assert.equal(view.timerCount(), 1)
    assert.equal(rendered, 1)
    view.tick(386)
    assert.deepEqual(view.strokes, [])
    assert.equal(view.timerCount(), 0)
  }
})

test('the pan horizon is one capture interval up to 200ms', t => {
  for (const [interval, offset] of [[100, 40], [400, 20]]) {
    const view = overlay(t)
    receive(view, null, frame(1, 0))
    view.tick(interval + 300)
    receive(view, { id: 1, bbox: box }, frame(2, interval), undefined, projection(1))
    view.flush()
    expectBox(view, [box[0] + offset / 1920, ...box.slice(1)])
    assert.equal(view.timerCount(), 1)
  }
})

test('projection survives ID replacement and clamps to the image inside a letterboxed video', t => {
  const view = renderComponent('../src/components/LectureView.tsx', {}, {}, {
    animationFrameMs: 16,
    video: { videoWidth: 1920, videoHeight: 1080,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 640 }) },
  })
  t.after(() => view.unmount())
  view.camera().onStream({})
  const before = [{ id: 1, bbox: [0.74, 0.73, 0.25, 0.25] }, { id: 2, bbox: [0.25, 0.25, 0.25, 0.25] }]
  receiveTracks(view, before, frame(1, 0))
  view.flush()
  view.tick(350)
  receiveTracks(view, before.map(({ id, bbox }) => ({ id: id + 2, bbox })), frame(2, 200),
    undefined, projection(1, 40, 40))
  view.flush()
  assert.deepEqual(view.strokes, [[720, 455, 240, 135], [255, 200, 240, 135]])
})

test('a held pan freezes at its last stroke, without a second offset, latency sample or TTL extension', t => {
  const view = overlay(t)
  const samples = []
  receive(view, null, frame(1, 0))
  view.tick(260)
  receive(view, { id: 1, bbox: box }, frame(2, 200, () => samples.push(2)), undefined, projection(1))
  view.flush()
  const held = [0.1 + 12 / 1920, ...box.slice(1)]
  expectBox(view, held)
  view.tick(10)
  receive(view, null, frame(3, 270, () => samples.push(3)), undefined, projection(2))
  view.flush()
  view.tick(200)
  expectBox(view, held)
  const neighbor = [0.6, 0.2, 0.1, 0.1]
  receive(view, { id: 2, bbox: neighbor }, frame(4, 470, () => samples.push(4)), undefined, projection(3))
  view.flush()
  view.tick(329)
  assert.deepEqual(view.strokes.map(stroke => Math.round(stroke[0])), [204, 1192])
  view.tick(1)
  expectBox(view, [0.6 + 40 / 1920, ...neighbor.slice(1)])
  assert.deepEqual(samples, [2, 4])
})

test('projection does not change which measured boxes are replaced by a new ID', t => {
  for (const enabled of [false, true]) {
    const view = overlay(t)
    receive(view, null, frame(1, 0))
    view.tick(400)
    receive(view, { id: 1, bbox: box }, frame(2, 200), undefined, enabled ? pan : undefined)
    view.flush()
    expectBox(view, enabled ? afterPan(box) : box)
    receive(view, { id: 2, bbox: box }, frame(3, 400))
    view.flush()
    expectBox(view, box)
    view.tick(600)
    assert.deepEqual(view.strokes, [])
  }
})

test('turn reversal, stop, zoom, invalid shift, capture gap or resolution change fall back to C', t => {
  for (const [sequence, time, hint, bbox = box, size = [1920, 1080]] of [
    [3, 400, projection(2, -40)],
    [3, 400, undefined],
    [3, 400, projection(2), [0.1, 0.2, 0.15, 0.15]],
    [3, 400, projection(2, 360)],
    [3, 400, projection(1)],
    [4, 400, projection(3)],
    [3, 700, projection(2)],
    [3, 400, projection(2), box, [960, 540]],
  ]) {
    const view = overlay(t)
    receive(view, null, frame(1, 0))
    view.tick(350)
    receive(view, { id: 1, bbox: box }, frame(2, 200), undefined, projection(1))
    view.flush()
    view.tick(time + 150 - 350)
    view.camera().onLocalDetections([bbox], size, 1, [{ id: 1, bbox }], frame(sequence, time), undefined, hint)
    view.flush()
    expectBox(view, bbox)
    assert.equal(view.timerCount(), 1)
  }
})

test('a stale response, reconnect or source change cannot provide the next projection origin', t => {
  for (const reset of [null, view => view.camera().onStateChange('connecting'), view => view.camera().onStream({})]) {
    const view = overlay(t)
    let discarded = 0
    receive(view, null, frame(1, 0))
    view.tick(350)
    receive(view, { id: 1, bbox: box }, frame(2, 200), undefined, projection(1))
    view.flush()
    assert.equal(view.timerCount(), 2)
    if (reset) {
      reset(view)
      view.flush()
      assert.equal(view.timerCount(), 0)
      view.tick(200)
    } else {
      view.tick(660)
      receive(view, { id: 1, bbox: box }, frame(3, 400, undefined, () => discarded++), undefined, projection(2))
      view.flush()
      assert.equal(discarded, 1)
      assert.deepEqual(view.strokes, [])
    }
    receive(view, { id: 1, bbox: box }, reset ? frame(3, 400) : frame(4, 800),
      undefined, projection(reset ? 2 : 3))
    view.flush()
    expectBox(view, box)
    assert.equal(view.timerCount(), 1)
  }
})

test('motion advances on canvas only, then stops at 200ms without extending expiry', t => {
  const view = overlay(t)
  let draws = 0
  receive(view, { id: 1, bbox: box }, frame(1, 0, () => draws++))
  view.flush()
  view.tick(240)
  receive(view, { id: 1, bbox: [0.12, 0.2, 0.1, 0.1] }, frame(2, 200, () => draws++))
  view.flush()
  expectBox(view, [0.124, 0.2, 0.1, 0.1])
  view.tick(48)
  expectBox(view, [0.1288, 0.2, 0.1, 0.1])
  receive(view, null, frame(3, 280, () => draws++))
  view.flush()
  view.tick(112)
  expectBox(view, [0.14, 0.2, 0.1, 0.1])
  assert.equal(view.timerCount(), 1) // Expiry only.
  assert.equal(draws, 2)
  view.tick(400)
  assert.deepEqual(view.strokes, [])
})

test('prediction respects the offset limit and the image edge', t => {
  for (const [firstX, movedX, stopX] of [[0.10, 0.155, 0.19], [0.865, 0.895, 0.9]]) {
    const view = overlay(t)
    receive(view, { id: 1, bbox: [firstX, 0.2, 0.1, 0.1] }, frame(1, 0))
    view.flush()
    view.tick(200)
    receive(view, { id: 1, bbox: [movedX, 0.2, 0.1, 0.1] }, frame(2, 200))
    view.flush()
    view.tick(208)
    expectBox(view, [stopX, 0.2, 0.1, 0.1])
    assert.equal(view.timerCount(), 1)
  }
})

test('jitter, jumps, a scale change and a long capture gap do not start prediction', t => {
  for (const [bbox, capturedAt] of [
    [[0.102, 0.2, 0.1, 0.1], 200],
    [[0.2, 0.2, 0.1, 0.1], 200],
    [[0.09, 0.15, 0.2, 0.2], 200],
    [[0.12, 0.2, 0.1, 0.1], 500],
  ]) {
    const view = overlay(t)
    receive(view, { id: 1, bbox: box }, frame(1, 0))
    view.flush()
    view.tick(capturedAt + 40)
    receive(view, { id: 1, bbox }, frame(2, capturedAt))
    view.flush()
    expectBox(view, bbox)
    assert.equal(view.timerCount(), 1)
  }
})

test('a 1.5x zoom in either direction uses the most recent measured box', t => {
  const zoomed = [0.095, 0.175, 0.149, 0.149]
  for (const [first, second] of [[box, zoomed], [zoomed, box]]) {
    const view = overlay(t)
    receive(view, { id: 1, bbox: first }, frame(1, 0))
    view.flush()
    view.tick(240)
    receive(view, { id: 1, bbox: second }, frame(2, 200))
    view.flush()
    expectBox(view, second)
    assert.equal(view.timerCount(), 1)
  }
})

test('reset cancels the animation and a reused ID starts without inherited velocity', t => {
  const view = overlay(t)
  receive(view, { id: 1, bbox: box }, frame(1, 0))
  view.flush()
  view.tick(200)
  receive(view, { id: 1, bbox: [0.12, 0.2, 0.1, 0.1] }, frame(2, 200))
  view.flush()
  assert.equal(view.timerCount(), 2)
  view.camera().onStateChange('connecting')
  view.flush()
  assert.equal(view.timerCount(), 0)
  assert.deepEqual(view.strokes, [])
  view.tick(100)
  const bbox = [0.14, 0.2, 0.1, 0.1]
  receive(view, { id: 1, bbox }, frame(1, 280))
  view.flush()
  expectBox(view, bbox)
  assert.equal(view.timerCount(), 1)
})


for (const scenario of ['before', 'after', 'large', 'too_large', 'aborted']) {
  test(`actual JPEG capture checks the queue ${scenario}`, async t => {
    let controller, complete, draws = 0
    const sent = [], timings = []
    const socket = { readyState: 1, bufferedAmount: scenario === 'before' ? 500_000 : 0,
      send: data => sent.push(data) }
    const signal = new AbortController()
    const stats = new Proxy({ jpeg_bytes_last: 400_000 }, {
      get: (target, key) => target[key] ?? 0,
    })
    const stream = { active: true, getVideoTracks: () => [{ readyState: 'live',
      getSettings: () => ({ width: 1920, height: 1080, resizeMode: 'none' }) }] }
    const camera = { videoRef: { current: null }, devices: [], activeDeviceId: '', cameraMode: null,
      closeStream() {}, getCurrentStream: () => stream }
    const view = renderComponent('../src/components/CameraSender.tsx', {
      '../hooks/useCamera': { __esModule: true, default: () => camera, FULL_HD_WIDTH: 1920, FULL_HD_HEIGHT: 1080 },
      '../services/cameraStream': {
        CameraStream: class { constructor(options) { controller = options } stop() {} setFps() {} },
        JPEG_QUEUE_BUDGET, JPEG_SINGLE_FRAME_LIMIT, canQueueJpeg,
      },
    }, { getLectureId: () => 1 }, {
      video: { srcObject: stream, videoWidth: 1920, videoHeight: 1080, readyState: 2 },
      onDraw: () => draws++, toBlob: callback => { complete = callback },
    })
    t.after(() => view.unmount())
    controller.onStateChange('sending')
    const capture = controller.capture(socket, signal.signal, stats, { sent: (...args) => timings.push(args) })
    if (scenario !== 'before') {
      const size = scenario === 'too_large' ? 4_000_001 : 900_000
      if (scenario === 'after') socket.bufferedAmount = 1
      if (scenario === 'aborted') signal.abort()
      complete({ size, arrayBuffer: async () => new ArrayBuffer(size) })
    }
    await capture
    assert.equal(draws, scenario === 'before' ? 0 : 1)
    assert.equal(sent.length, scenario === 'large' ? 1 : 0)
    assert.equal(timings.length, sent.length)
    if (scenario === 'before') assert.equal(stats.skipped_queue_before_encode, 1)
    if (scenario === 'after' || scenario === 'too_large') assert.equal(stats.skipped_queue_after_encode, 1)
    if (scenario === 'too_large') {
      // A single oversized JPEG must not prevent encoding all subsequent frames.
      const retry = controller.capture(socket, signal.signal, stats, { sent() {} })
      complete({ size: 400_000, arrayBuffer: async () => new ArrayBuffer(400_000) })
      await retry
      assert.equal(sent.length, 1)
    }
  })
}


for (const nextIsEmpty of [false, true]) {
  test(`overlay latency belongs to the committed boxes when a ${nextIsEmpty ? 'empty' : 'new'} response arrives before the effect`, t => {
    const view = overlay(t)
    const samples = []
    const moved = [0.4, 0.3, 0.1, 0.1]
    receive(view, { id: 1, bbox: box }, frame(1, 0, () => samples.push(runA)))
    view.renderOnly() // First observation committed; its canvas effect has not run yet.
    receive(view, nextIsEmpty ? null : { id: 1, bbox: moved }, frame(2, 0, () => samples.push(runB)))
    view.flushEffects()
    assert.deepEqual(view.strokes, [pixels(box)])
    assert.deepEqual(samples, [runA])
    view.flush()
    assert.deepEqual(samples, nextIsEmpty ? [runA] : [runA, runB])
    view.tick(350)
    assert.deepEqual(samples, nextIsEmpty ? [runA] : [runA, runB])
  })
}

test('full unmount after a timeout restores the exact run without camera or start, then reads both CSVs', async t => {
  let phase = 'none', failed = true, cameras = 0, starts = 0
  const ends = [], exports = [], reads = []
  const mount = () => renderComponent('../src/components/LectureView.tsx', {
    './TeacherLectureList': { default: 'TeacherLectureList', __esModule: true },
    '../services/api': {
      getRunObservations: (id, run, signal) =>
        new Promise(resolve => reads.push({ id, run, signal, resolve })),
    },
    '../utils/lectureStatusSync': { waitForLectureStatus: async () => true },
    '../utils/exportXlsx': {
      exportAttendanceToXlsx: rows => exports.push(Array.from(rows, row => row.id)),
      exportSessionsToXlsx: sessions => exports.push([...sessions[9]]),
    },
    axios: {
      isAxiosError: () => false,
      create: () => ({
        interceptors: { request: { use() {} } },
        get: async url => snapshot(url, phase, phase === 'none' ? null : runA),
        post: async (url, body) => {
          if (url.endsWith('/start')) { starts++; return { data: { ok: true, lecture_id: 9, run_id: runA } } }
          ends.push(body.run_id)
          if (failed) { failed = false; phase = 'stopping'; throw new Error('503') }
          phase = 'completed'
          return { data: { run_id: body.run_id, lecture_id: '9' } }
        },
      }),
    },
  }, {}, { sender: { prepare: async () => { cameras++ }, start: async () => {}, stop() {}, isRunning: () => true } })
  let view = mount()
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); view.flush(); view.tick(0) }
  const catalog = () => view.find(node => node.type === 'TeacherLectureList')
  const button = label => view.find(node => node.type === 'button' && node.props.children === label)
  const csv = ['Скачать .csv (сессия)', 'Скачать .csv (по лекциям)']
  catalog().onStart({ id: 9 }, { action: 'create' })
  await settle()
  await button('Остановить лекцию').onClick()
  await settle()
  assert.ok(button('Повторить остановку'))
  view.unmount()
  view = mount()
  catalog().onOpen({ id: 9 })
  await settle()
  assert.equal(starts, 1)
  assert.equal(cameras, 1)
  assert.deepEqual(ends, [runA])
  assert.ok(csv.every(name => button(name).disabled))
  await button('Повторить остановку').onClick()
  await settle()
  assert.deepEqual(ends, [runA, runA])
  assert.ok(csv.every(name => button(name).disabled))
  const complete = { data: { lecture_id: 9, run_id: runA, state: 'completed', rejected_count: 1,
    observations: [{ lecture_id: 9, run_id: runA, user: { isu: '101' }, observed_at: '2026-03-01T10:00:00Z' }],
  } }
  reads[0].resolve(complete)
  await settle()
  assert.match(view.find(node => node.props.role === 'alert').children, /Отклонено.*1/)
  for (const name of csv) {
    assert.equal(button(name).disabled, false)
    const pending = button(name).onClick()
    reads.at(-1).resolve(complete)
    await pending
  }
  assert.deepEqual(exports, [['101'], ['101']])
  view.unmount()
  view = mount()
  t.after(() => view.unmount())
  catalog().onOpen({ id: 9 })
  await settle()
  assert.ok(csv.every(name => button(name).disabled))
  reads.at(-1).resolve(complete)
  await settle()
  assert.ok(csv.every(name => !button(name).disabled))
  assert.equal(ends.length, 2)
  assert.equal(starts, 1)
  assert.equal(cameras, 1)
})

test('stale state reads cannot switch lectures and an unavailable state never starts the camera', async t => {
  const calls = []
  let cameras = 0
  const view = renderComponent('../src/components/LectureView.tsx', {
    './TeacherLectureList': { default: 'TeacherLectureList', __esModule: true },
    axios: { create: () => ({ interceptors: { request: { use() {} } },
      get: (url, { signal }) => new Promise((resolve, reject) => calls.push({ url, signal, resolve, reject })),
    }) },
  }, {}, { sender: { prepare() { cameras++ }, stop() {} } })
  t.after(() => view.unmount())
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); view.flush() }
  const catalog = () => view.find(node => node.type === 'TeacherLectureList')
  const button = name => view.find(node => node.type === 'button' && node.props.children === name)
  catalog().onStart({ id: 7 }, { action: 'create' })
  view.flush()
  view.find(node => node.props.className === 'btn workspace-back').onClick()
  view.flush()
  catalog().onOpen({ id: 8 })
  assert.ok(calls[0].signal.aborted)
  calls[1].reject(new Error('503'))
  calls[0].resolve(snapshot(calls[0].url))
  await settle()
  assert.equal(cameras, 0)
  assert.equal(button('Начать лекцию'), undefined)
  assert.equal(button('Скачать .csv (по лекциям)').disabled, true)
  const retry = button('Повторить проверку').onClick()
  calls[2].resolve(snapshot(calls[2].url, 'cleanup_pending', runB))
  await retry
  await settle()
  assert.match(view.find(node => node.props.role === 'alert').children, /архива/)
  assert.ok(button('Повторить остановку'))
  assert.equal(cameras, 0)
})

const runA = '01234567-89ab-4cde-8123-456789abcdef'
const runB = '01234567-89ab-4cde-8123-456789abcdee'
const sessionCsv = 'Скачать .csv (сессия)'
const summaryCsv = 'Скачать .csv (по лекциям)'

function deferred() {
  let resolve, reject
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

async function lectureActions(t, WebSocket) {
  const events = { checks: [], starts: [], ends: [], saved: [], files: [], alerts: [], prepared: 0, streams: 0, releases: 0 }
  const lectures = [1, 2].map(id => ({
    id, subject_id: id, subject_name: 'Lecture ' + id, date: '2026-03-01T10:00:00Z',
    department_codes: [], group_ids: [], status: 'running',
  }))
  const states = new Map([[1, 'running'], [2, 'stopping']])
  const response = (id, state = states.get(id)) => snapshot(
    `api/lectures/${id}/run-state`, state, state === 'none' ? null : id === 1 ? runA : runB,
  )
  const saved = (id, run) => ({ data: {
    lecture_id: id, run_id: run, state: 'completed', observations: [{
      lecture_id: id, run_id: run, user: { isu: String(id * 100) }, observed_at: '2026-03-01T10:00:00Z',
    }],
  } })
  const api = {
    check: id => response(id),
    prepare: () => {},
    start: (id, body) => ({ data: { ok: true, lecture_id: id, run_id: body.expected_run_id ?? runB } }),
    end: (id, body) => ({ data: { lecture_id: id, run_id: body.run_id } }),
    read: saved,
  }
  const view = renderComponent('../src/components/LectureView.tsx', {
    './TeacherLectureList': { default: 'TeacherLectureList', __esModule: true },
    '../types': { lectureStatus: {} },
    '../services/api': {
      listLecturesByTeacher: async () => ({ data: lectures }),
      getRunObservations: async (id, run, signal) => {
        events.saved.push({ id, run, signal })
        return api.read(id, run, signal)
      },
    },
    '../utils/lectureStatusSync': { waitForLectureStatus: async () => true },
    '../utils/exportXlsx': {
      exportAttendanceToXlsx: rows => events.files.push(Array.from(rows, x => x.id)),
      exportSessionsToXlsx: sessions => events.files.push(Object.fromEntries(
        Object.entries(sessions).map(([k, v]) => [k, [...v]]),
      )),
    },
    axios: {
      isAxiosError: error => !!error?.response,
      create: () => ({
        interceptors: { request: { use() {} } },
        get: async (url, options) => {
          const id = Number(url.split('/').at(-2))
          events.checks.push(id)
          return api.check(id, options)
        },
        post: async (url, body) => {
          const id = Number(url.split('/').at(-2))
          if (url.endsWith('/start')) {
            events.starts.push([id, body.expected_run_id])
            return api.start(id, body)
          }
          events.ends.push([id, body.run_id])
          return api.end(id, body)
        },
      }),
    },
  }, {}, {
    auth: { user: { isu: 'teacher' } },
    WebSocket,
    alert: message => events.alerts.push(message),
    sender: {
      prepare: async () => { events.prepared++; await api.prepare() },
      start: async () => { events.streams++; await api.connect?.() },
      stop() { events.releases++ }, isRunning: () => true,
    },
  })
  t.after(() => view.unmount())
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); view.flush(); view.tick(0) }
  const button = text => view.find(node => node.type === 'button' && node.props.children === text)
  const back = () => { view.find(node => node.props.className === 'btn workspace-back').onClick(); view.flush() }
  // Exercise the real footer handler, including its decision between joining and creating a run.
  const card = (id, text) => {
    const props = view.find(node => node.type === 'TeacherLectureList')
    const catalog = renderComponent('../src/components/TeacherLectureList.tsx', { '../types': { lectureStatus: {} } },
      { ...props, lectures: props.lectures.filter(lecture => lecture.id === id) })
    const action = catalog.find(node => node.type === 'button' && node.props.children === text)
    assert.ok(action && !action.disabled, 'Expected enabled catalog action ' + text)
    action.onClick()
    catalog.unmount()
    view.flush()
  }
  await settle()
  return { api, lectures, states, events, response, saved, view, settle, button, back, card }
}

test('teacher catalog prioritizes running lectures, paginates and resets the page on search', t => {
  const lectures = Array.from({ length: 10 }, (_, id) => ({
    id, subject_id: 1, subject_name: 'Физика', status: id === 0 ? 'running' : 'completed',
    date: new Date(Date.UTC(2025, 0, id + 1)).toISOString(), group_ids: ['M310' + id],
    department_codes: ['01.03.02'], duration_minutes: 90,
  }))
  const list = renderComponent('../src/components/TeacherLectureList.tsx',
    { '../types': { lectureStatus: {} } }, { lectures })
  t.after(() => list.unmount())
  const first = () => list.find(node => node.type === 'article')['data-lecture-id']
  assert.equal(first(), 0)
  list.find(node => node.props['aria-label'] === 'Следующая страница').onClick()
  list.flush()
  assert.equal(first(), 3)
  list.find(node => node.props.type === 'search').onChange({ target: { value: 'm3108' } })
  list.flush()
  assert.equal(first(), 8)
  assert.equal(list.find(node => node.props['aria-label'] === 'Предыдущая страница').disabled, true)
})

test('teacher catalog opens period analytics or the selected journal without starting a lecture', t => {
  const lecture = {
    id: 8, subject_id: 1, subject_name: 'Физика', date: '2025-01-01T10:00:00Z',
    status: 'completed', group_ids: [], department_codes: [], has_attendance: true,
  }
  const opened = []
  const list = renderComponent('../src/components/TeacherLectureList.tsx',
    { '../types': { lectureStatus: {} } },
    { lectures: [lecture], onAnalytics: item => opened.push(item) })
  t.after(() => list.unmount())
  for (const text of ['Аналитика', 'Журнал']) {
    list.find(node => node.type === 'button' && [].concat(node.props.children).includes(text))
      .onClick({ currentTarget: { focus() {} } })
  }
  assert.deepEqual(opened, [undefined, lecture])
  assert.equal(list.find(node => node.props.className === 'lecture-delete').disabled, true)
})

test('teacher catalog closes the journal menu when a refreshed lecture is completed', t => {
  const lecture = {
    id: 8, subject_id: 1, subject_name: 'Физика', date: '2025-01-01T10:00:00Z',
    status: 'running', group_ids: [], department_codes: [],
  }
  const starts = []
  const props = { lectures: [lecture], onStart: (item, intent) => starts.push([item.id, intent.action]) }
  const list = renderComponent('../src/components/TeacherLectureList.tsx',
    { '../types': { lectureStatus: {} } }, props)
  t.after(() => list.unmount())
  const trigger = () => list.find(node => node.props['aria-label'] === 'Другие действия')
  const menu = () => list.find(node => node.props.className?.startsWith('catalog-menu'))
  const open = () => {
    trigger().onClick({ currentTarget: { focus() {}, getBoundingClientRect: () => ({ top: 100, bottom: 130 }) } })
    list.flush()
    assert.equal(trigger()['aria-expanded'], true)
    assert.equal(menu().hidden, false)
  }
  const refresh = status => {
    props.lectures = [{ ...lecture, status }]
    list.renderOnly()
    list.flush()
  }
  open()
  refresh('running')
  assert.equal(trigger()['aria-expanded'], true)
  assert.equal(menu().hidden, false)
  assert.ok(list.find(node => node.type === 'button' && node.props.children === 'Журнал'))
  refresh('completed')
  assert.equal(trigger()['aria-expanded'], false)
  assert.ok(!menu() || menu().hidden)
  assert.deepEqual(starts, [])
  open()
  const restart = list.find(node => node.type === 'button' && node.props.children === 'Запустить повторно')
  assert.ok(restart && !restart.disabled)
  restart.onClick()
  assert.deepEqual(starts, [[8, 'create']])
})

for (const from of ['upcoming', 'second page']) {
  test(`teacher catalog keeps the active lecture reachable after launch from ${from}`, async t => {
    const { view, lectures, states, events, settle, back, button } = await lectureActions(t)
    const count = from === 'upcoming' ? 1 : 8
    lectures.length = 0
    for (let id = 2; id <= count + 1; id++) {
      lectures.push({
        id, subject_id: 1, subject_name: 'Физика', status: 'scheduled', duration_minutes: 90,
        date: new Date(Date.now() + id * 86400000).toISOString(), group_ids: [], department_codes: [],
      })
    }
    const target = lectures.at(-1)
    states.set(target.id, 'none')
    const catalog = () => view.find(node => node.type === 'TeacherLectureList')
    const props = { ...catalog() }
    const list = renderComponent('../src/components/TeacherLectureList.tsx',
      { '../types': { lectureStatus: { running: 'Идёт' } } }, props)
    t.after(() => list.unmount())
    // Keep the mounted list's tab and page while the workspace is open.
    const syncList = () => {
      Object.assign(props, catalog())
      list.renderOnly()
      list.flush()
    }
    const action = text => list.find(node => node.type === 'button' && node.props.children === text)
    const active = () => list.find(node => node.props['aria-label'] === 'Активная лекция')
    if (from === 'upcoming') action('Предстоящие').onClick()
    else list.find(node => node.props['aria-label'] === 'Следующая страница').onClick()
    list.flush()
    assert.equal(list.find(node => node.type === 'article')['data-lecture-id'], target.id)
    action('Запустить').onClick()
    await settle()
    syncList()
    assert.equal(props.hidden, true)
    assert.equal(events.streams, 1)
    states.set(target.id, 'running')
    target.status = 'running'
    back()
    await settle()
    syncList()
    assert.equal(props.hidden, false)
    assert.equal(events.releases, 0)
    assert.ok(active())
    const resume = action('Вернуться')
    assert.ok(resume && !resume.disabled)
    resume.onClick()
    await settle()
    assert.equal(catalog().hidden, true)
    assert.deepEqual(events.starts, [[target.id, null]])
    assert.equal(events.streams, 1)
    assert.equal(view.camera().getRunId(), runB)
    assert.equal(button('Остановить лекцию').disabled, false)
    await button('Остановить лекцию').onClick()
    await settle()
    assert.deepEqual(events.ends, [[target.id, runB]])
    target.status = 'completed'
    back()
    await settle()
    syncList()
    assert.equal(active(), undefined)
    assert.equal(action('Вернуться'), undefined)
  })
}

for (const state of ['none', 'completed']) {
  test(`catalog join never creates a run when the fresh state is ${state}`, async t => {
    const { states, card, settle, events, view, button } = await lectureActions(t)
    states.set(1, state)
    card(1, 'Подключиться')
    await settle()
    assert.deepEqual(events.starts, [])
    assert.equal(events.prepared, 0)
    assert.equal(events.streams, 0)
    assert.equal(view.camera().autoPreview, false)
    assert.deepEqual(events.saved.map(x => x.run), state === 'completed' ? [runA] : [])
    assert.equal(button('Начать лекцию').disabled, false)
    button('Начать лекцию').onClick()
    await settle()
    assert.deepEqual(events.starts, [[1, null]])
    assert.equal(events.streams, 1)
  })
}

for (const hold of ['end', 'read']) {
  test(`opening B during A's pending ${hold} restores B automatically and exports both lectures`, async t => {
    const { api, card, back, settle, events, saved, view, button } = await lectureActions(t)
    const gate = deferred()
    const original = api[hold]
    api[hold] = async (...args) => {
      if (args[0] === 1) await gate.promise
      return original(...args)
    }
    card(1, 'Открыть')
    await settle()
    button('Остановить лекцию').onClick()
    await settle()
    assert.deepEqual(events.ends, [[1, runA]])
    if (hold === 'read') assert.equal(events.saved[0].run, runA)
    back()
    card(2, 'Открыть')
    const blocked = async () => {
      assert.equal(view.camera().autoPreview, false)
      for (const name of [sessionCsv, summaryCsv]) {
        assert.equal(button(name).disabled, true)
        await button(name).onClick()
      }
      assert.deepEqual(events.files, [])
    }
    await blocked()
    gate.resolve()
    await settle()
    assert.deepEqual(events.checks, [1, 2])
    await blocked()
    assert.equal(events.prepared, 0)
    assert.deepEqual(events.starts, [])
    assert.equal(button('Повторить остановку').disabled, false)
    await button('Повторить остановку').onClick()
    await settle()
    assert.deepEqual(events.ends, [[1, runA], [2, runB]])
    api.read = saved
    for (const name of [sessionCsv, summaryCsv]) {
      assert.equal(button(name).disabled, false)
      await button(name).onClick()
    }
    assert.deepEqual(events.files, [['200'], { 1: ['100'], 2: ['200'] }])
  })
}

test('catalog join uses one confirmed UUID, while a create action needs a separate join click', async t => {
  const running = await lectureActions(t)
  running.card(1, 'Подключиться')
  await running.settle()
  assert.deepEqual(running.events.starts, [[1, runA]])
  assert.equal(running.events.streams, 1)
  const scheduled = await lectureActions(t)
  scheduled.lectures[0].status = 'scheduled'
  scheduled.card(1, 'Запустить')
  await scheduled.settle()
  assert.deepEqual(scheduled.events.starts, [])
  assert.equal(scheduled.events.prepared, 0)
  scheduled.button('Подключиться').onClick()
  await scheduled.settle()
  assert.deepEqual(scheduled.events.starts, [[1, runA]])
  assert.equal(scheduled.events.streams, 1)
})

test('card join cannot follow a new UUID, a non-resumable run can be stopped without a camera', async t => {
  const { card, settle, button, events, api, response } = await lectureActions(t)
  card(1, 'Открыть')
  await settle()
  const changed = response(1)
  changed.data.run_id = runB
  changed.data.can_resume = false
  api.check = () => changed
  button('Подключиться').onClick()
  await settle()
  assert.equal(button('Подключиться').disabled, true)
  button('Подключиться').onClick()
  await settle()
  assert.deepEqual(events.starts, [])
  assert.equal(events.prepared, 0)
  await button('Остановить лекцию').onClick()
  await settle()
  assert.deepEqual(events.ends, [[1, runB]])
})

test('a command for one displayed UUID cannot join another resumable run', async t => {
  const { card, settle, button, events, api, response } = await lectureActions(t)
  card(1, 'Открыть')
  await settle()
  api.check = () => snapshot('lectures/1/run-state', 'running', runB)
  button('Подключиться').onClick()
  await settle()
  assert.deepEqual(events.starts, [])
  assert.equal(events.prepared, 0)
  assert.equal(button('Подключиться').disabled, false)
  button('Подключиться').onClick()
  await settle()
  assert.deepEqual(events.starts, [[1, runB]])
  assert.equal(events.streams, 1)
})

test('409 between the check and POST releases the prepared camera and rechecks once without replay', async t => {
  const { card, states, api, events, view, settle } = await lectureActions(t)
  api.start = () => {
    states.set(1, 'none')
    throw { response: { status: 409 } }
  }
  card(1, 'Подключиться')
  await settle()
  assert.deepEqual(events.checks, [1, 1])
  assert.deepEqual(events.starts, [[1, runA]])
  assert.equal(events.prepared, 1)
  assert.equal(events.releases, 1)
  assert.equal(events.streams, 0)
  assert.equal(view.camera().autoPreview, false)
})

for (const invalid of [{ lecture_id: 2 }, { run_id: runB }, { run_id: null }, { ok: false }]) {
  test(`no video socket for an invalid start confirmation ${JSON.stringify(invalid)}`, async t => {
    const { card, settle, button, api, events, view } = await lectureActions(t)
    api.start = () => ({ data: { ok: true, lecture_id: 1, run_id: runA, ...invalid } })
    card(1, 'Подключиться')
    await settle()
    assert.equal(events.streams, 0)
    assert.equal(events.releases, 1)
    assert.equal(view.camera().autoPreview, false)
    assert.ok(button('Повторить проверку'))
    assert.equal(button(summaryCsv).disabled, true)
  })
}

test('invalid lookup or timeout keeps camera and exports closed until an explicit read-only retry', async t => {
  const { api, card, button, events, view, settle, response } = await lectureActions(t)
  const invalid = response(1)
  invalid.data.run_id = 'not-a-uuid'
  api.check = () => invalid
  card(1, 'Подключиться')
  await settle()
  let timeout
  api.check = (_, options) => { timeout = options.timeout; throw new Error('timeout') }
  button('Повторить проверку').onClick()
  await settle()
  assert.equal(timeout, 8000)
  assert.equal(view.camera().autoPreview, false)
  assert.equal(button(summaryCsv).disabled, true)
  api.check = responseId => response(responseId)
  button('Повторить проверку').onClick()
  await settle()
  assert.deepEqual(events.checks, [1, 1, 1])
  assert.ok(button('Подключиться'))
  assert.equal(events.prepared, 0)
  assert.deepEqual(events.starts, [])
})

for (const step of ['prepare', 'start']) {
  test(`leaving during ${step} prevents a stale continuation from starting the next card`, async t => {
    const { api, card, back, settle, events, view, button } = await lectureActions(t)
    const delayed = deferred()
    api[step] = () => delayed.promise
    card(1, 'Подключиться')
    await settle()
    back()
    card(2, 'Открыть')
    await settle()
    delayed.resolve({ data: { ok: true, lecture_id: 1, run_id: runA } })
    await settle()
    assert.equal(events.streams, 0)
    assert.equal(events.starts.length, step === 'prepare' ? 0 : 1)
    assert.deepEqual(events.checks, [1, 2])
    assert.equal(view.camera().autoPreview, false)
    assert.ok(button('Повторить остановку'))
    assert.equal(button(summaryCsv).disabled, true)
  })
}

test('after A → B → A, neither a stale response nor a stale handler can enable an action', async t => {
  const { card, back, api, button, events, settle, response, view } = await lectureActions(t)
  const requests = [deferred(), deferred(), deferred()]
  api.check = () => requests[events.checks.length - 1].promise
  card(1, 'Открыть')
  requests[0].resolve(response(1))
  await settle()
  const oldJoin = button('Подключиться').onClick
  const oldEnd = button('Остановить лекцию').onClick
  back()
  card(2, 'Открыть')
  back()
  card(1, 'Открыть')
  requests[1].reject(new Error('503'))
  await settle()
  oldJoin()
  await oldEnd()
  assert.equal(view.camera().autoPreview, false)
  assert.equal(button(summaryCsv).disabled, true)
  requests[2].resolve(response(1, 'completed'))
  await settle()
  oldJoin()
  await oldEnd()
  assert.deepEqual(events.checks, [1, 2, 1])
  assert.deepEqual(events.ends, [])
  assert.equal(events.prepared, 0)
  assert.equal(button(summaryCsv).disabled, false)
})

for (const state of ['cleanup_pending', 'completed', 'unavailable']) {
  test(`a delayed stop resumes exactly the selected B lookup with state ${state}`, async t => {
    const { api, card, back, button, settle, events, response, view } = await lectureActions(t)
    const stopped = deferred()
    api.end = () => stopped.promise
    api.check = id => {
      if (id === 2 && state === 'unavailable') throw new Error('503')
      return response(id, id === 2 ? state : 'running')
    }
    card(1, 'Открыть')
    await settle()
    button('Остановить лекцию').onClick()
    await settle()
    back()
    card(2, 'Открыть')
    stopped.resolve({ data: { lecture_id: 1, run_id: runA } })
    await settle()
    assert.equal(view.camera().autoPreview, false)
    assert.deepEqual(events.checks, [1, 2])
    assert.deepEqual(events.ends, [[1, runA]])
    if (state === 'completed') {
      assert.deepEqual(events.saved.map(x => x.run), [runA, runB])
      assert.equal(button(sessionCsv).disabled, false)
    } else {
      assert.ok(button(state === 'unavailable' ? 'Повторить проверку' : 'Повторить остановку'))
      assert.equal(button(summaryCsv).disabled, true)
    }
  })
}

for (const mode of ['503', 'lost', 'read-timeout']) {
  test(`A's ${mode} keeps its UUID and offers a way back from B`, async t => {
    const { api, card, back, view, button, settle, events, states, saved } = await lectureActions(t)
    const gate = deferred()
    if (mode === 'read-timeout') api.read = () => gate.promise
    else api.end = () => gate.promise
    card(1, 'Открыть')
    await settle()
    button('Остановить лекцию').onClick()
    await settle()
    back()
    card(2, 'Открыть')
    if (mode === 'read-timeout') view.tick(15_000)
    else gate.reject(new Error(mode))
    await settle()
    assert.equal(button(summaryCsv).disabled, true)
    assert.equal(view.camera().autoPreview, false)
    assert.deepEqual(events.checks, [1, 2])
    states.set(1, mode === '503' ? 'stopping' : 'completed')
    api.read = saved
    button('Вернуться к остановке').onClick()
    await settle()
    if (mode === '503') {
      api.end = () => ({ data: { lecture_id: 1, run_id: runA } })
      await button('Повторить остановку').onClick()
      await settle()
    }
    if (mode === 'read-timeout') gate.resolve(saved(2, runB))
    await settle()
    assert.deepEqual(events.ends, mode === '503' ? [[1, runA], [1, runA]] : [[1, runA]])
    await button(sessionCsv).onClick()
    assert.deepEqual(events.files, [['100']])
  })
}

for (const file of [sessionCsv, summaryCsv]) {
  test(`pending ${file} cannot download after navigation and a new stop`, async t => {
    const { api, card, states, back, events, saved, button, settle } = await lectureActions(t)
    states.set(1, 'completed')
    card(1, 'Открыть')
    await settle()
    const gate = deferred()
    api.read = () => gate.promise
    const download = button(file).onClick
    const pending = download()
    const signal = events.saved.at(-1).signal
    back()
    card(2, 'Открыть')
    await settle()
    assert.ok(signal.aborted)
    api.read = saved
    await button('Повторить остановку').onClick()
    await settle()
    gate.resolve(saved(1, runA))
    await pending
    await download()
    assert.deepEqual(events.files, [])
    await button(file).onClick()
    assert.deepEqual(events.files, file === sessionCsv ? [['200']] : [{ 1: ['100'], 2: ['200'] }])
  })
}

const retryCamera = 'Подключить видео повторно'
const endLecture = 'Остановить лекцию'

async function localStream(t) {
  const ui = await lectureActions(t)
  ui.card(1, 'Подключиться')
  await ui.settle()
  assert.deepEqual(ui.events.starts, [[1, runA]])
  assert.equal(ui.events.streams, 1)
  assert.equal(ui.view.camera().getRunId(), runA)
  return ui
}

function disconnect(ui) {
  ui.view.camera().onStateChange('error')
  ui.view.flush()
  assert.equal(ui.button(retryCamera).disabled, false)
  return ui.button(retryCamera).onClick
}

function denyResume(ui, reason) {
  const denied = ui.response(1)
  denied.data.can_resume = false
  if (reason) denied.data.resume_block_reason = reason
  ui.api.check = () => denied
}

async function online(ui) {
  ui.view.online()
  ui.view.tick(0)
  await ui.settle()
}

const archiveMessage = ui => ui.view.find(node =>
  node.props.role === 'status' && /архив/i.test(node.props.children))?.children

test('archive outages preserve a live sender until permission is actually revoked', async t => {
  const ui = await localStream(t)
  const { events, button, view } = ui
  denyResume(ui, 'archive_unavailable')
  await online(ui)
  assert.match(archiveMessage(ui), /съёмка продолжается/i)
  assert.equal(button(endLecture).disabled, false)
  ui.api.check = id => ui.response(id)
  await online(ui)
  assert.equal(archiveMessage(ui), undefined)
  ui.back()
  denyResume(ui, 'archive_unavailable')
  ui.card(1, 'Открыть')
  await ui.settle()
  assert.match(archiveMessage(ui), /съёмка продолжается/i)
  assert.equal(events.releases, 0)
  assert.equal(events.prepared, 1)
  assert.equal(events.streams, 1)
  assert.deepEqual(events.starts, [[1, runA]])
  assert.equal(button(retryCamera), undefined)
  denyResume(ui) // can_resume stays false, only the temporary exception disappeared.
  await online(ui)
  assert.equal(archiveMessage(ui), undefined)
  assert.equal(events.releases, 1)
  assert.equal(view.camera().getRunId(), runA)
  assert.equal(button(endLecture).disabled, false)
})

test('a stream lost during an archive outage must wait for a fresh confirmation', async t => {
  const ui = await localStream(t)
  denyResume(ui, 'archive_unavailable')
  await online(ui)
  ui.view.camera().onStateChange('connecting')
  ui.view.flush()
  assert.equal(ui.events.releases, 1)
  assert.match(archiveMessage(ui), /обновить/i)
  assert.equal(ui.button(retryCamera), undefined)
  assert.equal(ui.button(endLecture).disabled, false)
  ui.api.check = id => ui.response(id)
  await online(ui)
  assert.equal(archiveMessage(ui), undefined)
  assert.equal(ui.events.streams, 1)
  await ui.button(retryCamera).onClick()
  await ui.settle()
  assert.equal(ui.events.streams, 2)
  assert.deepEqual(ui.events.starts, [[1, runA]])
})

test('a fresh tab cannot join during an archive outage and recovery requires an explicit join', async t => {
  const ui = await lectureActions(t)
  denyResume(ui, 'archive_unavailable')
  ui.card(1, 'Подключиться')
  await ui.settle()
  assert.match(archiveMessage(ui), /обновить/i)
  assert.equal(ui.button('Подключиться').disabled, true)
  assert.equal(ui.button(endLecture).disabled, false)
  ui.api.check = id => ui.response(id)
  await online(ui)
  assert.equal(archiveMessage(ui), undefined)
  assert.equal(ui.events.prepared, 0)
  assert.deepEqual(ui.events.starts, [])
  assert.equal(ui.button('Подключиться').disabled, false)
  ui.button('Подключиться').onClick()
  await ui.settle()
  assert.deepEqual(ui.events.starts, [[1, runA]])
})

test('reopening a disconnected local run with can_resume=false cannot restart video', async t => {
  const ui = await localStream(t)
  const { card, back, events, button, settle, view } = ui
  const stale = disconnect(ui)
  back()
  denyResume(ui)
  card(1, 'Открыть')
  await settle()
  await stale()
  await button(retryCamera)?.onClick()
  await settle()
  assert.equal(events.streams, 1, 'a forbidden retry must not call sender.start a second time')
  assert.ok(!button(retryCamera) || button(retryCamera).disabled)
  assert.equal(events.prepared, 1)
  assert.equal(view.camera().autoPreview, false)
  assert.deepEqual(events.starts, [[1, runA]])
  assert.deepEqual(events.checks, [1, 1])
  assert.deepEqual(events.ends, [])
  assert.ok(view.find(node => node.props.role === 'status' && /съёмка прервана/i.test(node.props.children)))
  assert.equal(button(endLecture).disabled, false)
  await button(endLecture).onClick()
  await settle()
  assert.deepEqual(events.ends, [[1, runA]])
  assert.deepEqual(events.saved.map(x => [x.id, x.run]), [[1, runA]])
  assert.equal(button(sessionCsv).disabled, false)
  assert.equal(view.find(node => node.props.role === 'status' && /съёмка прервана/i.test(node.props.children)), undefined)
})

function replacedInOtherTab(ui) {
  ui.api.check = id => id === 1 ? snapshot('lectures/1/run-state', 'running', runB) : ui.response(id)
  ui.api.read = (id, run) => {
    const result = ui.saved(id, run)
    if (id === 1 && run === runB) result.data.observations[0].user.isu = '150'
    return result
  }
  ui.back()
  ui.card(1, 'Открыть')
}

test('summary retains A1 when another tab starts A2 without a local stop', async t => {
  const ui = await localStream(t)
  const { button, events, view, settle } = ui
  replacedInOtherTab(ui)
  await settle()
  assert.deepEqual(events.ends, [])
  assert.equal(button('Подключиться').disabled, false)
  button('Подключиться').onClick()
  await settle()
  assert.deepEqual(events.starts, [[1, runA], [1, runB]])
  assert.equal(view.camera().getRunId(), runB)
  await button(endLecture).onClick()
  await settle()
  assert.deepEqual(events.ends, [[1, runB]])
  await button(sessionCsv).onClick()
  await button(summaryCsv).onClick()
  assert.deepEqual(events.files, [['150'], { 1: ['100', '150'] }])
  assert.deepEqual(events.saved.slice(-2).map(x => [x.id, x.run]), [[1, runA], [1, runB]])
})

test('video retry rechecks A1 once, ignores duplicate and stale clicks, keeps a healthy stream on reopen', async t => {
  const ui = await localStream(t)
  const { events, button, card, back, settle, view, api, response } = ui
  const retry = disconnect(ui)
  const check = deferred()
  const opening = deferred()
  api.check = () => check.promise
  api.connect = () => opening.promise
  const first = retry()
  retry()
  await settle()
  assert.deepEqual(events.checks, [1, 1])
  assert.equal(events.streams, 1)
  assert.equal(button(endLecture).disabled, true)
  check.resolve(response(1))
  await settle()
  retry()
  assert.equal(events.streams, 2)
  opening.resolve()
  await first
  await settle()
  await retry()
  assert.equal(button(retryCamera), undefined)
  assert.equal(view.camera().getRunId(), runA)
  assert.deepEqual(events.checks, [1, 1])
  back()
  card(1, 'Открыть')
  await settle()
  assert.deepEqual(events.checks, [1, 1, 1])
  assert.equal(events.releases, 0)
  assert.equal(events.streams, 2)
  assert.deepEqual(events.starts, [[1, runA]])
  assert.deepEqual(events.ends, [])
})

for (const state of ['denied', 'timeout', 'wrong-lecture', 'replaced', 'completed', 'none', 'stopping', 'cleanup_pending']) {
  test(`video retry never opens the camera on ${state} or redirects A1 to A2`, async t => {
    const ui = await localStream(t)
    const { api, button, view, events, settle, response } = ui
    const retry = disconnect(ui)
    let timeout
    if (state === 'denied') denyResume(ui)
    else api.check = (_, options) => {
      if (state === 'timeout') {
        timeout = options.timeout
        throw new Error('timeout')
      }
      if (state === 'wrong-lecture') return response(2, 'running')
      if (state === 'replaced') return snapshot('lectures/1/run-state', 'running', runB)
      return response(1, state)
    }
    await retry()
    await settle()
    await retry()
    assert.deepEqual(events.checks, [1, 1])
    assert.equal(view.camera().autoPreview, false)
    assert.equal(events.streams, 1)
    assert.equal(events.prepared, 1)
    assert.deepEqual(events.starts, [[1, runA]])
    assert.deepEqual(events.ends, [])
    if (state === 'timeout' || state === 'wrong-lecture') {
      if (state === 'timeout') assert.equal(timeout, 8000)
      api.check = id => response(id)
      await button('Повторить проверку').onClick()
      await settle()
      assert.equal(button(retryCamera).disabled, false)
      assert.equal(events.streams, 1)
    } else if (state === 'replaced') {
      assert.equal(button('Подключиться').disabled, false)
      assert.equal(view.camera().getRunId(), null)
    } else if (state === 'completed') {
      assert.deepEqual(events.saved.map(x => x.run), [runA])
      assert.equal(button(sessionCsv).disabled, false)
    } else if (state === 'denied') {
      assert.equal(button(endLecture).disabled, false)
      assert.ok(!button(retryCamera) || button(retryCamera).disabled)
    }
  })
}

test('late permission for A1 cannot start video after leaving and opening A2', async t => {
  const ui = await localStream(t)
  const { api, events, settle, button, response, view } = ui
  const retry = disconnect(ui)
  const check = deferred()
  let signal
  api.check = (_, options) => { signal = options.signal; return check.promise }
  const attempt = retry()
  replacedInOtherTab(ui)
  await settle()
  assert.equal(signal.aborted, true)
  button('Подключиться').onClick()
  await settle()
  check.resolve(response(1))
  await attempt
  await retry()
  await settle()
  assert.equal(view.camera().getRunId(), runB)
  assert.deepEqual(events.starts, [[1, runA], [1, runB]])
  assert.equal(events.streams, 2)
  assert.equal(events.prepared, 2)
  assert.deepEqual(events.ends, [])
})

for (const problem of ['running', 'read error', 'wrong run', 'wrong lecture', 'wrong observation']) {
  test(`summary retries unavailable A1 (${problem}) without changing A2`, async t => {
    const ui = await localStream(t)
    const { api, events, button, settle, view } = ui
    replacedInOtherTab(ui)
    const read = api.read
    api.read = (id, run) => {
      if (run !== runA) return read(id, run)
      if (problem === 'read error') throw new Error('503')
      if (problem === 'wrong run') return read(id, runB)
      if (problem === 'wrong lecture') return read(2, run)
      const result = read(id, run)
      if (problem === 'wrong observation') result.data.observations[0].run_id = runB
      else result.data.state = 'running'
      return result
    }
    await settle()
    button('Подключиться').onClick()
    await settle()
    assert.equal(view.camera().getRunId(), runB)
    assert.equal(button(endLecture).disabled, false)
    await button(endLecture).onClick()
    await settle()
    await button(summaryCsv).onClick()
    assert.deepEqual(events.files, [])
    assert.match(events.alerts.at(-1), problem === 'running' ? /завершает/ : problem === 'read error' ? /503/ : /другого запуска/)
    await button(sessionCsv).onClick()
    assert.deepEqual(events.files, [['150']])
    api.read = read
    await button(summaryCsv).onClick()
    assert.deepEqual(events.files, [['150'], { 1: ['100', '150'] }])
    assert.deepEqual(events.ends, [[1, runB]])
  })
}

test('late subscription read for A1 cannot change attendance, status or stop target of A2', async t => {
  const sockets = []
  class Socket {
    static OPEN = 1
    readyState = 1
    constructor() { sockets.push(this) }
    close() {}
    send(text) {
      const request = JSON.parse(text)
      if (request.action === 'subscribe') this.onmessage({ data: JSON.stringify({ ...request, type: 'subscribed' }) })
    }
  }
  // Hold the first subscription read across the change of UUID.
  const gate = deferred()
  const ui = await lectureActions(t, Socket)
  const { api, events, button, view, settle } = ui
  api.read = () => gate.promise
  ui.card(1, 'Подключиться')
  await settle()
  const earlier = events.saved[0]
  assert.equal(earlier.run, runA)
  replacedInOtherTab(ui)
  await settle()
  button('Подключиться').onClick()
  await settle()
  assert.equal(earlier.signal.aborted, true)
  gate.resolve(ui.saved(1, runA))
  await settle()
  assert.equal(sockets.length, 2)
  assert.equal(view.find(node => node.props.className === 'badge').children, 1)
  assert.ok(view.find(node => node.type === 'strong' && node.props.children[0] === '150'))
  assert.equal(view.find(node => node.props.className === 'lecture-status').children[1].props.children, 'Идёт')
  assert.equal(view.camera().getRunId(), runB)
  assert.equal(button(endLecture).disabled, false)
  await button(endLecture).onClick()
  await settle()
  assert.deepEqual(events.ends, [[1, runB]])
})

test('summary deduplicates students across runs, retains other lectures and supports empty A2', async t => {
  const ui = await localStream(t)
  const { api, button, settle, events, states, card, back } = ui
  replacedInOtherTab(ui)
  const read = api.read
  const other = '01234567-89ab-4cde-8123-456789abcded'
  api.check = id => snapshot(`lectures/${id}/run-state`, states.get(id), id === 1 ? runB : other)
  api.read = (id, run) => {
    const result = read(id, run)
    if (run === runB) result.data.observations.push(...ui.saved(id, run).data.observations)
    return result
  }
  await settle()
  button('Подключиться').onClick()
  await settle()
  await button(endLecture).onClick()
  await settle()
  states.set(1, 'completed')
  states.set(2, 'completed')
  for (const id of [1, 2, 1]) {
    back()
    card(id, 'Открыть')
    await settle()
  }
  await button(summaryCsv).onClick()
  assert.deepEqual(events.files, [{ 1: ['100', '150'], 2: ['200'] }])
  api.read = (id, run) => {
    const result = read(id, run)
    if (run === runB) result.data.observations = []
    return result
  }
  await button(sessionCsv).onClick()
  await button(summaryCsv).onClick()
  assert.deepEqual(events.files.slice(1), [[], { 1: ['100'], 2: ['200'] }])
  assert.deepEqual(events.ends, [[1, runB]])
})

test('leaving during camera recovery cancels it and a late error cannot stop A2', async t => {
  const ui = await localStream(t)
  const { api, events, settle, view, button } = ui
  const opening = deferred()
  api.connect = () => opening.promise
  const recovery = disconnect(ui)()
  await settle()
  assert.equal(events.streams, 2)
  replacedInOtherTab(ui)
  await settle()
  api.connect = undefined
  button('Подключиться').onClick()
  await settle()
  const releases = events.releases
  opening.reject(new Error('cancelled'))
  await recovery
  await settle()
  assert.equal(events.releases, releases)
  assert.equal(events.streams, 3)
  assert.deepEqual(events.alerts, [])
  assert.equal(view.camera().getRunId(), runB)
  assert.equal(button(endLecture).disabled, false)
})

test('replaced A1 with a lost stop response cannot block A2 or a later stop', async t => {
  const ui = await localStream(t)
  const { api, button, events, settle, view } = ui
  const end = api.end
  api.end = () => { throw new Error('lost') }
  await button(endLecture).onClick()
  await settle()
  assert.ok(button('Повторить остановку'))
  api.end = end
  replacedInOtherTab(ui)
  const read = api.read
  const gate = deferred()
  api.read = (id, run) => run === runA ? gate.promise : read(id, run)
  await settle()
  assert.equal(button('Подключиться').disabled, false)
  button('Подключиться').onClick()
  await settle()
  assert.equal(view.camera().getRunId(), runB)
  await button(endLecture).onClick()
  await settle()
  assert.deepEqual(events.ends, [[1, runA], [1, runB]])
  const pending = button(summaryCsv).onClick()
  const earlier = events.saved.at(-1)
  assert.equal(earlier.run, runA)
  ui.back()
  ui.card(2, 'Открыть')
  await settle()
  await button('Повторить остановку').onClick()
  await settle()
  assert.ok(earlier.signal.aborted)
  gate.resolve(read(1, runA))
  await pending
  assert.deepEqual(events.files, [])
  await button(summaryCsv).onClick()
  assert.deepEqual(events.files, [{ 1: ['100', '150'], 2: ['200'] }])
})

test('denial before the socket reports its disconnect cancels automatic recovery but preserves A1', async t => {
  const ui = await localStream(t)
  const { card, back, events, button, settle, view } = ui
  back()
  denyResume(ui)
  card(1, 'Открыть')
  await settle()
  assert.equal(events.releases, 1)
  assert.equal(events.streams, 1)
  assert.equal(view.camera().getRunId(), runA)
  assert.equal(view.camera().disabled, true)
  assert.equal(button(endLecture).disabled, false)
  assert.deepEqual(events.ends, [])
})

test('late journal A after B, failure and retry cannot activate a camera or replace the selected roster', async t => {
  const calls = []
  const view = renderComponent('../src/components/LectureView.tsx', {
    './TeacherLectureList': { default: 'TeacherLectureList', __esModule: true },
    '../services/api': {
      getLectureJournal: (id, run, signal) => {
        const gate = deferred()
        calls.push({id, run, signal, ...gate})
        return gate.promise
      },
    },
    axios: {
      create: () => ({ interceptors: { request: { use() {} } }, get: async url => snapshot(url) }),
    },
  })
  t.after(() => view.unmount())
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); view.flush() }
  const open = id => { view.find(node => node.type === 'TeacherLectureList').onOpen({ id }); view.flush() }
  const roster = () => view.find(node => node.type === 'LectureJournalTable')?.journal
  const data = lecture_id => ({ data: { lecture_id, scope:'lecture', state:'scheduled', run:null, groups:[],items:[] } })
  open(1)
  await settle()
  assert.equal(view.camera().autoPreview,false)
  view.find(node => node.props.className === 'btn workspace-back').onClick()
  view.flush()
  open(2)
  await settle()
  assert.equal(calls[0].signal.aborted,true)
  calls[1].reject(new Error('503'))
  await settle()
  assert.equal(roster(),undefined)
  view.find(node => node.type === 'button' && node.props.children === 'Повторить').onClick()
  view.flush()
  calls[2].resolve(data(2))
  await settle()
  assert.equal(roster().lecture_id,2)
  calls[0].resolve(data(1))
  await settle()
  assert.equal(roster().lecture_id,2)
  assert.deepEqual(calls.map(c=>[c.id,c.run]),[[1,undefined],[2,undefined],[2,undefined]])
  assert.equal(view.camera().autoPreview,false)
})

test('300 seconds of silence rechecks one subscription and restores the missing HTTP observation', async t => {
  const sockets = []
  class Socket {
    static OPEN = 1
    readyState = 1
    constructor() { sockets.push(this) }
    close() {}
    send(text) {
      const request = JSON.parse(text)
      if (request.action === 'subscribe') this.onmessage({ data: JSON.stringify({ ...request, type: 'subscribed' }) })
    }
  }
  const ui = await lectureActions(t, Socket)
  const { api, events, view, settle } = ui
  api.read = (id,run) => {
    const saved = ui.saved(id,run)
    saved.data.state='running'
    if (events.saved.length === 1) saved.data.observations = []
    return saved
  }
  ui.card(1,'Подключиться')
  await settle()
  const count = () => view.find(node => node.props.className === 'badge').children
  assert.equal(count(),0)
  view.tick(299999)
  assert.equal(events.saved.length,1)
  view.tick(1001)
  await settle()
  assert.equal(count(),1)
  assert.equal(events.saved.length,2)
  assert.equal(sockets.length,1)
  assert.equal(events.starts.length,1)
  assert.equal(events.streams,1)
  assert.equal(events.prepared,1)
  assert.equal(events.ends.length,0)
})

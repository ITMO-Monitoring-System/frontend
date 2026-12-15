import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { CameraStream, canQueueJpeg, JPEG_QUEUE_BUDGET, JPEG_SINGLE_FRAME_LIMIT } from '../src/services/cameraStream.ts'
import { addObservation, presenceLabel } from '../src/utils/lecturePresence.ts'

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
    useEffect(effect, deps) {
      const i = cursor++
      if (!slots[i] || changed(slots[i].deps, deps)) {
        const previous = slots[i]
        slots[i] = { deps }
        pendingEffects.push(() => { previous?.cleanup?.(); slots[i].cleanup = effect() })
      }
    },
    useContext: () => null,
    useImperativeHandle() {},
    forwardRef: render => props => render(props, null),
  }
  hooks.useLayoutEffect = hooks.useEffect
  const setTimeout = (callback, delay) => {
    const id = nextTimer++
    timers.set(id, { callback, at: now + delay })
    return id
  }
  const window = {
    location: { origin: 'https://example.test', protocol: 'https:', host: 'example.test' },
    devicePixelRatio: host.dpr ?? 1, setTimeout, clearTimeout: id => timers.delete(id),
    setInterval: setTimeout, clearInterval: id => timers.delete(id),
    addEventListener() {}, removeEventListener() {}, scrollY: 0, scrollTo() {},
    requestAnimationFrame: callback => setTimeout(callback, host.animationFrameMs ?? 0),
    cancelAnimationFrame: id => timers.delete(id),
  }
  const modules = {
    react: hooks,
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    axios: { create: () => ({ interceptors: { request: { use() {} } } }) },
    './CameraSender': { default: 'CameraSender', __esModule: true },
    ...extraModules,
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
    workspaceExports.default, workspaceExports.LectureAttendanceItem, workspaceExports.LectureVideoPlaceholder,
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
    document: { createElement: () => canvas }, HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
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
  let run = 'first'
  const view = renderComponent('../src/components/LectureView.tsx', {
    './TeacherLectureList': { default: 'TeacherLectureList', __esModule: true },
    '../services/api': {
      getRunObservations: (id, runId, signal) =>
        new Promise(resolve => reads.push({ id, runId, signal, resolve })),
    },
    '../utils/lecturePresence': { addObservation, presenceLabel },
    '../utils/lectureStatusSync': { waitForLectureStatus: async () => true },
    '../utils/exportXlsx': {
      exportAttendanceToXlsx: rows => exports.push(JSON.parse(JSON.stringify(rows))),
      exportSessionsToXlsx: sessions => lectureExports.push([...sessions[9]]),
    },
    axios: {
      isAxiosError: () => false,
      create: () => ({ interceptors: { request: { use() {} } },
        post: async (url, body) => {
          if (!url.endsWith('/end')) return { data: { lecture_id: 9, run_id: run } }
          stopRuns.push(body.run_id)
          if (stopRuns.length === 1) throw new Error('Временная ошибка RabbitMQ')
          return { data: { archive_error: 'lecture_archive_stop_failed' } }
        } }),
    },
  }, {}, {
    WebSocket: EventsSocket, alert: message => alerts.push(message),
    sender: { prepare: async () => {}, start: async () => {}, stop() {}, isRunning: () => true },
  })
  t.after(() => view.unmount())
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); view.flush(); view.tick(0) }
  const choose = () => view.find(node => node.type === 'TeacherLectureList').onStart({ id: 9 })
  const button = label => view.find(node => node.type === 'button' && node.props.children === label)
  const count = () => view.find(node => node.type === 'span' && node.props.className === 'badge').children
  choose()
  await settle()
  sockets[0].open()
  assert.equal(reads.length, 0)
  sockets[0].ack()
  reads[0].resolve(reply('first', [item('first', '101', 0)]))
  await settle()
  assert.equal(count(), 1)

  sockets[0].close()
  view.tick(2000)
  sockets[1].open()
  sockets[1].ack()
  sockets[1].message(item('first', '101', 10))
  reads[1].resolve(reply('first', [item('first', '101', 0), item('first', '101', 10), item('first', '102', 4)]))
  await settle()
  assert.equal(count(), 2)

  view.camera().onStateChange('error')
  view.flush()
  await button('Подключить видео повторно').onClick()
  await settle()
  assert.equal(view.camera().getRunId(), 'first')
  assert.equal(button('Подключить видео повторно'), undefined)

  await button('Остановить лекцию').onClick()
  await settle()
  assert.match(view.find(node => node.props.role === 'alert').children, /Временная ошибка RabbitMQ/)
  assert.equal(view.camera().getRunId(), 'first')
  assert.equal(button('Подключить видео повторно'), undefined)
  await button('Повторить остановку').onClick()
  await settle()
  assert.deepEqual(stopRuns, ['first', 'first'])
  assert.match(view.find(node => node.props.role === 'alert').children, /архивацию лекции/)
  assert.equal(view.camera().getRunId(), null)
  assert.equal(reads[2].runId, 'first')
  assert.equal(view.find(node => node.props.className === 'lecture-status').children[1].props.children, 'Завершается')
  assert.equal(button('Скачать .csv (сессия)').disabled, true)
  assert.equal(button('Скачать .csv (по лекциям)').disabled, true)
  await button('Скачать .csv (сессия)').onClick()
  await button('Скачать .csv (по лекциям)').onClick()
  assert.equal(reads.length, 3)
  assert.deepEqual(exports, [])
  reads[2].resolve(reply('first', [item('first', '101', 10)]))
  await settle()
  assert.equal(button('Скачать .csv (сессия)').disabled, true)
  view.tick(2000)
  assert.equal(reads[3].runId, 'first')
  reads[3].resolve(reply('first', [item('first', '101', 10), item('first', '103', 15)], 'completed'))
  await settle()
  assert.equal(button('Скачать .csv (сессия)').disabled, false)
  assert.equal(count(), 3)
  const late = button('Скачать .csv (сессия)').onClick()
  reads[4].resolve(reply('first', [item('first', '101', 10), item('first', '103', 15)], 'completed'))
  await late
  assert.deepEqual(exports[0].map(row => [row.id, row.totalMs]), [['101', 10000], ['102', null], ['103', null]])
  const byLectures = button('Скачать .csv (по лекциям)').onClick()
  reads[5].resolve(reply('first', [item('first', '101', 10), item('first', '103', 15)], 'completed'))
  await byLectures
  assert.deepEqual(lectureExports, [['101', '102', '103']])
  const obsoleteExport = button('Скачать .csv (сессия)').onClick()
  run = 'second'
  choose()
  await settle()
  reads[6].resolve(reply('first', [item('first', '104', 20)], 'completed'))
  await obsoleteExport
  await settle()
  assert.equal(count(), 0)
  assert.equal(exports.length, 1)
  assert.deepEqual(alerts, [])
})

test('a pending start keeps the same lecture accessible and a failed start does not follow navigation', async t => {
  const alerts = []
  let rejectCamera
  const view = renderComponent('../src/components/LectureView.tsx', {
    './TeacherLectureList': { default: 'TeacherLectureList', __esModule: true },
    axios: {
      isAxiosError: () => false,
      create: () => ({ interceptors: { request: { use() {} } } }),
    },
  }, {}, {
    sender: { prepare: () => new Promise((_, reject) => { rejectCamera = reject }), stop() {} },
    alert: message => alerts.push(message),
  })
  t.after(() => view.unmount())
  const catalog = () => view.find(node => node.type === 'TeacherLectureList')
  const status = () => view.find(node => node.props.className === 'lecture-status').children[1].props.children
  const back = () => { view.find(node => node.props.className === 'btn workspace-back').onClick(); view.flush() }

  catalog().onStart({ id: 8 })
  view.flush()
  assert.equal(status(), 'Подключение')
  back()
  assert.equal(catalog().busy, true)
  assert.equal(catalog().activeId, 8)
  catalog().onOpen({ id: 8 })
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
    '../utils/lecturePresence': { addObservation, presenceLabel },
    '../utils/lectureStatusSync': { waitForLectureStatus: async () => true },
    '../utils/exportXlsx': {
      exportAttendanceToXlsx: rows => exports.push(Array.from(rows, row => row.id)),
    },
    axios: {
      isAxiosError: () => false,
      create: () => ({ interceptors: { request: { use() {} } },
        post: async url => url.endsWith('/end')
          ? { data: { archive_error: 'delayed' } }
          : { data: { run_id: 'run-a' } },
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
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); view.flush(); view.tick(0) }
  const catalog = () => view.find(node => node.type === 'TeacherLectureList')
  const visit = id => { catalog().onOpen({ id }); view.flush() }
  const back = () => { view.find(node => node.props.className === 'btn workspace-back').onClick(); view.flush() }
  const button = label => view.find(node => node.type === 'button' && node.props.children === label)
  const csv = () => button('Скачать .csv (сессия)')
  const count = () => view.find(node => node.props.className === 'badge').children
  const status = () => view.find(node => node.props.className === 'lecture-status').children[1].props.children
  const observation = isu => ({
    lecture_id: 1, run_id: 'run-a', user: { isu }, observed_at: '2026-03-01T10:00:00Z',
  })
  const completed = { data: { lecture_id: 1, run_id: 'run-a', state: 'completed', observations: [observation('102')] } }

  catalog().onStart({ id: 1 })
  await settle()
  const hint = view.find(node => node.props.className === 'workspace-attendance-empty').children[1].props.children
  assert.doesNotMatch(hint, /после запуска/)
  socket.onmessage({ data: JSON.stringify(observation('101')) })
  view.tick(0)
  assert.equal(count(), 1)
  back()
  visit(1)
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
  assert.equal(count(), 2)
  assert.equal(status(), 'Остановлена')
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
  const current = csv().onClick()
  reads[2].resolve(completed)
  await current
  assert.deepEqual(exports, [['101', '102']])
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
    receive(view, { id: 1, bbox: box }, frame(1, 0, () => samples.push('first')))
    view.renderOnly() // First observation committed; its canvas effect has not run yet.
    receive(view, nextIsEmpty ? null : { id: 1, bbox: moved }, frame(2, 0, () => samples.push('second')))
    view.flushEffects()
    assert.deepEqual(view.strokes, [pixels(box)])
    assert.deepEqual(samples, ['first'])
    view.flush()
    assert.deepEqual(samples, nextIsEmpty ? ['first'] : ['first', 'second'])
    view.tick(350)
    assert.deepEqual(samples, nextIsEmpty ? ['first'] : ['first', 'second'])
  })
}

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { canQueueJpeg, JPEG_QUEUE_BUDGET, JPEG_SINGLE_FRAME_LIMIT } from '../src/services/cameraStream.ts'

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
  const canvas = { style: {}, width: 0, height: 0, getContext: () => context, toBlob: callback => host.toBlob?.(callback) }
  const video = { srcObject: null, getBoundingClientRect: () => ({ width: 1920, height: 1080 }) }
  Object.assign(video, host.video)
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
  const setTimeout = (callback, delay) => {
    const id = nextTimer++
    timers.set(id, { callback, at: now + delay })
    return id
  }
  const window = {
    location: { origin: 'https://example.test', protocol: 'https:', host: 'example.test' },
    devicePixelRatio: 1, setTimeout, clearTimeout: id => timers.delete(id),
    setInterval: setTimeout, clearInterval: id => timers.delete(id),
    addEventListener() {}, removeEventListener() {}, cancelAnimationFrame() {},
  }
  const modules = {
    react: hooks,
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    axios: { create: () => ({ interceptors: { request: { use() {} } } }) },
    './CameraSender': { default: 'CameraSender', __esModule: true },
    ...extraModules,
  }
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
    WebSocket: { OPEN: 1 },
  }, { filename: file })
  const nodes = []
  function visit(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(visit); return }
    nodes.push(node)
    if (node.type === 'video' && node.props.ref) node.props.ref.current = video
    if (node.type === 'canvas' && node.props.ref) node.props.ref.current = canvas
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
    camera: () => nodes.find(node => node.type === 'CameraSender').props,
    flush, renderOnly, flushEffects,
    tick(ms) {
      const until = now + ms
      while (true) {
        const due = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        now = due[1].at; timers.delete(due[0]); due[1].callback(); flush()
      }
      now = until
    },
    timerCount: () => timers.size,
    unmount() { slots.forEach(slot => slot?.cleanup?.()) },
  }
}

function overlay(t) {
  const view = renderComponent('../src/components/LectureView.tsx')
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

test('each track has its own expiry and empty responses do not extend it', t => {
  const view = overlay(t)
  view.detect([{ id: 1, bbox: box }])
  view.tick(100)
  const second = [0.5, 0.2, 0.1, 0.1]
  view.detect([{ id: 2, bbox: second }])
  view.tick(200)
  view.detect([])
  view.tick(50)
  assert.deepEqual(view.strokes, [pixels(second)])
  view.tick(100)
  assert.deepEqual(view.strokes, [])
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
  const received = []
  const camera = {
    videoRef: { current: null }, devices: [], activeDeviceId: '', cameraMode: null,
    closeStream() {}, getCurrentStream: () => null,
  }
  const view = renderComponent('../src/components/CameraSender.tsx', {
    '../hooks/useCamera': { __esModule: true, default: () => camera },
    '../services/cameraStream': { CameraStream: class {
      constructor(options) { controller = options }
      stop() {} setFps() {}
    } },
  }, { getLectureId: () => 1, onLocalDetections: (...args) => received.push(JSON.parse(JSON.stringify(args))) })
  t.after(() => view.unmount())
  const send = payload => controller.onMessage({ data: JSON.stringify({ type: 'faces', frame_wh: [1920, 1080], ts: 1, ...payload }) })
  send({ faces: [box], tracks: [{ id: 1, bbox: box }, { id: 'bad', bbox: box }, { id: 2, bbox: [0, 0] }] })
  assert.deepEqual(received[0][3], [{ id: 1, bbox: box }])
  send({ faces: [], tracks: [] })
  assert.deepEqual(received[1][3], [])
  send({ faces: [box] })
  assert.equal(received[2][3], null) // JSON array representation of undefined.
})

test('only drawing fresh boxes records latency; holding and empty results do not', t => {
  const view = overlay(t)
  let draws = 0
  view.camera().onLocalDetections([box], [1920, 1080], 1, [{ id: 1, bbox: box }], () => draws++)
  view.flush()
  assert.equal(draws, 1)
  view.tick(100)
  view.camera().onLocalDetections([], [1920, 1080], 2, [], () => draws++)
  view.flush()
  view.tick(350)
  assert.equal(draws, 1)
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
    view.camera().onLocalDetections([box], [1920, 1080], 1, [{ id: 1, bbox: box }], () => samples.push('first'))
    view.renderOnly() // First observation committed; its canvas effect has not run yet.
    view.camera().onLocalDetections(nextIsEmpty ? [] : [moved], [1920, 1080], 2,
      nextIsEmpty ? [] : [{ id: 1, bbox: moved }], () => samples.push('second'))
    view.flushEffects()
    assert.deepEqual(view.strokes, [pixels(box)])
    assert.deepEqual(samples, ['first'])
    view.flush()
    assert.deepEqual(samples, nextIsEmpty ? ['first'] : ['first', 'second'])
    view.tick(350)
    assert.deepEqual(samples, nextIsEmpty ? ['first'] : ['first', 'second'])
  })
}

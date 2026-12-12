import assert from 'node:assert/strict'
import test from 'node:test'
import { CameraStream } from '../src/services/cameraStream.ts'

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }

class FakeSocket extends EventTarget {
  readyState = 0
  binaryType = 'blob'
  closeCalls = 0
  bufferedAmount = 0
  sent = []
  send(data) { this.sent.push(data) }
  open() {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }
  finishClose(code = 1006, reason = '') {
    this.readyState = 3
    this.dispatchEvent(Object.assign(new Event('close'), { code, reason }))
  }
  close() {
    this.closeCalls++
    this.readyState = 2
  }
  message(data) { this.dispatchEvent(new MessageEvent('message', { data })) }
}

function setup(t, overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const sockets = [], states = [], errors = [], captures = [], messages = []
  const stream = new CameraStream({
    prepare: async () => {},
    getUrl: () => 'wss://example.test/tracking/ws/stream?lecture_id=4',
    createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket },
    capture: async (socket, signal) => { captures.push({ socket, signal }) },
    onStateChange: state => states.push(state),
    onError: message => errors.push(message),
    onMessage: event => messages.push(event.data),
    ...overrides,
  })
  t.after(() => stream.stop())
  return { stream, sockets, states, errors, captures, messages }
}

test('a 3-second handshake succeeds at 1 FPS; changing to 5 FPS keeps the socket', async t => {
  const { stream, sockets, captures, errors } = setup(t)
  stream.setFps(1)
  const started = stream.start()
  await flush()
  t.mock.timers.tick(3000)
  await flush()
  assert.equal(captures.length, 0)
  sockets[0].open()
  await started
  await flush()
  assert.equal(captures.length, 1)
  t.mock.timers.tick(999)
  await flush()
  assert.equal(captures.length, 1)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(captures.length, 2)
  stream.setFps(5)
  t.mock.timers.tick(200)
  await flush()
  assert.equal(captures.length, 3)
  assert.equal(sockets.length, 1)
  assert.deepEqual(errors, [])
})

test('concurrent starts share both camera preparation and the handshake', async t => {
  let preparations = 0
  const { stream, sockets } = setup(t, { prepare: async () => { preparations++ } })
  const first = stream.start()
  assert.equal(stream.start(), first)
  await flush()
  assert.equal(preparations, 1)
  assert.equal(sockets.length, 1)
  sockets[0].open()
  await first
  await stream.start()
  assert.equal(sockets.length, 1)
})

test('an early close reports its code and server rejection instead of a timeout', async t => {
  const { stream, sockets, errors } = setup(t)
  const started = stream.start()
  const rejected = assert.rejects(started, /код 1008.*Лекция не запущена/)
  await flush()
  sockets[0].message(JSON.stringify({ type: 'error', error: 'lecture_not_started' }))
  sockets[0].finishClose(1008)
  await rejected
  assert.equal(errors.length, 1)
  assert.equal(stream.isRunning(), false)
})

test('a handshake error fails immediately and can be retried without a page reload', async t => {
  const { stream, sockets, states, errors } = setup(t)
  const first = stream.start()
  const rejected = assert.rejects(first, /ошибка соединения/)
  await flush()
  sockets[0].dispatchEvent(new Event('error'))
  await rejected
  const retry = stream.start()
  await flush()
  sockets[1].open()
  await retry
  assert.equal(stream.isRunning(), true)
  assert.deepEqual(states, ['connecting', 'error', 'connecting', 'sending'])
  assert.equal(errors.length, 1)
})

test('a real 10-second timeout releases the socket and permits a fresh start', async t => {
  const { stream, sockets } = setup(t)
  const first = stream.start()
  const rejected = assert.rejects(first, /за 10 секунд/)
  await flush()
  t.mock.timers.tick(10_000)
  await rejected
  assert.equal(sockets[0].closeCalls, 1)
  const retry = stream.start()
  await flush()
  sockets[1].open()
  await retry
  assert.equal(stream.isRunning(), true)
})

test('cancelling while camera permission is pending does not open a socket later', async t => {
  let finishPrepare
  const { stream, sockets, states, errors } = setup(t, {
    prepare: () => new Promise(resolve => { finishPrepare = resolve }),
  })
  const started = stream.start()
  const rejected = assert.rejects(started, { name: 'AbortError' })
  await flush()
  stream.stop()
  await rejected
  finishPrepare()
  await flush()
  assert.equal(sockets.length, 0)
  assert.deepEqual(states, ['connecting', 'idle'])
  assert.deepEqual(errors, [])
})

test('cancelled handshake and late events from its socket cannot affect a new start', async t => {
  const { stream, sockets, messages, errors } = setup(t)
  const first = stream.start()
  const rejected = assert.rejects(first, { name: 'AbortError' })
  await flush()
  const old = sockets[0]
  stream.stop()
  const retry = stream.start()
  await flush()
  sockets[1].open()
  await retry
  await rejected
  old.finishClose(1006)
  old.message('old response')
  old.dispatchEvent(new Event('error'))
  assert.equal(stream.isRunning(), true)
  assert.deepEqual(messages, [])
  assert.deepEqual(errors, [])
})

test('an unexpected disconnect stops capture and allows reconnecting', async t => {
  const { stream, sockets, captures, states, errors } = setup(t)
  const first = stream.start()
  await flush()
  sockets[0].open()
  await first
  await flush()
  sockets[0].finishClose(1006, 'network lost')
  t.mock.timers.tick(2000)
  await flush()
  assert.equal(captures.length, 1)
  assert.equal(captures[0].signal.aborted, true)
  assert.match(errors[0], /код 1006.*network lost/)
  assert.equal(states.at(-1), 'error')
  const retry = stream.start()
  await flush()
  sockets[1].open()
  await retry
  assert.equal(stream.isRunning(), true)
})

for (const cancel of ['none', 'stop', 'new run']) {
  test(`automatic camera reconnect in the same run with cancellation by ${cancel}`, async t => {
    let url = 'wss://example.test/stream?lecture_id=4&run_id=first'
    const addresses = []
    const { stream, states, captures, messages } = setup(t, {
      getUrl: () => url, reconnectDelayMs: 1000,
      createSocket: address => { addresses.push([address, new FakeSocket()]); return addresses.at(-1)[1] },
    })
    const started = stream.start()
    await flush()
    const old = addresses[0][1]
    old.open()
    await started
    await flush()
    old.finishClose()
    assert.equal(captures[0].signal.aborted, true)
    if (cancel === 'stop') stream.stop()
    if (cancel === 'new run') url = url.replace('first', 'second')
    t.mock.timers.tick(1000)
    await flush()
    if (cancel !== 'none') {
      assert.equal(addresses.length, 1)
      assert.equal(stream.isRunning(), false)
      return
    }
    assert.equal(addresses[1][0], addresses[0][0])
    assert.equal(states.at(-1), 'connecting')
    const replacement = addresses[1][1]
    replacement.open()
    await flush()
    old.message('late')
    replacement.message('fresh')
    assert.equal(stream.isRunning(), true)
    assert.deepEqual(messages, ['fresh'])
  })
}

test('slow JPEG encoding cannot accumulate overlapping captures', async t => {
  let finishCapture
  let calls = 0
  const { stream, sockets } = setup(t, {
    capture: () => {
      calls++
      return new Promise(resolve => { finishCapture = resolve })
    },
  })
  const started = stream.start()
  await flush()
  sockets[0].open()
  await started
  await flush()
  t.mock.timers.tick(2000)
  await flush()
  assert.equal(calls, 1)
  finishCapture()
  await flush()
  t.mock.timers.tick(200)
  await flush()
  assert.equal(calls, 2)
  finishCapture()
})

test('an old encoding failure cannot stop the next connection', async t => {
  let rejectOldCapture
  let calls = 0
  const { stream, sockets, errors } = setup(t, {
    capture: () => ++calls === 1
      ? new Promise((_, reject) => { rejectOldCapture = reject })
      : Promise.resolve(),
  })
  const first = stream.start()
  await flush()
  sockets[0].open()
  await first
  await flush()
  stream.stop()
  const retry = stream.start()
  await flush()
  sockets[1].open()
  await retry
  rejectOldCapture(new Error('stale encoding error'))
  await flush()
  assert.equal(stream.isRunning(), true)
  assert.deepEqual(errors, [])
})

test('late camera preparation failure after cancellation cannot affect a retry', async t => {
  let rejectOldPrepare
  let calls = 0
  const { stream, sockets, errors } = setup(t, {
    prepare: () => ++calls === 1
      ? new Promise((_, reject) => { rejectOldPrepare = reject })
      : Promise.resolve(),
  })
  const first = stream.start()
  const rejected = assert.rejects(first, { name: 'AbortError' })
  await flush()
  stream.stop()
  const retry = stream.start()
  await flush()
  sockets[0].open()
  await retry
  await rejected
  rejectOldPrepare(new Error('old camera error'))
  await flush()
  assert.equal(stream.isRunning(), true)
  assert.deepEqual(errors, [])
})

test('sender reports actual ticks and busy-capture skips while encoding is still pending', async t => {
  let finishCapture
  const { stream, sockets, captures } = setup(t, {
    capture: (socket, signal, stats) => {
      captures.push({ socket, signal, stats })
      stats.encode_attempts++
      return new Promise(resolve => { finishCapture = resolve })
    },
  })
  stream.setFps(15)
  const started = stream.start()
  await flush()
  sockets[0].open()
  await started
  await flush()
  t.mock.timers.tick(10_000)
  await flush()
  const [report] = sockets[0].sent.map(JSON.parse)
  assert.equal(report.type, 'camera_sender_stats')
  assert.equal(report.report_seq, 1)
  assert.equal(report.selected_fps, 15)
  assert.ok(report.uptime_ms >= 0)
  assert.ok(report.scheduler.ticks > 0)
  assert.equal(report.scheduler.ticks, report.scheduler.skipped_capture_busy)
  assert.equal(report.scheduler.initial_capture_requests, 1)
  assert.equal(report.scheduler.capture_started, 1)
  assert.equal(report.capture.encode_attempts, 1)
  assert.equal(captures.length, 1)
  finishCapture()
  await flush()
})

test('reconnect resets report numbers, scheduler and capture counters; late old capture stays isolated', async t => {
  const oldStats = []
  const { stream, sockets } = setup(t, {
    capture: (_socket, _signal, stats) => {
      oldStats.push(stats)
      return new Promise(() => {})
    },
  })
  let started = stream.start()
  await flush()
  sockets[0].open()
  await started
  await flush()
  oldStats[0].frames_sent = 7
  t.mock.timers.tick(10_000)
  await flush()
  t.mock.timers.tick(10_000)
  await flush()
  const firstReports = sockets[0].sent.map(JSON.parse)
  assert.deepEqual(firstReports.map(report => report.report_seq), [1, 2])
  assert.equal(firstReports[1].capture.frames_sent, 7)
  stream.stop()
  stream.setFps(1)
  started = stream.start()
  await flush()
  sockets[1].open()
  await started
  await flush()
  oldStats[0].frames_sent = 99
  t.mock.timers.tick(10_000)
  await flush()
  const [reconnected] = sockets[1].sent.map(JSON.parse)
  assert.equal(reconnected.report_seq, 1)
  assert.equal(reconnected.selected_fps, 1)
  assert.equal(reconnected.capture.frames_sent, 0)
  assert.equal(reconnected.scheduler.capture_started, 1)
  assert.equal(reconnected.scheduler.initial_capture_requests, 1)
  assert.ok(reconnected.scheduler.ticks < firstReports[1].scheduler.ticks)
  assert.equal(sockets[0].sent.length, 2)
})

test('sender distinguishes a tick skipped because the socket is unavailable', async t => {
  const { stream, sockets } = setup(t)
  const started = stream.start()
  await flush()
  sockets[0].open()
  await started
  await flush()
  sockets[0].readyState = 2
  t.mock.timers.tick(200)
  await flush()
  sockets[0].readyState = 1
  t.mock.timers.tick(9_800)
  await flush()
  const [report] = sockets[0].sent.map(JSON.parse)
  assert.equal(report.scheduler.skipped_socket_unavailable, 1)
})

test('JPEG budget reserves the last encoded size and allows one bounded oversized frame only on an empty socket', async () => {
  const { canQueueJpeg } = await import('../src/services/cameraStream.ts')
  assert.equal(canQueueJpeg(500_000, 400_000), false)
  assert.equal(canQueueJpeg(400_000, 400_000), true)
  assert.equal(canQueueJpeg(0, 900_000), true)
  assert.equal(canQueueJpeg(1, 900_000), false)
  assert.equal(canQueueJpeg(0, 4_000_001), false)
})

test('timing separates results from fresh overlay draws and bounds unanswered frames', async () => {
  const { CameraFrameTiming } = await import('../src/services/cameraStream.ts')
  const timing = new CameraFrameTiming()
  const capturedAt = performance.now()
  timing.sent(1, capturedAt)
  const draw = timing.result(1)
  assert.equal(draw.sequence, 1)
  assert.equal(draw.capturedAt, capturedAt)
  assert.equal(timing.report().result.samples, 1)
  assert.equal(timing.report().overlay.samples, 0) // Empty faces need not call draw.
  draw.markRendered(); draw.markRendered()
  draw.markDiscardedByAge()
  assert.equal(timing.report().overlay.samples, 1)
  assert.equal(timing.report().discarded_by_age, 0)
  assert.equal(timing.result(1), undefined)
  for (let seq = 2; seq <= 302; seq++) timing.sent(seq, performance.now())
  assert.equal(timing.report().pending_results, 256)
  assert.equal(timing.report().frames_without_response, 301)
  const staleDraw = timing.result(302)
  timing.reset(); staleDraw.markRendered()
  assert.equal(timing.report().overlay.samples, 1)
})

test('empty and age-discarded responses both contribute to response latency', async t => {
  const received = []
  const { stream, sockets } = setup(t, {
    capture: async (_socket, _signal, stats, timing) => {
      timing.sent(++stats.frames_sent, performance.now() - 700)
    },
    onMessage: (event, frame) => {
      const { faces } = JSON.parse(event.data)
      received.push(frame?.sequence)
      if (faces.length) {
        frame?.markDiscardedByAge()
        frame?.markDiscardedByAge()
        frame?.markRendered()
      }
    },
  })
  const started = stream.start(); await flush(); sockets[0].open(); await started; await flush()
  sockets[0].message(JSON.stringify({ type: 'faces', input_sequence: 1, faces: [] }))
  t.mock.timers.tick(200); await flush()
  sockets[0].message(JSON.stringify({ type: 'faces', input_sequence: 2, faces: [[0, 0, 1, 1]] }))
  sockets[0].message(JSON.stringify({ type: 'faces', input_sequence: 2, faces: [] }))
  assert.deepEqual(received, [1, 2, undefined])
  t.mock.timers.tick(9800); await flush()
  const { latency } = JSON.parse(sockets[0].sent[0])
  assert.equal(latency.responses_received, 2)
  assert.equal(latency.result.samples, 2)
  assert.ok(latency.result.p95_ms >= 700)
  assert.equal(latency.discarded_by_age, 1)
  assert.equal(latency.overlay.samples, 0)
})

test('motion metadata keeps the capture times of this socket even when replies arrive together', async t => {
  const received = []
  const start = performance.now() - 800
  const { stream, sockets } = setup(t, {
    capture: async (_socket, _signal, stats, timing) => {
      timing.sent(++stats.frames_sent, start + stats.frames_sent * 200)
    },
    onMessage: (event, frame) => {
      received.push([frame?.sequence, frame?.capturedAt, JSON.parse(event.data).camera_projection])
    },
  })
  const started = stream.start(); await flush(); sockets[0].open(); await started; await flush()
  t.mock.timers.tick(200); await flush()
  const hint = { from_input_sequence: 1, dx: 40 / 1920, dy: 0 }
  const reply = JSON.stringify({ type: 'faces', ts: 999, input_sequence: 2, faces: [], camera_projection: hint })
  sockets[0].message(JSON.stringify({ type: 'faces', ts: 999, input_sequence: 1, faces: [] }))
  sockets[0].message(reply)
  stream.restartForSourceChange()
  await flush(); sockets[1].open(); await flush()
  sockets[0].message(reply)
  sockets[1].message(reply) // The new camera has yet to send JPEG 2.
  assert.deepEqual(received, [[1, start + 200, undefined], [2, start + 400, hint], [undefined, undefined, hint]])
})

test('a faces result is correlated per socket; reconnect discards pending latency and stale renders', async t => {
  let draw
  const { stream, sockets } = setup(t, {
    capture: async (_socket, _signal, stats, timing) => {
      timing.sent(++stats.frames_sent, performance.now())
    },
    onMessage: (_event, frame) => { draw = frame?.markRendered },
  })
  let started = stream.start(); await flush(); sockets[0].open(); await started; await flush()
  sockets[0].message(JSON.stringify({ type: 'faces', input_sequence: 1, faces: [] }))
  const stale = draw
  stream.stop()
  started = stream.start(); await flush(); sockets[1].open(); await started; await flush()
  stale()
  t.mock.timers.tick(10_000); await flush()
  const report = JSON.parse(sockets[1].sent[0])
  assert.equal(report.latency.result.samples, 0)
  assert.equal(report.latency.overlay.samples, 0)
  assert.ok(report.latency.frames_without_response > 0)
})

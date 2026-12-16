import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { CameraStream } from '../src/services/cameraStream.ts'
import { FramePump } from '../src/services/cameraFrames.ts'

const settle = async () => { for (let n = 0; n < 8; n++) await Promise.resolve() }

function install(t, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else delete globalThis[name]
  })
}

// Real scheduler, selection, encode credit, timing correlation and transport controller.
// Only browser primitives are replaced. No camera, JPEG codec, server or wall-clock wait.
async function lab(t, mode = 'window') {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  let now = 0
  const advance = ms => {
    const end = now + ms
    while (now < end) {
      const dt = Math.min(end - now, 1000)
      now += dt
      t.mock.timers.tick(dt)
    }
  }
  install(t, 'performance', { timeOrigin: 1_000_000, now: () => now })
  install(t, 'window', new EventTarget())
  install(t, 'document', Object.assign(new EventTarget(), {
    visibilityState: 'visible', hasFocus: () => true, querySelectorAll: () => [],
  }))
  const state = { prepared: 0, closed: 0, frames: 0, fallback: 0, sent: 0, previous: -1,
    lastAge: null, replies: true, plays: 0, canvas: 0, clonesStopped: 0, maxPending: 0 }
  const workers = [], sockets = [], errors = [], warnings = []
  function camera() {
    const track = Object.assign(new EventTarget(), {
      readyState: 'live', muted: false, clone: () => ({ stop() { state.clonesStopped++ } }),
      getSettings: () => ({ width: 1920, height: 1080, resizeMode: 'none' }),
    })
    const stream = { active: true, getVideoTracks: () => [track] }
    const video = { srcObject: stream, videoWidth: 1920, videoHeight: 1080, paused: false, muted: true,
      readyState: 4, autoplay: true, currentTime: 0, play: async () => { video.paused = false; state.plays++ } }
    return { track, stream, video }
  }
  let source = camera(), bound
  class Processor {
    constructor({ track, maxBufferSize }) {
      assert.equal(track, source.track)
      assert.equal(maxBufferSize, 1)
      this.readable = { locked: true }
    }
  }
  install(t, 'MediaStreamTrackProcessor', mode === 'worker' ? undefined : Processor)
  class WorkerMock {
    constructor() { workers.push(this) }
    postMessage(command, resources) {
      if (command.type === 'start') {
        if (mode === 'failed-transfer') throw new Error('transfer failed')
        assert.deepEqual(resources, [command.readable ?? command.track])
        this.clone = command.track
        this.pump = new FramePump(command.fps, {
          drawImage: frame => { this.code = frame.code; state.canvas++ },
          canvas: { convertToBlob: async config => {
            assert.deepEqual(config, { type: 'image/jpeg', quality: 0.85 })
            if (this.hung) await new Promise(resolve => { this.finish = resolve })
            return { size: 4, type: 'image/jpeg', arrayBuffer: async () => new Uint32Array([this.code]).buffer }
          } },
        }, message => {
          const data = structuredClone(message)
          if (this.pauseUI && data.type === 'offer') { this.offer = data; return }
          if (this.pauseJPEG && data.type === 'jpeg') { this.jpeg = data; return }
          queueMicrotask(() => this.onmessage?.({ data }))
        }, command.verifyProgress)
      }
      if (command.type === 'stop') {
        this.pump?.stop()
        this.clone?.stop()
        this.onmessage({ data: { type: 'stopped' } })
      }
      if (command.type === 'grant') void this.pump.grant(command.allow)
      if (command.type === 'poll') this.pump.progress()
      if (command.type === 'ack') this.pump.ack()
      if (command.type === 'rate') this.pump.rate(command.fps)
    }
    terminate() { this.closed = true }
  }
  install(t, 'Worker', mode === 'unsupported' ? undefined : WorkerMock)
  class Socket extends EventTarget {
    readyState = 1
    bufferedAmount = 0
    count = 0
    reports = 0
    close() { this.readyState = 3 }
    send(data) {
      assert.equal(this.readyState, 1)
      if (typeof data === 'string') {
        this.last = JSON.parse(data)
        assert.equal(this.last.report_seq, ++this.reports)
        assert.equal(this.last.capture.frames_sent, this.count)
        state.maxPending = Math.max(state.maxPending, this.last.latency.pending_results)
        return
      }
      const code = new Uint32Array(data)[0]
      assert.ok(code > state.previous)
      state.previous = code
      state.sent++
      const sequence = ++this.count
      if (state.replies) queueMicrotask(() => this.reply(sequence))
    }
    reply(sequence) {
      this.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'faces', input_sequence: sequence, faces: [] }),
      }))
    }
  }
  const controller = new CameraStream({
    prepare: async () => { state.prepared++ },
    getUrl: () => 'ws://127.0.0.1:1/ws/stream?lecture_id=1&run_id=local',
    createSocket: () => { const socket = new Socket(); sockets.push(socket); return socket },
    getSource: () => source,
    getSourceState: () => source.track.readyState !== 'live' ? 'missing' : bound === source ? 'current' : 'replacement',
    onStateChange: next => { if (next === 'sending') bound = source },
    onWarning: text => warnings.push(text),
    onError: message => errors.push(message),
    onMessage: (_, frame) => { if (frame) state.lastAge = now - frame.capturedAt },
    capture: async () => { state.fallback++ },
    reconnectDelayMs: 200,
  })
  t.after(() => controller.stop())
  await controller.start()
  async function frame(media = now, ms = 0) {
    advance(ms)
    let closed = false
    const code = ++state.frames
    workers.at(-1).pump.read({ displayWidth: 1920, displayHeight: 1080,
      code, timestamp: Math.round(media * 1000),
      close() { assert.equal(closed, false); closed = true; state.closed++ },
    })
    await settle()
  }
  return { controller, workers, sockets, state, errors, warnings, frame, advance,
    source, replace: () => { source = camera() } }
}

test('software clock: 5400 seconds, 162000 input frames with jitter, 27000 binary sends and another lecture', async t => {
  const { controller, workers, sockets, state, frame, advance } = await lab(t)
  const rows = ['minute,input,selected,sent,responses,late,closed_frames,pending,heap_bytes']
  let now = 0
  let previous = [0, 0, 0, 0, 0, 0]
  const jitter = [0, -0.75, 0.6, -0.5, 0.2]
  for (let index = 0; index < 162000; index++) {
    const at = Math.round(index * 1000 / 30)
    advance(at - now)
    now = at
    await frame(index * 1000 / 30 + jitter[index % jitter.length])
    if (index % 1800 === 1799) {
      const minute = (index + 1) / 1800
      const end = minute * 60_000
      advance(end - now)
      now = end
      const report = sockets[0].last
      assert.equal(state.sent, minute * 300)
      assert.equal(report.source.selected, state.sent)
      assert.equal(report.latency.responses_received, state.sent)
      assert.equal(report.latency.late_responses, 0)
      assert.equal(report.latency.pending_results, 0)
      assert.ok(report.latency.result.samples <= 1024)
      assert.equal(report.window.sent, 50)
      assert.equal(state.frames, state.closed)
      const cumulative = [state.frames, report.source.selected, report.capture.frames_sent,
        report.latency.responses_received, report.latency.late_responses, state.closed]
      const counts = cumulative.map((value, i) => value - previous[i])
      assert.deepEqual(counts, [1800, 300, 300, 300, 0, 1800])
      rows.push([minute, ...counts, report.latency.pending_results, process.memoryUsage().heapUsed].join(','))
      previous = cumulative
    }
  }
  if (process.env.CAMERA_MINUTES_CSV) writeFileSync(process.env.CAMERA_MINUTES_CSV, rows.join('\n') + '\n')
  controller.stop()
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].last.final_window, true)
  assert.equal(sockets[0].last.source.worker, false)
  assert.equal(sockets[0].last.capture.frames_sent, 27000)
  assert.equal(workers[0].closed, true)
  assert.equal(state.maxPending, 0)
  await controller.start()
  await frame()
  controller.stop()
  assert.equal(sockets[1].last.capture.frames_sent, 1)
  assert.equal(sockets[1].last.latency.responses_received, 1)
  assert.equal(workers[1].closed, true)
})

test('UI hold, pressure on either side of encode and late grant never queue a second image', async t => {
  const { state, frame, workers, sockets, controller } = await lab(t)
  const worker = workers[0], socket = sockets[0]
  worker.pauseUI = true
  await frame()
  for (let i = 1; i < 50; i++) await frame(i * 35, 35)
  assert.equal(state.frames - state.closed, 1)
  assert.equal(state.canvas, 0)
  worker.pauseUI = false
  worker.onmessage({ data: worker.offer })
  assert.equal(state.frames, state.closed)
  socket.bufferedAmount = 10
  await frame(2000, 300)
  assert.equal(state.canvas, 0)
  socket.bufferedAmount = 0
  worker.pauseJPEG = true
  await frame(2200, 200)
  socket.bufferedAmount = 850000
  worker.onmessage({ data: worker.jpeg })
  worker.pauseJPEG = false
  socket.bufferedAmount = 0
  await frame(2400, 200)
  controller.stop()
  assert.equal(socket.count, 1)
  assert.equal(socket.last.capture.skipped_queue_before_encode, 1)
  assert.equal(socket.last.capture.skipped_queue_after_encode, 1)
  assert.equal(socket.last.source.busy, 49)
  assert.equal(socket.last.source.stale_jpeg, 1)
})

test('1 / 5 / 15 fps change without resetting the socket or replaying elapsed slots', async t => {
  const { state, controller, frame, sockets } = await lab(t)
  for (const fps of [1, 5, 15]) {
    const start = state.sent
    controller.setFps(fps)
    for (let i = 0; i < 300; i++) await frame(state.frames * 1000 / 30, 33)
    assert.ok(Math.abs((state.sent - start) - 10 * fps) <= 1)
  }
  const count = state.sent
  await frame(41000, 2000)
  await frame(41033, 2)
  assert.equal(state.sent, count + 1)
  assert.equal(sockets.length, 1)
})

test('a stale worker cannot send after a freeze, track replacement, second socket or stop', async t => {
  const { controller, frame, workers, sockets, state, source, replace, advance } = await lab(t)
  workers[0].pauseJPEG = true
  await frame()
  const late = workers[0].onmessage
  document.dispatchEvent(new Event('freeze'))
  advance(8000)
  source.video.paused = true
  document.dispatchEvent(new Event('resume'))
  await settle()
  assert.equal(state.plays, 1)
  late({ data: workers[0].jpeg })
  await frame(8000)
  await frame(8000, 100)
  assert.equal(state.sent, 0)
  await frame(8200, 100)
  assert.equal(state.sent, 1)
  replace()
  await frame(8400, 200)
  await settle()
  assert.equal(sockets.length, 2)
  assert.equal(sockets[0].last.latency.first_fresh_resume_ms, 200)
  assert.equal(sockets[0].last.lifecycle.frozen_ms, 8000)
  late({ data: workers[0].jpeg })
  await frame(8600, 200)
  await frame(8800, 200)
  assert.equal(sockets[1].count, 1)
  controller.stop()
  document.dispatchEvent(new Event('resume'))
  advance(30000)
  assert.equal(state.frames, state.closed)
  assert.ok(workers.every(w => w.closed))
  assert.equal(state.prepared, 1)
  assert.equal(sockets.length, 2)
})

for (const stage of ['reader', 'timestamp', 'encode']) {
  test('live track, ' + stage + ' stall: bounded recovery on the original connection', async t => {
    const { frame, workers, state, sockets, controller, advance, warnings } = await lab(t)
    workers[0].hung = stage === 'encode'
    await frame()
    for (let i = 1; i <= 5 && workers.length === 1; i++) {
      if (stage !== 'reader') await frame(stage === 'timestamp' ? 0 : i * 1000, 900)
      else advance(900)
      advance(100)
      await settle()
    }
    assert.equal(workers.length, 2)
    assert.equal(workers[0].closed, true)
    assert.ok(warnings.some(text => text.includes('Нет новых')))
    const old = state.sent
    workers[0].finish?.()
    await frame(6000, 500)
    await frame(6100, 100)
    assert.equal(state.sent, old + 1)
    controller.stop()
    assert.equal(sockets[0].last.source[stage + '_stalls'], 1)
    assert.equal(sockets.length, 1)
    assert.equal(state.prepared, 1)
    assert.equal(state.closed, state.frames)
  })
}

test('ended during a blocked encode cancels it immediately and preserves the source loss deadline', async t => {
  const { workers, sockets, source, state, frame, advance, errors } = await lab(t)
  workers[0].hung = true
  await frame()
  source.track.readyState = 'ended'
  source.track.dispatchEvent(new Event('ended'))
  assert.equal(workers[0].closed, true)
  workers[0].finish()
  advance(3000)
  await settle()
  assert.equal(state.sent, 0)
  assert.equal(errors.length, 1)
  assert.equal(sockets[0].last.capture.skipped_aborted, 1)
})

test('over 300s without faces responses: bounded correlation, one reconnect, no new permission', async t => {
  const { state, frame, sockets, advance, controller, warnings } = await lab(t)
  state.replies = false
  for (let index = 0; index < 1550; index++) {
    if (controller.isRunning()) await frame(index * 200)
    advance(200)
    await settle()
  }
  assert.equal(sockets.length, 2)
  assert.equal(state.prepared, 1)
  assert.ok(warnings.some(text => text.includes('Нет ответа')))
  assert.ok(state.maxPending > 0 && state.maxPending <= 50)
  const silence = sockets[1].last
  // The last 10-second report can precede the end by almost a full window.
  assert.ok(Math.abs(silence.capture.frames_sent - silence.uptime_ms / 200) <= 1)
  assert.ok(Math.abs(state.sent - 1550) <= 3)
  assert.equal(silence.latency.expired_results + silence.latency.pending_results, silence.capture.frames_sent)
  state.replies = true
  await frame(310000)
  controller.stop()
  assert.equal(sockets[1].last.latency.responses_received, 1)
  assert.equal(sockets[1].last.source.receiver_stalls, 1)
})

for (const mode of ['unsupported', 'failed-transfer', 'failed-worker']) {
  test(mode + ' selects one visible compatibility warning and releases resources', async t => {
    const { state, source, workers, controller, warnings, advance } = await lab(t, mode)
    if (mode === 'failed-worker') {
      const failure = workers[0].onerror
      failure()
      failure()
    }
    assert.ok(warnings.some(w => w.includes('В фоне')))
    advance(200)
    await settle()
    advance(200)
    await settle()
    assert.equal(state.fallback, 1)
    source.video.paused = true
    source.video.currentTime = 1
    advance(200)
    await settle()
    assert.equal(state.fallback, 1)
    controller.stop()
    assert.ok(workers.every(w => w.closed))
    assert.ok(workers.length <= 1)
  })
}

test('worker-only processor transfers the clone, keeps original live and stops during credit wait', async t => {
  const { workers, state, controller, frame, source } = await lab(t, 'worker')
  workers[0].pauseUI = true
  await frame()
  controller.stop()
  assert.equal(state.closed, 1)
  assert.equal(state.clonesStopped, 1)
  assert.equal(source.track.readyState, 'live')
})

test('age includes encoding and worker delivery, text telemetry never increments the sequence', async t => {
  const { frame, workers, sockets, state, advance, controller } = await lab(t)
  workers[0].pauseJPEG = true
  await frame()
  advance(350)
  workers[0].onmessage({ data: workers[0].jpeg })
  await settle()
  assert.equal(state.lastAge, 350)
  state.replies = false
  workers[0].pauseJPEG = false
  await frame(400, 50)
  advance(600)
  sockets[0].reply(2)
  controller.stop()
  assert.equal(sockets[0].last.latency.late_responses, 1)
  assert.equal(sockets[0].last.latency.fresh_renders, 0)
  assert.equal(sockets[0].count, 2)
})

test('resume interrupted by a closed WS retains only return timing across the reconnect', async t => {
  const { sockets, controller, frame, advance, state } = await lab(t)
  await frame()
  document.dispatchEvent(new Event('freeze'))
  advance(8000)
  document.dispatchEvent(new Event('resume'))
  sockets[0].readyState = 3
  sockets[0].dispatchEvent(Object.assign(new Event('close'), { code: 1006 }))
  advance(200)
  await settle()
  await frame(8200)
  await frame(8300, 100)
  controller.stop()
  const report = sockets[1].last
  assert.equal(report.lifecycle.run_freezes, 1)
  assert.equal(report.lifecycle.run_resumes, 1)
  assert.equal(report.lifecycle.run_frozen_ms, 8000)
  assert.equal(report.lifecycle.reconnects, 1)
  assert.equal(report.latency.first_fresh_resume_ms, 300)
  assert.equal(report.latency.responses_received, 1)
  assert.equal(report.capture.frames_sent, 1)
  assert.equal(state.prepared, 1)
})

test('an FPS change uses the time spent at each rate when deciding whether a window is slow', async t => {
  const { controller, frame, advance, sockets } = await lab(t)
  for (let second = 0; second < 10; second++) {
    const rate = second < 3 ? 1 : 5
    controller.setFps(rate)
    for (let n = 0; n < rate; n++) {
      await frame()
      advance(1000 / rate)
    }
  }
  assert.equal(sockets[0].last.window.expected, 38)
  assert.equal(sockets[0].last.window.sent, 38)
  assert.equal(sockets[0].last.source.slow_windows, 0)
  for (let n = 0; n < 10; n++) {
    await frame()
    advance(1000)
  }
  assert.equal(sockets[0].last.source.slow_windows, 1)
})

test('no startup progress: no endless restart loop and no identical timestamp credited on retry', async t => {
  const { controller, sockets, frame, workers, warnings, state, advance } = await lab(t)
  for (let i = 0; i < 30; i++) {
    await frame(0)
    advance(1000)
    await settle()
  }
  assert.equal(workers.length, 3)
  assert.equal(state.sent, 1)
  assert.ok(warnings.at(-1).includes('Нет новых кадров'))
  await frame(1)
  controller.stop()
  assert.equal(sockets[0].last.source.restarts, 2)
  assert.equal(state.sent, 2)
})

test('end session on a real resolution change, release a waiting frame, ignore delayed results', async t => {
  const { workers, frame, source, errors, state } = await lab(t)
  source.track.getSettings = () => ({ width: 1280, height: 720, resizeMode: 'none' })
  await frame()
  assert.match(errors[0], /Full HD/)
  assert.equal(state.sent, 0)
  assert.equal(state.closed, 1)
  assert.equal(workers[0].closed, true)
})

test('deferred page timers cannot restart a healthy source or report a synthetic freeze', async t => {
  const { controller, workers, sockets, frame, advance } = await lab(t)
  // Advance only the media and monotonic clocks for 12 s. No page timer gets a turn.
  let clock = 0
  performance.now = () => clock
  for (let i = 0; i < 60; i++) {
    await frame(clock)
    clock += 200
  }
  advance(1000)
  await settle()
  controller.stop()
  const report = sockets[0].last
  assert.equal(report.lifecycle.long_gaps, 1)
  assert.equal(report.lifecycle.freezes, 0)
  assert.equal(report.capture.frames_sent, 60)
  assert.equal(workers.length, 1)
})

test('backed up socket cannot accumulate periodic telemetry while waiting for recovery', async t => {
  const { controller, sockets, advance } = await lab(t)
  sockets[0].bufferedAmount = 850000
  advance(10000)
  assert.equal(sockets[0].reports, 0)
  sockets[0].bufferedAmount = 0
  controller.stop()
  assert.equal(sockets[0].reports, 1)
  assert.equal(sockets[0].last.scheduler.stats_send_errors, 1)
})

test('stopping after grant balances selected frames without phantom sends or double counting', async t => {
  const { controller, sockets, workers, frame, state } = await lab(t)
  workers[0].hung = true
  await frame()
  controller.stop()
  workers[0].finish()
  await settle()
  const capture = sockets[0].last.capture
  assert.equal(capture.encode_attempts, 1)
  assert.equal(capture.encode_completed, 0)
  assert.equal(capture.skipped_aborted, 1)
  assert.equal(capture.encode_errors, 0)
  assert.equal(state.sent, 0)
  assert.equal(state.closed, 1)
})

test('worker rejection counts as an error only, not a simultaneous stop', async t => {
  const { controller, sockets, workers, frame } = await lab(t)
  workers[0].hung = true
  await frame()
  workers[0].onerror()
  controller.stop()
  const capture = sockets[0].last.capture
  assert.equal(capture.encode_attempts, 1)
  assert.equal(capture.encode_errors, 1)
  assert.equal(capture.skipped_aborted, 0)
})

test('reader closes before the track ended event: cancel without a spurious worker failure', async t => {
  const { workers, sockets, source, frame, advance, state } = await lab(t)
  workers[0].hung = true
  await frame()
  source.track.readyState = 'ended'
  workers[0].onmessage({ data: { type: 'failed' } })
  advance(3000)
  await settle()
  const report = sockets[0].last
  assert.equal(report.source.worker_errors, 0)
  assert.equal(report.source.fallback, false)
  assert.equal(report.capture.encode_errors, 0)
  assert.equal(report.capture.skipped_aborted, 1)
  assert.equal(state.sent, 0)
})

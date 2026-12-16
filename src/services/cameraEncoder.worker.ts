import { FramePump, processorConstructor } from './cameraFrames.ts'
import type { WorkerCommand, WorkerUpdate } from './cameraFrames.ts'

let pump: FramePump | undefined
let reader: ReadableStreamDefaultReader<VideoFrame> | undefined
let clone: MediaStreamTrack | undefined
let processor: { readable: ReadableStream<VideoFrame> } | undefined
let stopped = false

function emit(message: WorkerUpdate) {
  self.postMessage(message, { transfer: message.type === 'jpeg' ? [message.bytes] : [] })
}

async function stop() {
  if (stopped) return
  stopped = true
  pump?.stop()
  clone?.stop()
  try { await reader?.cancel() } catch { /* The track may already have ended. */ }
  finally {
    reader?.releaseLock()
    processor = undefined
    emit({ type: 'stopped' })
    self.close()
  }
}

function failed() {
  if (!stopped) emit({ type: 'failed' })
  void stop()
}

async function run(command: Extract<WorkerCommand, { type: 'start' }>) {
  clone = command.track
  const Processor = processorConstructor()
  if (clone && Processor) processor = new Processor({ track: clone, maxBufferSize: 1 })
  const stream = command.readable ?? processor?.readable
  if (!stream) throw new Error('No track processor')
  reader = stream.getReader()
  const context = new OffscreenCanvas(1920, 1080).getContext('2d')
  if (!context) throw new Error('No canvas')
  pump = new FramePump(command.fps, context, emit, command.verifyProgress)
  while (!stopped) {
    const { done, value } = await reader.read()
    if (done) {
      if (!stopped) failed()
      break
    }
    pump.read(value)
  }
}

self.onmessage = ({ data }: MessageEvent<WorkerCommand>) => {
  if (stopped) return
  switch (data.type) {
    case 'start': void run(data).catch(failed); break
    case 'grant': void pump?.grant(data.allow).catch(failed); break
    case 'rate': pump?.rate(data.fps); break
    case 'ack': pump?.ack(); break
    case 'poll': pump?.progress(); break
    case 'stop': void stop(); break
  }
}

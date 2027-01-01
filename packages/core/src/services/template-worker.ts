import { parentPort } from 'node:worker_threads'
import { renderTemplateHere, warmUp } from './template-renderer.js'
import type { Rendered } from './render-pool.js'

// The thread that renders templates. render-pool.ts starts it, gives it one template at a time, and stops it when one
// takes too long.

/** An email this large is not delivered by anyone */
const MAX_OUTPUT = 5 * 1024 * 1024

if (!parentPort) throw new Error('template-worker runs as a worker thread')
const port = parentPort

port.on('message', async ({ id, source, data }: { id: number; source: string; data: Record<string, unknown> }) => {
  try {
    const rendered: Rendered = await renderTemplateHere(source, data)
    if (rendered.html.length + rendered.text.length > MAX_OUTPUT) throw new Error('Template output is too large')
    port.postMessage({ id, rendered })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error'
    port.postMessage({ id, failed: message.replace(/^Template failed to render: /, '').slice(0, 500) })
  }
})

await warmUp()
port.postMessage({ ready: true })

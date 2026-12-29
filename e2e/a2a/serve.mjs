import { openSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
const DIR = process.env.LIVE_DIR

/** Starts one of the two servers from its installed package, with nothing of this machine's settings */
export async function serve(name) {
  const at = `${DIR}/${name}`, log = openSync(`${at}/server.log`, 'a')
  const child = spawn(process.execPath, [`--env-file=${at}/env`, 'node_modules/@pigeons/core/dist/server.js'], {
    cwd: at, detached: true, stdio: ['ignore', log, log], env: { PATH: process.env.PATH, HOME: at, NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS ?? '' },
  })
  child.unref()
  writeFileSync(`${at}/server.pid`, String(child.pid))
  const port = /^PIGEONS_PORT=(\d+)/m.exec(readFileSync(`${at}/env`, 'utf8'))[1]
  for (let i = 0; i < 100; i++) { if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)) return; await new Promise((r) => setTimeout(r, 200)) }
  throw new Error(`Server ${name} did not start. See ${at}/server.log`)
}

if (process.argv[1].endsWith('serve.mjs')) await serve(process.argv[2])

// Two Pigeons servers, installed from the packages as they would be published, and agents built on other people's
// software, over real HTTPS. See README.md.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'

const here = new URL('./', import.meta.url).pathname, repo = new URL('../../', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'pigeons-a2a-')), py = `${dir}/py`
const asked = process.argv.slice(2), sets = asked.filter((word) => !word.startsWith('-'))
const sh = (cmd, args, cwd = dir) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
const step = (text) => console.log(`... ${text}`)
process.umask(0o077)

/** Servers that are already running somewhere, instead of two on this machine */
const elsewhere = process.env.LIVE_PLACE
const tunnel = process.env.LIVE_URL && new URL(process.env.LIVE_URL).host
const address = Object.values(networkInterfaces()).flat().find((one) => one.family === 'IPv6' && !one.internal && /^[23]/.test(one.address))?.address
if (!elsewhere && !tunnel && !address) throw new Error('This machine has no public IPv6 address. Open a tunnel to http://127.0.0.1:3995 and give its address in LIVE_URL')
const host = tunnel || `[${address}]:8443`
writeFileSync(`${dir}/host`, host)
process.env.LIVE_DIR = dir

step('packing the packages'); mkdirSync(`${dir}/pack`)
for (const name of ['mcp', 'core', 'cli']) sh('pnpm', ['pack', '--pack-destination', `${dir}/pack`], `${repo}packages/${name}`)
const file = (name) => `file:${dir}/pack/${readdirSync(`${dir}/pack`).find((one) => one.startsWith(`pigeons-${name}-`))}`

if (!elsewhere && !tunnel) {
  step('making a certificate'); mkdirSync(`${dir}/tls`)
  const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes']
  sh('openssl', ['req', '-x509', ...key, '-keyout', 'tls/ca.key', '-out', 'tls/ca.pem', '-days', '2', '-subj', '/CN=Pigeons test CA', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'])
  sh('openssl', ['req', ...key, '-keyout', 'tls/key.pem', '-out', 'tls/csr.pem', '-subj', '/CN=pigeons-test'])
  writeFileSync(`${dir}/tls/ext`, `subjectAltName=IP:${address}\nbasicConstraints=CA:FALSE\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n`)
  sh('openssl', ['x509', '-req', '-in', 'tls/csr.pem', '-CA', 'tls/ca.pem', '-CAkey', 'tls/ca.key', '-CAcreateserial', '-out', 'tls/cert.pem', '-days', '2', '-extfile', 'tls/ext'])
  Object.assign(process.env, { NODE_EXTRA_CA_CERTS: `${dir}/tls/ca.pem`, SSL_CERT_FILE: `${dir}/tls/ca.pem` })
}

const install = (name) => {
  mkdirSync(`${dir}/${name}`)
  writeFileSync(`${dir}/${name}/package.json`, JSON.stringify({ private: true, dependencies: { '@pigeons/core': file('core'), '@pigeons/cli': file('cli'), '@pigeons/mcp': file('mcp') }, overrides: { '@pigeons/mcp': file('mcp') } }))
  sh('npm', ['install', '--no-audit', '--no-fund', '--prefer-offline'], `${dir}/${name}`)
}
step('installing the command line and the Python SDK'); install('cli')
if (elsewhere) writeFileSync(`${dir}/place.json`, readFileSync(elsewhere))
else {
  step('installing two servers')
  const place = { agents: `https://${host}` }
  for (const [name, port, path] of [['one', 3992, 's1'], ['two', 3993, 's2']]) {
    install(name)
    const key = `pgn_${randomBytes(24).toString('hex')}`
    // No AWS: nothing here can send an email
    writeFileSync(`${dir}/${name}/env`, Object.entries({
      PIGEONS_PORT: port, PIGEONS_BASE_URL: `https://${host}/${path}`, PIGEONS_API_KEY: key, PIGEONS_ENCRYPTION_KEY: randomBytes(32).toString('base64'), PIGEONS_DATABASE_URL: `file:${dir}/${name}/data.db`,
      PIGEONS_TRUST_PROXY: 1, PIGEONS_FROM_EMAIL: `none@${name}.example`, PIGEONS_AWS_REGION: 'us-east-1', PIGEONS_AWS_ACCESS_KEY_ID: 'none', PIGEONS_AWS_SECRET_ACCESS_KEY: 'none', AWS_ENDPOINT_URL: 'http://127.0.0.1:1', AWS_MAX_ATTEMPTS: 1,
    }).map(([name, value]) => `${name}=${value}\n`).join(''))
    const line = (method) => `curl -s -X ${method} http://127.0.0.1:3995/__cut/${path}`
    place[path] = { api: `http://127.0.0.1:${port}`, key, kill: `kill -9 $(cat ${dir}/${name}/server.pid)`, start: `node ${here}serve.mjs ${name}`, cut: line('PUT'), join: line('DELETE') }
  }
  writeFileSync(`${dir}/place.json`, JSON.stringify(place))
}
sh('uv', ['venv', '-q', py]); execFileSync('uv', ['pip', 'install', '-q', '--python', py, 'a2a-sdk[http-server]', 'uvicorn', 'httpx'], { env: { ...process.env, SSL_CERT_FILE: '' } })

const { serve } = await import('./serve.mjs'), { HOST } = await import('./lib.mjs')
const beside = [], start = (cmd, args, env = {}) => { const log = openSync(`${dir}/beside.log`, 'a'); beside.push(spawn(cmd, args, { stdio: ['ignore', log, log], env: { ...process.env, ...env } })) }
const stop = () => { for (const child of beside) child.kill(); if (!elsewhere) for (const name of ['one', 'two']) try { process.kill(Number(readFileSync(`${dir}/${name}/server.pid`, 'utf8'))) } catch {} }
process.on('SIGINT', () => { stop(); process.exit(1) })
try {
  if (!elsewhere) start('node', [`${here}router.mjs`])
  if (!elsewhere) for (const [port, path, binding] of [[3996, 'pr', 'JSONRPC'], [3997, 'ph', 'HTTP+JSON']]) start(`${py}/bin/python`, [`${here}agent.py`, `${HOST}/${path}`, String(port), binding], { AGENT_KEY: 'python-agent-key' })
  if (!elsewhere) await Promise.all([serve('one'), serve('two')])
  for (let i = 0; ; i++) { if (await fetch(`${HOST}/pr/.well-known/agent-card.json`).then((r) => r.ok, () => false)) break; if (i > 60) throw new Error(`${HOST} does not answer. See ${dir}/beside.log`); await new Promise((r) => setTimeout(r, 500)) }
  // A process of its own for each set: the certificate is read when Node starts
  const set = (name) => new Promise((resolve) => spawn('node', [`${here}${name}.mjs`], { stdio: 'inherit' }).on('close', resolve))
  const all = sets.length ? sets : ['basic', 'sdk', 'trouble', ...(asked.includes('--ai') ? ['ai'] : [])]
  // One after the other: `trouble` kills the servers
  for (const name of all) { console.log(`\n== ${name}`); if (await set(name)) process.exitCode = 1 }
} finally { stop() }
if (process.exitCode) console.log(`\nSomething failed. The servers' logs are in ${dir}`)
else rmSync(dir, { recursive: true, force: true })

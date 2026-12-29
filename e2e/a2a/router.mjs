// One public address for several servers: /s1 and /s2 are the two Pigeons servers, /pr and /ph the Python agent over its two bindings
import { createServer, request } from 'node:http'
import { createServer as secure } from 'node:https'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const to = { s1: 3992, s2: 3993, pr: 3996, ph: 3997 }
let broken = new Set()   // PUT /__cut/s2 cuts a server off, as a broken line would, and DELETE joins it again. Only from this machine
const handle = (req, res) => {
  const [, first, ...rest] = req.url.split('/')
  if (first === '__cut' && req.socket.localPort === 3995 && !req.headers['cf-ray']) { req.method === 'PUT' ? broken.add(rest[0]) : broken.delete(rest[0]); return res.end([...broken].join()) }
  if (first === 'health') return res.end('router')
  if (first === 'inside') { res.writeHead(302, { location: 'http://127.0.0.1:3992/health' }); return res.end() }
  if (!to[first] || broken.has(first)) return req.socket.destroy()
  const up = request({ host: '127.0.0.1', port: to[first], path: '/' + rest.join('/'), method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
  // As nginx and other proxies do when the server behind them is gone
  up.on('error', () => { if (res.headersSent) return res.destroy(); res.writeHead(502, { 'content-type': 'text/html' }); res.end('<html>502 Bad Gateway</html>') }); res.on('close', () => up.destroy()); req.pipe(up)
}
createServer(handle).listen(3995, '127.0.0.1')
const dir = pathToFileURL(`${process.env.LIVE_DIR}/`), [, ip, port] = /^\[(.*)\]:(\d+)/.exec(readFileSync(new URL('host', dir), 'utf8')) ?? []
if (ip) secure({ key: readFileSync(new URL('tls/key.pem', dir)), cert: readFileSync(new URL('tls/cert.pem', dir)) }, handle).listen(Number(port), ip)

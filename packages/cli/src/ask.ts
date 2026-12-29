import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'

/** Asks for a token without showing it. Tokens are not options, because other programs can read a command line. */
export function askSecret(question: string): Promise<string> {
  process.stdout.write(question)
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() })
  const reader = createInterface({ input: process.stdin, output: silent, terminal: Boolean(process.stdin.isTTY) })
  return new Promise((resolve, reject) => {
    let answered = false
    reader.once('line', (line) => {
      answered = true
      process.stdout.write('\n')
      reader.close()
      resolve(line.trim())
    })
    reader.once('close', () => answered || reject(new Error('Nothing was entered')))
  })
}

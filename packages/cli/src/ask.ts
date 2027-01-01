import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'

/** The lines of a file or another program that this one reads from, instead of a person who types. Read once, for every question. */
let piped: Promise<string[]> | undefined

async function readLines(): Promise<string[]> {
  let text = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk
  return text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/)
}

/** The answer to a question, or null when there is none because the input ended. */
async function answerTo(question: string, shown: boolean): Promise<string | null> {
  if (!process.stdin.isTTY) {
    process.stdout.write(question)
    const line = (await (piped ??= readLines())).shift()
    process.stdout.write('\n')
    return line === undefined ? null : line.trim()
  }
  if (!shown) process.stdout.write(question)
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() })
  const reader = createInterface({ input: process.stdin, output: shown ? process.stdout : silent, terminal: true })
  return new Promise((resolve) => {
    reader.once('close', () => resolve(null))
    reader.question(shown ? question : '', (line) => {
      if (!shown) process.stdout.write('\n')
      resolve(line.trim())
      reader.close()
    })
  })
}

/** Asks for something that may be seen. An empty answer is an answer: it means the default. */
export async function ask(question: string): Promise<string> {
  const answer = await answerTo(question, true)
  if (answer === null) throw new Error('Nothing was entered')
  return answer
}

/** Asks for a token without showing it. Tokens are not options, because other programs can read a command line. */
export async function askSecret(question: string): Promise<string> {
  const answer = await answerTo(question, false)
  if (!answer) throw new Error('Nothing was entered')
  return answer
}

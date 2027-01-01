import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'

/** All files of one message together, as the server has it. Checked here first, so a large file is not read and sent in vain */
const MAX_BYTES = 10 * 1024 * 1024

/** Collects `--attach` given several times. */
export const collect = (value: string, earlier: string[] = []) => [...earlier, value]

/** The files named on the command line, as the API takes them. */
export function attachmentsFrom(paths: string[] | undefined): Array<{ filename: string; content: string }> | undefined {
  if (!paths || paths.length === 0) return undefined
  let total = 0
  return paths.map((path) => {
    let size: number
    try {
      const found = statSync(path)
      if (!found.isFile()) throw new Error('not a file')
      size = found.size
    } catch {
      throw new Error(`Cannot read ${path}`)
    }
    total += size
    if (total > MAX_BYTES) throw new Error(`The files of a message may be ${MAX_BYTES / 1024 / 1024} MB together`)
    return { filename: basename(path), content: readFileSync(path).toString('base64') }
  })
}

/**
 * The name to save a fetched file under, in the current folder. A stranger chose the name it came with: nothing of
 * a folder is kept, and a name that would make it a hidden settings file, such as `.zshrc`, gets another start.
 */
export function safeLocalName(given: string): string {
  const name = basename(given.replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '_').trim()
  return name || 'attachment'
}

/** Writes a fetched file for its owner only, never over a file that is there, and never as something that runs. */
export function saveFile(path: string, content: Uint8Array): void {
  try {
    writeFileSync(path, content, { mode: 0o600, flag: 'wx' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${path} is already there. Name another file with --out`)
    throw err
  }
}

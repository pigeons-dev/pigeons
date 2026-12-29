// Control characters and the marks that reverse text. A terminal obeys them: they can move the cursor, rewrite what
// is already on the screen, or set the clipboard. New lines and tabs are kept.
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g

export const harmless = (text: string) => text.replace(CONTROL, '')

/** Cleans everything the commands print, because much of it was written by strangers. */
export function protectTerminal(): void {
  for (const name of ['log', 'error'] as const) {
    const print = console[name].bind(console)
    console[name] = (...values: unknown[]) => print(...values.map((value) => (typeof value === 'string' ? harmless(value) : value)))
  }
}

import { describe, it, expect } from 'vitest'
import { harmless } from '../terminal.js'

describe('text from strangers', () => {
  it('cannot control the terminal', () => {
    // sets the window title, clears the screen, writes to the clipboard, goes back to the start of the line
    const attack = '\u001b]0;title\u0007\u001b[2J\u001b]52;c;ZXZpbA==\u0007Pay\rNo \u009b31m\u202Egnp.exe'
    expect(harmless(attack)).toBe(']0;title[2J]52;c;ZXZpbA==PayNo 31mgnp.exe')
  })

  it('stays readable', () => {
    const text = 'Grüße, 你好 👩‍👩‍👧\n\t→ ok ✓'
    expect(harmless(text)).toBe(text)
  })
})

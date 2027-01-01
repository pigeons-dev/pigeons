import { describe, it, expect } from 'vitest'
import {
  buildReferences,
  referencesHeader,
  sesIdOf,
  generateThreadIndex,
  stripSubjectPrefix,
} from '../services/threading.js'

describe('buildReferences', () => {
  it('appends parent ID to chain', () => {
    const refs = buildReferences(['<a@ex.com>'], '<b@ex.com>')
    expect(refs).toEqual(['<a@ex.com>', '<b@ex.com>'])
  })

  it('truncates to keep root + last 19 when exceeding 20', () => {
    const chain = Array.from({ length: 25 }, (_, i) => `<msg${i}@ex.com>`)
    const refs = buildReferences(chain, '<new@ex.com>')
    expect(refs.length).toBe(20)
    expect(refs[0]).toBe('<msg0@ex.com>')
    expect(refs[refs.length - 1]).toBe('<new@ex.com>')
  })

  it('preserves short chains unchanged', () => {
    const refs = buildReferences([], '<root@ex.com>')
    expect(refs).toEqual(['<root@ex.com>'])
  })
})

describe('referencesHeader', () => {
  it('names the whole chain when there is room, and otherwise the first and the latest', () => {
    expect(referencesHeader(['<a@x.example>', '<b@x.example>'])).toBe('<a@x.example> <b@x.example>')
    const chain = Array.from({ length: 20 }, (_, i) => `<${String(i).padStart(3, '0')}${'x'.repeat(90)}@example.com>`)
    const line = referencesHeader(chain)
    expect(line.length).toBeLessThanOrEqual(985)
    expect([line.startsWith(chain[0]), line.endsWith(chain[19]), line.split(' ').every((id) => chain.includes(id))]).toEqual([true, true, true])
    expect(referencesHeader([`<${'a'.repeat(245)}@x>`])).toHaveLength(249)
  })
})

describe('sesIdOf', () => {
  it('takes the id out of a Message-ID that SES wrote, in any region, and out of no other', () => {
    const id = '010001a2c3f3e722-ce39b047-5f21-443a-85ba-708bf63f816f-000000'
    expect([`<${id}@email.amazonses.com>`, `<${id}@eu-west-1.amazonses.com>`].map(sesIdOf)).toEqual([id, id])
    expect([id, `<${id}@example.com>`, `<${id}@email.amazonses.com.evil.example>`, '<@email.amazonses.com>', ''].map(sesIdOf)).toEqual([null, null, null, null, null])
  })
})

describe('generateThreadIndex', () => {
  it('generates 22-byte base for new threads', () => {
    const index = generateThreadIndex()
    const buf = Buffer.from(index, 'base64')
    expect(buf.length).toBe(22)
  })

  it('appends 5-byte block for replies', () => {
    const parent = generateThreadIndex()
    const child = generateThreadIndex(parent)
    const parentBuf = Buffer.from(parent, 'base64')
    const childBuf = Buffer.from(child, 'base64')
    expect(childBuf.length).toBe(parentBuf.length + 5)
  })

  it('nests multiple reply levels', () => {
    const root = generateThreadIndex()
    const reply1 = generateThreadIndex(root)
    const reply2 = generateThreadIndex(reply1)
    const buf = Buffer.from(reply2, 'base64')
    expect(buf.length).toBe(22 + 5 + 5)
  })
})

describe('stripSubjectPrefix', () => {
  it('strips Re: prefix', () => {
    expect(stripSubjectPrefix('Re: Hello')).toBe('Hello')
  })

  it('strips Fwd: prefix', () => {
    expect(stripSubjectPrefix('Fwd: Hello')).toBe('Hello')
  })

  it('strips international prefixes', () => {
    expect(stripSubjectPrefix('AW: Termin')).toBe('Termin')
    expect(stripSubjectPrefix('SV: Møde')).toBe('Møde')
    expect(stripSubjectPrefix('TR: Document')).toBe('Document')
  })

  it('is case insensitive', () => {
    expect(stripSubjectPrefix('RE: Test')).toBe('Test')
    expect(stripSubjectPrefix('re: Test')).toBe('Test')
  })

  it('leaves subjects without prefix unchanged', () => {
    expect(stripSubjectPrefix('Hello World')).toBe('Hello World')
  })
})

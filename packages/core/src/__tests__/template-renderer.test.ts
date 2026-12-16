import { describe, it, expect } from 'vitest'
import { renderTemplate } from '../services/template-renderer.js'

describe('renderTemplate', () => {
  it('renders JSX with React Email components and data', async () => {
    const { html, text } = await renderTemplate(
      `
      import { Html, Body, Text, Button } from '@react-email/components'
      function Item({ label }) { return <Text>{label}</Text> }
      function Template({ name, items = [] }) {
        return (
          <Html>
            <Body>
              <Text>Hello {name}</Text>
              {items.map((label) => <Item key={label} label={label} />)}
              <Button href="https://example.com/start">Start</Button>
            </Body>
          </Html>
        )
      }
      `,
      { name: 'Ada', items: ['One', 'Two'] },
    )
    expect(text).toContain('Hello Ada')
    expect(text).toContain('One')
    expect(text).toContain('Two')
    expect(html).toContain('href="https://example.com/start"')
  })

  it('supports fragments and conditional children', async () => {
    const { text } = await renderTemplate(
      `function Template({ show }) { return <div><>{show && <p>shown</p>}{!show && <p>hidden</p>}</></div> }`,
      { show: true },
    )
    expect(text).toContain('shown')
    expect(text).not.toContain('hidden')
  })

  it('does not expose Node to template code', async () => {
    const { text } = await renderTemplate(
      `function Template() { return createElement('p', null, [typeof process, typeof require, typeof fetch].join(',')) }`,
    )
    expect(text).toContain('undefined,undefined,undefined')
  })

  it('blocks reaching the host through a function constructor', async () => {
    await expect(
      renderTemplate(
        `function Template() { const p = createElement.constructor('return process')(); return createElement('p', null, p.version) }`,
      ),
    ).rejects.toThrow(/process/)
  })

  it('rejects components that are not React Email components', async () => {
    await expect(
      renderTemplate(
        `function Template() { return { $$pigeons: 'element', type: { component: 'constructor' }, props: {}, children: [] } }`,
      ),
    ).rejects.toThrow(/Unknown component/)
  })

  it('rejects invalid tag names', async () => {
    await expect(
      renderTemplate(
        `function Template() { return { $$pigeons: 'element', type: 'p onload=x', props: {}, children: [] } }`,
      ),
    ).rejects.toThrow(/Invalid HTML tag/)
  })

  it('stops a template that never finishes, including inside a component', async () => {
    await expect(renderTemplate(`function Template() { while (true) {} }`)).rejects.toThrow(/took longer/)
    await expect(
      renderTemplate(`function Spin() { while (true) {} } function Template() { return <Spin /> }`),
    ).rejects.toThrow(/took longer/)
  })

  it('survives a template that exhausts the stack and keeps rendering afterwards', async () => {
    await expect(
      renderTemplate(`function f() { return f() } function Template() { return f() }`),
    ).rejects.toThrow(/Template failed to render/)
    const { text } = await renderTemplate(`const Template = () => createElement('p', null, 'still fine')`)
    expect(text).toContain('still fine')
  })

  it('requires a Template function that returns an element', async () => {
    await expect(renderTemplate(`const x = 1`)).rejects.toThrow(/Template function/)
    await expect(renderTemplate(`function Template() {}`)).rejects.toThrow(/must return an element/)
  })

  it('does not let props pollute object prototypes', async () => {
    await renderTemplate(
      `function Template() { return createElement('p', JSON.parse('{"__proto__":{"polluted":1}}'), 'safe') }`,
    )
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('fills {{placeholders}} in a plain HTML template', async () => {
    const { html, text } = await renderTemplate('<h1>Hello {{name}}</h1><p>{{missing}} stays</p>', { name: 'Ada' })
    expect(html).toBe('<h1>Hello Ada</h1><p>{{missing}} stays</p>')
    expect(text).toContain('HELLO ADA')
  })

  it('treats a template without code as text, not JSX', async () => {
    const { html } = await renderTemplate('Hi {{name}}, your code is {{code}}.', { name: 'Ada', code: 123 })
    expect(html).toBe('Hi Ada, your code is 123.')
  })

  it('refuses code that does not define Template instead of sending it as HTML', async () => {
    const source = `import { Html } from '@react-email/components'\nexport default function Welcome() { return <Html /> }`
    await expect(renderTemplate(source)).rejects.toThrow(/Template function/)
  })
})

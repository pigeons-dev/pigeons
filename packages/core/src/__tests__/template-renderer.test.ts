import { describe, it, expect } from 'vitest'
import { renderForContact, renderTemplate } from '../services/template-renderer.js'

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

describe('renderForContact', () => {
  const contact = { email: 'ada@example.com', firstName: 'Ada', lastName: null, properties: { plan: 'Pro', empty: null } }

  it('fills an HTML template with the contact fields, properties and unsubscribe link', async () => {
    const { subject, html } = await renderForContact(
      { subject: 'Hi {{firstName}}', body: '<p>{{firstName}} on {{plan}} ({{email}})</p><a href="{{unsubscribeUrl}}">x</a>' },
      {},
      contact,
      'https://pigeons.example.com/v1/u/tok',
    )
    expect(subject).toBe('Hi Ada')
    expect(html).toBe('<p>Ada on Pro (ada@example.com)</p><a href="https://pigeons.example.com/v1/u/tok">x</a>')
  })

  it('uses the sender data as a default when the contact has no value', async () => {
    const { html } = await renderForContact(
      { subject: 's', body: 'Hello {{firstName}} {{lastName}}' },
      { firstName: 'there', lastName: 'friend' },
      contact,
      null,
    )
    expect(html).toBe('Hello Ada friend')
  })

  it('escapes contact fields in an HTML template, but not the sender data', async () => {
    const { subject, html } = await renderForContact(
      { subject: 'Hi {{firstName}}', body: '<p>{{firstName}}</p>{{banner}}' },
      { banner: '<b>Sale</b>' },
      { ...contact, firstName: '<img src=x onerror=alert(1)>\r\nBcc: evil@example.net' },
      null,
    )
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).not.toContain('<img')
    expect(html).toContain('<b>Sale</b>')
    expect(subject).not.toMatch(/[\r\n]/)
  })

  it('passes the same values to a JSX template, where React escapes them', async () => {
    const { html } = await renderForContact(
      {
        subject: 's',
        body: `function Template({ firstName, plan, unsubscribeUrl }) { return <div><p>{firstName} / {plan}</p><a href={unsubscribeUrl}>x</a></div> }`,
      },
      {},
      { ...contact, firstName: '<Ada>' },
      'https://pigeons.example.com/v1/u/tok',
    )
    expect(html).toContain('&lt;Ada&gt;')
    expect(html).toContain('Pro')
    expect(html).toContain('href="https://pigeons.example.com/v1/u/tok"')
  })
})

describe('a template or its data made to be expensive', () => {
  const markdown = 'function Template({ text }) { return <Html><Body><Markdown>{text}</Markdown></Body></Html> }'
  const small = 'function Template() { return <Html><Body><Text>Hi</Text></Body></Html> }'
  // In a product this is what a user typed into a form. It took more than two minutes to render
  const hostile = { text: '['.repeat(200_000) + '*'.repeat(200_000) }

  it('is stopped, while the server goes on answering and other organizations are served', async () => {
    let longestPause = 0
    let last = Date.now()
    const clock = setInterval(() => {
      longestPause = Math.max(longestPause, Date.now() - last)
      last = Date.now()
    }, 20)
    const order: string[] = []
    const slow = ['first', 'second'].map((name) =>
      renderTemplate(markdown, hostile, 'org_a').then(() => 'rendered', (err: Error) => (order.push(name), err.message)),
    )
    // Asked for last, and served after the first slow one, not after both
    const other = await renderTemplate(small, {}, 'org_b')
    order.push('other organization')
    expect(other.html).toContain('Hi')
    expect(await Promise.all(slow)).toEqual([
      'Template failed to render: took longer than 3 seconds',
      'Template failed to render: took longer than 3 seconds',
    ])
    expect(order).toEqual(['first', 'other organization', 'second'])
    clearInterval(clock)
    // Far below the minutes it would stand still, and above what a slow machine pauses by itself
    expect(longestPause).toBeLessThan(10_000)
    expect((await renderTemplate(small, {}, 'org_a')).html).toContain('Hi')
  }, 90_000)

  it('answers a mistake in a template as a mistake, not as a server error', async () => {
    await expect(renderTemplate('function Template() { return <div style="color: red">x</div> }')).rejects.toMatchObject({
      statusCode: 400, code: 'template_error',
    })
  })
})

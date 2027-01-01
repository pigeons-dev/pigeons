import { render, toPlainText } from '@react-email/render'
import { transform } from 'sucrase'
import {
  newQuickJSWASMModuleFromVariant,
  shouldInterruptAfterDeadline,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core'
import quickJsVariant from '@jitl/quickjs-wasmfile-release-sync'
import { ValidationError } from '../utils/errors.js'
import { renderInWorker } from './render-pool.js'

// Template code is untrusted. It runs inside QuickJS compiled to WebAssembly, a separate JavaScript engine with no
// access to Node (no process, require, network or file system). There it only builds a description of the email as
// plain data. The real React Email components are created from that data here, outside the sandbox.
//
// The data a template is filled with is untrusted too: in a customer's product it often holds what their users typed.
// Turning it into HTML can take minutes and gigabytes (a long text in a Markdown or CodeBlock component), so all of
// this runs in a worker thread that is stopped when it takes too long: see render-pool.ts. Only renderTemplateHere
// does the work, and only the worker calls it.

const TIMEOUT_MS = 1000
const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024
const STACK_LIMIT_BYTES = 256 * 1024
const MAX_TREE_CHARS = 4 * 1024 * 1024
const MAX_DEPTH = 200
const HTML_TAG = /^[a-zA-Z][a-zA-Z0-9:-]*$/

// Defined inside the sandbox before the template runs. createElement calls the template's own function components
// right away, so only HTML tags and React Email component names are left in the tree that comes back.
const SANDBOX_PRELUDE = `
const __component = (name) => Object.freeze({ $$pigeons: 'component', name });
const Fragment = __component('Fragment');
function createElement(type, props, ...children) {
  const { children: propChildren, ...rest } = props ?? {};
  const kids = children.length > 0 ? children : propChildren === undefined ? [] : [propChildren];
  if (typeof type === 'function') {
    return type({ ...rest, children: kids.length === 0 ? undefined : kids.length === 1 ? kids[0] : kids });
  }
  if (typeof type === 'string') return { $$pigeons: 'element', type, props: rest, children: kids };
  if (type && type.$$pigeons === 'component') {
    return { $$pigeons: 'element', type: { component: type.name }, props: rest, children: kids };
  }
  throw new TypeError('Unknown element type. Use an HTML tag, a React Email component or a function component.');
}
const React = Object.freeze({ createElement, Fragment });
const data = JSON.parse(__dataJson);
`

const SANDBOX_RUN = `
;(() => {
  const _exported = typeof Template === 'function' ? Template
    : typeof exports !== 'undefined' && typeof exports.default === 'function' ? exports.default
    : null;
  if (!_exported) throw new Error('Template must export a Template function');
  return JSON.stringify(_exported(data)) ?? 'null';
})()
`

interface ReactEmail {
  createElement: typeof import('react').createElement
  Fragment: typeof import('react').Fragment
  /** React Email components a template may use, by name */
  components: Map<string, React.ElementType>
  /** Other exports of @react-email/components, such as CodeBlock themes, as JSON */
  values: Map<string, string>
}

let reactEmailPromise: Promise<ReactEmail> | null = null
let quickJsPromise: Promise<QuickJSWASMModule> | null = null

function loadReactEmail(): Promise<ReactEmail> {
  reactEmailPromise ??= (async () => {
    const React = await import('react')
    const exported = (await import('@react-email/components')) as Record<string, unknown>
    const components = new Map<string, React.ElementType>()
    const values = new Map<string, string>()
    for (const [name, value] of Object.entries(exported)) {
      const isComponent =
        typeof value === 'function' || (typeof value === 'object' && value !== null && '$$typeof' in value)
      if (isComponent && /^[A-Z]/.test(name)) components.set(name, value as React.ElementType)
      else if (typeof value === 'object' && value !== null) values.set(name, JSON.stringify(value))
    }
    return { createElement: React.createElement, Fragment: React.Fragment, components, values }
  })()
  return reactEmailPromise
}

function loadQuickJs(): Promise<QuickJSWASMModule> {
  // The package's types describe its CommonJS build, so the ESM default import needs a cast
  const variant = quickJsVariant as unknown as Parameters<typeof newQuickJSWASMModuleFromVariant>[0]
  quickJsPromise ??= newQuickJSWASMModuleFromVariant(variant) as Promise<QuickJSWASMModule>
  return quickJsPromise
}

const DEFINES_TEMPLATE = /\bfunction\s+Template\b|\b(?:const|let|var)\s+Template\s*=/
const STARTS_LIKE_CODE = /^\s*(?:import|export|function|const|let|var)\s/

/**
 * A template body is one of two kinds. JSX defines a function named Template and is rendered as React Email.
 * Anything else is plain HTML (or text) with {{name}} placeholders.
 */
export function isJsxTemplate(source: string): boolean {
  return DEFINES_TEMPLATE.test(source)
}

/** Replaces {{name}} with the matching value from data. Placeholders without a value are left as they are. */
export function fillPlaceholders(text: string, data: Record<string, unknown>): string {
  // One pass: a value that itself holds {{name}} is not filled in again with somebody else's value
  return text.replace(/\{\{([^{}]+)\}\}/g, (placeholder, key: string) =>
    Object.hasOwn(data, key) && data[key] != null ? String(data[key]) : placeholder,
  )
}

function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

interface TemplateContact {
  email: string
  firstName: string | null
  lastName: string | null
  properties: Record<string, unknown> | null
}

/** A contact's own values for a template: custom properties, then email, firstName and lastName. */
function contactFields(contact: TemplateContact): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(contact.properties ?? {})) {
    if (value != null) fields[key] = value
  }
  fields.email = contact.email
  if (contact.firstName != null) fields.firstName = contact.firstName
  if (contact.lastName != null) fields.lastName = contact.lastName
  return fields
}

/**
 * Renders a campaign or sequence email for one contact. The template gets the sender's data, the contact's own
 * fields (which win, so the sender's data works as a default such as firstName: "there") and unsubscribeUrl.
 *
 * Contact fields are written by other people, for example in a signup form. In a JSX template React escapes
 * them. In an HTML template they are escaped here, so a contact cannot put markup into the email.
 */
export async function renderForContact(
  template: { subject: string; body: string | null },
  data: Record<string, unknown>,
  contact: TemplateContact,
  unsubscribeLink: string | null,
  owner?: string,
): Promise<{ subject: string; html: string }> {
  const fields = contactFields(contact)
  const unsubscribeUrl = unsubscribeLink ?? ''

  // A subject is one line of plain text: nothing to escape, but no line breaks from contact data either
  const subject = fillPlaceholders(template.subject, { ...data, ...fields }).replace(/[\r\n]+/g, ' ')

  if (!template.body) return { subject, html: '' }

  if (isJsxTemplate(template.body)) {
    const { html } = await renderTemplate(template.body, { ...data, ...fields, unsubscribeUrl }, owner)
    return { subject, html }
  }

  const escaped = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, escapeHtml(value)]))
  const { html } = await renderTemplate(template.body, { ...data, ...escaped, unsubscribeUrl }, owner)
  return { subject, html }
}

/**
 * Renders a template of either kind to the HTML and plain-text bodies of an email. `owner` is the organization it
 * is rendered for: each one waits in its own line, so one with many slow templates does not hold up the others.
 */
export function renderTemplate(
  source: string,
  data: Record<string, unknown> = {},
  owner = 'default',
): Promise<{ html: string; text: string }> {
  return renderInWorker(source, data, owner)
}

/** Loads what rendering needs, so that the first template does not pay for it. */
export async function warmUp(): Promise<void> {
  await Promise.all([loadReactEmail(), loadQuickJs()])
}

/** Does the rendering, in the thread it is called from. It can take as long as the template and its data make it. */
export async function renderTemplateHere(
  source: string,
  data: Record<string, unknown> = {},
): Promise<{ html: string; text: string }> {
  if (!isJsxTemplate(source)) {
    // Code without a Template function is a mistake in a JSX template. Sending it as HTML would mail the source.
    if (STARTS_LIKE_CODE.test(source)) {
      throw new ValidationError('Template failed to render: Template must export a Template function', 'template_error')
    }
    const html = fillPlaceholders(source, data)
    return { html, text: toPlainText(html) }
  }

  const element = await buildElement(source, data)
  const html = await render(element, { pretty: true })
  const text = await render(element, { plainText: true })
  return { html, text }
}

async function buildElement(
  source: string,
  data: Record<string, unknown>,
): Promise<React.ReactElement> {
  const reactEmail = await loadReactEmail()

  const stripped = source
    .replace(/^[ \t]*import\s+.*?from\s+['"].*?['"];?\s*$/gm, '')
    .replace(/^[ \t]*import\s+{[^}]*}\s+from\s+['"].*?['"];?\s*$/gm, '')
    .replace(/^[ \t]*export\s+default\s+\w+;?\s*$/gm, '')

  let code: string
  try {
    const result = transform(stripped, {
      transforms: ['jsx', 'typescript'],
      jsxRuntime: 'classic',
      production: true,
    })
    code = result.code
  } catch {
    code = stripped
  }

  const tree = await runInSandbox(code, data, reactEmail)

  let parsed: unknown
  try {
    parsed = JSON.parse(tree)
  } catch {
    throw new ValidationError('Template did not return a valid element', 'template_error')
  }
  const isElement = typeof parsed === 'object' && parsed !== null && (parsed as { $$pigeons?: unknown }).$$pigeons === 'element'
  if (!isElement) throw new ValidationError('Template must return an element', 'template_error')
  return revive(parsed, reactEmail, 0) as React.ReactElement
}

/** Runs the template in a fresh QuickJS runtime and returns the element tree it built, as JSON. */
async function runInSandbox(
  code: string,
  data: Record<string, unknown>,
  reactEmail: ReactEmail,
): Promise<string> {
  const quickJs = await loadQuickJs()

  let declarations = ''
  for (const name of reactEmail.components.keys()) {
    declarations += `const ${name} = __component(${JSON.stringify(name)});\n`
  }
  // Themes are large, so only the ones the template mentions are passed in
  for (const [name, json] of reactEmail.values) {
    if (code.includes(name)) declarations += `const ${name} = JSON.parse(${JSON.stringify(json)});\n`
  }

  let failure: string | null = null
  let result: string | null = null
  let healthy = true

  const runtime = quickJs.newRuntime()
  try {
    runtime.setMemoryLimit(MEMORY_LIMIT_BYTES)
    runtime.setMaxStackSize(STACK_LIMIT_BYTES)
    runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + TIMEOUT_MS))
    const context = runtime.newContext()
    try {
      const dataJson = context.newString(JSON.stringify(data))
      context.setProp(context.global, '__dataJson', dataJson)
      dataJson.dispose()

      const evaluated = context.evalCode(`${SANDBOX_PRELUDE}${declarations}${code}\n${SANDBOX_RUN}`)
      if (evaluated.error) {
        const error = context.dump(evaluated.error) as { name?: string; message?: string } | string
        if (evaluated.error.alive) evaluated.error.dispose()
        const message = typeof error === 'string' ? error : (error?.message ?? 'unknown error')
        failure = message === 'interrupted' ? `took longer than ${TIMEOUT_MS} ms` : message
      } else {
        result = context.typeof(evaluated.value) === 'string' ? context.getString(evaluated.value) : null
        if (evaluated.value.alive) evaluated.value.dispose()
      }
    } finally {
      context.dispose()
    }
  } catch (err) {
    // A template that exhausts the stack or memory can leave the engine in a bad state
    healthy = false
    if (result === null) failure ??= err instanceof Error ? err.message : 'sandbox error'
  } finally {
    try {
      runtime.dispose()
    } catch {
      healthy = false
    }
  }

  // Start from a clean engine next time, so nothing leaks from a template that broke this one
  if (!healthy) quickJsPromise = null

  if (failure !== null) throw new ValidationError(`Template failed to render: ${failure}`, 'template_error')
  if (result === null) throw new ValidationError('Template did not return an element', 'template_error')
  if (result.length > MAX_TREE_CHARS) {
    throw new ValidationError('Template output is too large', 'template_error')
  }
  return result
}

/** Turns the plain data built in the sandbox into real React elements. Only known components are allowed. */
function revive(value: unknown, reactEmail: ReactEmail, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new ValidationError('Template is nested too deeply', 'template_error')
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => revive(item, reactEmail, depth + 1))

  const node = value as Record<string, unknown>

  if (node.$$pigeons === 'component') {
    return resolveType({ component: node.name }, reactEmail)
  }

  if (node.$$pigeons === 'element') {
    const type = resolveType(node.type, reactEmail)
    const props = revivePlainObject(node.props, reactEmail, depth, true)
    const children = Array.isArray(node.children)
      ? node.children.map((child) => revive(child, reactEmail, depth + 1) as React.ReactNode)
      : []
    return reactEmail.createElement(type, props, ...children)
  }

  return revivePlainObject(node, reactEmail, depth, false)
}

function revivePlainObject(
  value: unknown,
  reactEmail: ReactEmail,
  depth: number,
  isProps: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, item] of Object.entries(value)) {
    if (key === '__proto__') continue
    if (isProps && key === 'ref') continue
    out[key] = revive(item, reactEmail, depth + 1)
  }
  return out
}

function resolveType(type: unknown, reactEmail: ReactEmail): React.ElementType {
  if (typeof type === 'string') {
    if (!HTML_TAG.test(type)) throw new ValidationError(`Invalid HTML tag '${type}' in template`, 'template_error')
    return type as React.ElementType
  }
  const name = typeof type === 'object' && type !== null ? (type as { component?: unknown }).component : undefined
  if (name === 'Fragment') return reactEmail.Fragment
  const component = typeof name === 'string' ? reactEmail.components.get(name) : undefined
  if (!component) throw new ValidationError(`Unknown component '${String(name)}' in template`, 'template_error')
  return component
}

export function interpolateSubject(
  subject: string,
  data: Record<string, unknown>,
): string {
  return subject.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    return data[key] != null ? String(data[key]) : `{{${key}}}`
  })
}

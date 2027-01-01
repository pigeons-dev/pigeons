// API key scopes.
//
//   (no scopes)         full access
//   *                   full access
//   contacts            read and write contacts
//   contacts:read       GET requests on contacts
//   contacts:write      POST, PATCH, PUT and DELETE requests on contacts
//   emails:send         same as emails:write
//   inbox:inb_...       one inbox: read it, read and send its messages, read and update its threads
//
// `contacts.read` is accepted as another spelling of `contacts:read`.

export const SCOPE_RESOURCES = [
  'emails',
  'domains',
  'api_keys',
  'templates',
  'contacts',
  'suppressions',
  'agents',
  'approvals',
  'audit',
  'inboxes',
  'webhooks',
  'campaigns',
  'sequences',
  'topics',
  'stats',
] as const

export type ScopeResource = (typeof SCOPE_RESOURCES)[number]
export type ScopeAction = 'read' | 'write'

type ParsedScope =
  | { kind: 'all' }
  | { kind: 'resource'; resource: ScopeResource; actions: ScopeAction[] }
  | { kind: 'inbox'; inboxId: string }

const ACTIONS: Record<string, ScopeAction[]> = {
  read: ['read'],
  write: ['write'],
  send: ['write'],
}

function parseScope(scope: string): ParsedScope | null {
  if (scope === '*') return { kind: 'all' }
  if (scope.startsWith('inbox:')) {
    const inboxId = scope.slice('inbox:'.length)
    return /^inb_[a-zA-Z0-9]+$/.test(inboxId) ? { kind: 'inbox', inboxId } : null
  }
  const [resource, action, ...rest] = scope.split(/[:.]/)
  if (rest.length > 0 || !(SCOPE_RESOURCES as readonly string[]).includes(resource)) return null
  if (action === undefined) return { kind: 'resource', resource: resource as ScopeResource, actions: ['read', 'write'] }
  if (action === 'send' && resource !== 'emails') return null
  const actions = ACTIONS[action]
  return actions ? { kind: 'resource', resource: resource as ScopeResource, actions } : null
}

/** Returns the scopes in their canonical spelling, or the first one that is not valid. */
export function normalizeScopes(scopes: string[]): { scopes: string[] } | { invalid: string } {
  const normalized: string[] = []
  for (const scope of scopes) {
    if (!parseScope(scope)) return { invalid: scope }
    normalized.push(scope.startsWith('inbox:') ? scope : scope.replace('.', ':'))
  }
  return { scopes: [...new Set(normalized)] }
}

/** Whether a key may perform an action on a whole resource. `null` scopes mean an unrestricted key. */
export function grants(scopes: string[] | null, resource: ScopeResource, action: ScopeAction): boolean {
  if (scopes === null) return true
  return scopes.some((scope) => {
    const parsed = parseScope(scope)
    if (!parsed) return false
    if (parsed.kind === 'all') return true
    return parsed.kind === 'resource' && parsed.resource === resource && parsed.actions.includes(action)
  })
}

/** The inboxes a key is limited to through `inbox:<id>` scopes. */
export function scopedInboxIds(scopes: string[] | null): Set<string> {
  const ids = new Set<string>()
  for (const scope of scopes ?? []) {
    const parsed = parseScope(scope)
    if (parsed?.kind === 'inbox') ids.add(parsed.inboxId)
  }
  return ids
}

/** Whether a key holding `granter` may create a key with `requested` scopes. A key can never hand out more than it has. */
export function canGrant(granter: string[] | null, requested: string[] | null): boolean {
  if (granter === null || granter.includes('*')) return true
  if (requested === null) return false
  return requested.every((scope) => {
    const parsed = parseScope(scope)
    if (!parsed || parsed.kind === 'all') return false
    if (parsed.kind === 'inbox') {
      return scopedInboxIds(granter).has(parsed.inboxId) || (grants(granter, 'inboxes', 'read') && grants(granter, 'inboxes', 'write'))
    }
    return parsed.actions.every((action) => grants(granter, parsed.resource, action))
  })
}

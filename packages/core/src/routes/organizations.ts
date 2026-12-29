import { pageSize } from '../utils/cursor.js'
import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { callingAgent, actorOf, apiKeyOf, organizationOf, requireAdmin } from '../middleware/context.js'
import { createApiKeyRecord } from '../services/api-key-service.js'
import {
  createOrganization,
  deleteOrganization,
  getOrganization,
  listOrganizations,
  removeOrganizationDomain,
  updateOrganization,
  updateOrganizationSettings,
} from '../services/organization-service.js'
import { audit } from '../services/audit.js'
import { createContactRule, deleteContactRule, listContactRules } from '../services/contact-rules.js'
import { ruleSchema } from './agents.js'
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js'
import { isMultiTenant } from '../services/domain-policy.js'
import { pauseSending, resumeSending, sendingOf } from '../services/sending.js'
import { erasePerson, exportOrganization } from '../services/retention.js'
import { oneAtATime } from '../utils/one-at-a-time.js'
import { grants } from '../utils/scopes.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const metadata = z.record(z.string(), z.unknown())

/** Recipients outside its own domains that an organization may write to in a day. `null` takes the limit away */
const dailyRecipientLimit = z.number().int().min(0).max(100_000_000).nullable()

const createSchema = z.object({
  name: z.string().min(1).max(255),
  externalId: z.string().min(1).max(255).optional(),
  metadata: metadata.optional(),
  dailyRecipientLimit: dailyRecipientLimit.optional(),
})

const updateSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  metadata: metadata.optional(),
  status: z.enum(['active', 'suspended']).optional(),
  dailyRecipientLimit: dailyRecipientLimit.optional(),
})

const settingsSchema = z.object({
  defaultDomain: z.string().min(1).nullable().optional(),
  fromEmail: z.string().email().nullable().optional(),
  approverEmail: z.string().email().nullable().optional(),
  aiNotice: z.string().min(1).max(500).nullable().optional(),
  /** Days after which mail, Slack messages and finished tasks are deleted. `null` keeps them for ever */
  messageRetentionDays: z.number().int().min(1).max(36_500).nullable().optional(),
})

const eraseSchema = z.object({
  address: z.string().email(),
  /** Leave the address off the suppression list, so that it can be written to again */
  keepContactable: z.boolean().optional(),
})

/** How long an export waits for a caller that has stopped reading */
const EXPORT_IDLE_MS = 30_000

/**
 * Writes a part of a long answer and waits until the caller has room for more. A caller that hangs up, or stops
 * reading, ends the wait: the export is one at a time for an organization, and would otherwise never be free again.
 */
function sendOn(res: Response, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (res.destroyed) return reject(new Error('The caller hung up'))
    if (res.write(text)) return resolve()
    const finish = (err?: Error) => {
      clearTimeout(idle)
      res.off('drain', drained)
      res.off('close', closed)
      if (err) reject(err)
      else resolve()
    }
    const drained = () => finish()
    const closed = () => finish(new Error('The caller hung up'))
    const idle = setTimeout(() => {
      finish(new Error('The caller stopped reading'))
      res.destroy()
    }, EXPORT_IDLE_MS)
    res.once('drain', drained)
    res.once('close', closed)
  })
}

/** Everything in the organization, or everything about a person: only a key that may do anything */
function requireFullAccess(req: Request) {
  requireAdmin(req)
  const { scopes } = apiKeyOf(req)
  if (scopes && !scopes.includes('*')) throw new ForbiddenError('This needs an API key without scopes', 'full_access_required')
}

/** `/v1/organizations`: the platform key manages every organization on the server. */
export function createOrganizationRoutes(db: DB, config: Config): Router {
  const router = Router()

  router.post('/', async (req, res, next) => {
    try {
      res.status(201).json(await createOrganization(db, createSchema.parse(req.body)))
    } catch (err) {
      next(err)
    }
  })

  router.get('/', async (req, res, next) => {
    try {
      const result = await listOrganizations(db, {
        limit: pageSize(req.query.limit),
        cursor: req.query.cursor as string | undefined,
        externalId: req.query.external_id as string | undefined,
      })
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.get('/:id', async (req, res, next) => {
    try {
      res.json(await getOrganization(db, req.params.id))
    } catch (err) {
      next(err)
    }
  })

  router.patch('/:id', async (req, res, next) => {
    try {
      res.json(await updateOrganization(db, req.params.id, updateSchema.parse(req.body)))
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:id', async (req, res, next) => {
    try {
      if (req.query.confirm !== req.params.id) {
        throw new ValidationError(
          `This deletes the organization and everything in it. Repeat the request with ?confirm=${req.params.id}`,
          'confirmation_required',
        )
      }
      res.json(await deleteOrganization(db, config, req.params.id))
    } catch (err) {
      next(err)
    }
  })

  // Whether the organization may send email, and how its mail has fared. Only the operator of the server decides here
  router.get('/:id/sending', async (req, res, next) => {
    try {
      const organization = await getOrganization(db, req.params.id)
      res.json(await sendingOf(db, organization.id))
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/sending/:change', async (req, res, next) => {
    try {
      const organization = await getOrganization(db, req.params.id)
      if (req.params.change === 'pause') res.json(await pauseSending(db, organization.id, 'operator', 'platform'))
      else if (req.params.change === 'resume') res.json(await resumeSending(db, organization.id, 'platform'))
      else throw new NotFoundError('Endpoint', req.params.change)
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/api-keys', async (req, res, next) => {
    try {
      const { name } = z.object({ name: z.string().min(1) }).parse(req.body)
      const organization = await getOrganization(db, req.params.id)
      res.status(201).json(await createApiKeyRecord(db, organization.id, { name }))
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:id/domains/:domain', async (req, res, next) => {
    try {
      res.json(await removeOrganizationDomain(db, config, req.params.id, req.params.domain))
    } catch (err) {
      next(err)
    }
  })

  return router
}

/** `/v1/organization`: the organization the calling key belongs to. */
export function createOwnOrganizationRoutes(db: DB, config: Config): Router {
  const router = Router()

  router.get('/', async (req, res, next) => {
    try {
      const organization = await getOrganization(db, organizationOf(req))
      // Who approves its messages, and the notes of the operator, are not for the agent
      res.json(callingAgent(req) ? { id: organization.id, name: organization.name } : organization)
    } catch (err) {
      next(err)
    }
  })

  router.get('/sending', async (req, res, next) => {
    try {
      requireAdmin(req)
      // These routes stand outside the scope check of the others. How much was sent and how it fared is statistics
      const { scopes } = apiKeyOf(req)
      if (!grants(scopes ?? null, 'stats', 'read') && !grants(scopes ?? null, 'domains', 'read')) {
        throw new ForbiddenError("This API key needs the 'stats:read' or the 'domains:read' scope")
      }
      res.json(await sendingOf(db, organizationOf(req)))
    } catch (err) {
      next(err)
    }
  })

  // On a server with several organizations a pause protects the others, so there only the operator lifts it
  router.post('/sending/:change', async (req, res, next) => {
    try {
      requireAdmin(req)
      const key = apiKeyOf(req)
      if (isMultiTenant(config)) throw new ForbiddenError('Pausing and resuming needs the platform key', 'platform_key_required')
      if (!grants(key.scopes ?? null, 'domains', 'write')) throw new ForbiddenError("This API key needs the 'domains:write' scope")
      if (req.params.change === 'pause') res.json(await pauseSending(db, key.organizationId, 'operator', actorOf(req)))
      else if (req.params.change === 'resume') res.json(await resumeSending(db, key.organizationId, actorOf(req)))
      else throw new NotFoundError('Endpoint', req.params.change)
    } catch (err) {
      next(err)
    }
  })

  // One organization's export at a time: it reads every row there is
  router.get('/export', async (req, res, next) => {
    try {
      requireFullAccess(req)
      const organizationId = organizationOf(req)
      await oneAtATime(`export:${organizationId}`, async () => {
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Content-Disposition', 'attachment; filename="pigeons-export.json"')
        res.setHeader('Cache-Control', 'no-store')
        await exportOrganization(db, organizationId, (text) => sendOn(res, text))
        res.end()
      })
      await audit(db, organizationId, { actor: actorOf(req), action: 'organization.exported' })
    } catch (err) {
      if (res.headersSent) res.destroy()
      else next(err)
    }
  })

  router.post('/erase', async (req, res, next) => {
    try {
      requireFullAccess(req)
      const { address, ...opts } = eraseSchema.parse(req.body)
      res.json(await erasePerson(db, organizationOf(req), address, opts, actorOf(req)))
    } catch (err) {
      next(err)
    }
  })

  router.patch('/', async (req, res, next) => {
    try {
      requireAdmin(req)
      const key = apiKeyOf(req)
      const needs = (resource: 'domains' | 'agents') => {
        if (grants(key.scopes ?? null, resource, 'write')) return
        throw new ForbiddenError(`This API key needs the '${resource}:write' scope`)
      }
      // Every setting belongs to one of the two. A key that may change neither is refused before anything is read
      if (!grants(key.scopes ?? null, 'domains', 'write') && !grants(key.scopes ?? null, 'agents', 'write')) needs('domains')
      const body = settingsSchema.parse(req.body)
      if (Object.keys(body).length === 0) throw new ValidationError('Name a setting to change')
      if (body.defaultDomain !== undefined || body.fromEmail !== undefined) needs('domains')
      // Whoever sets the approver decides who can release held messages
      if (body.approverEmail !== undefined || body.aiNotice !== undefined) needs('agents')
      // Shortening it deletes mail
      if (body.messageRetentionDays !== undefined) requireFullAccess(req)
      const organization = await updateOrganizationSettings(db, config, key.organizationId, body)
      await audit(db, key.organizationId, { actor: actorOf(req), action: 'organization.updated', detail: body })
      res.json(organization)
    } catch (err) {
      next(err)
    }
  })

  return router
}

/** `/v1/rules`: contact rules for every agent of the organization. */
export function createRuleRoutes(db: DB): Router {
  const router = Router()

  router.get('/', async (req, res, next) => {
    try {
      res.json(await listContactRules(db, organizationOf(req), null))
    } catch (err) {
      next(err)
    }
  })

  router.post('/', async (req, res, next) => {
    try {
      res.status(201).json(await createContactRule(db, organizationOf(req), null, ruleSchema.parse(req.body), actorOf(req)))
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:id', async (req, res, next) => {
    try {
      res.json(await deleteContactRule(db, organizationOf(req), null, req.params.id, actorOf(req)))
    } catch (err) {
      next(err)
    }
  })

  return router
}

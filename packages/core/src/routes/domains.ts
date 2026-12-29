import { Router } from 'express'
import { z } from 'zod'
import {
  addDomain,
  verifyDomain,
  listDomains,
  deleteDomain,
} from '../services/domain-service.js'
import { getDomainStats } from '../services/stats-service.js'
import { audit } from '../services/audit.js'
import { actorOf, organizationOf } from '../middleware/context.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

/** Names of up to 63 letters, digits and hyphens with dots between them, and one of letters at the end (or xn--..., in another alphabet) */
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,58}[a-z0-9])(?![\s\S])/i

const addDomainSchema = z.object({
  domain: z
    .string()
    .min(1)
    .max(253)
    .regex(DOMAIN, 'Invalid domain format'),
  capabilities: z
    .object({
      sending: z.boolean().default(true),
      receiving: z.boolean().default(false),
    })
    .optional(),
})

export function createDomainRoutes(db: DB, config: Config): Router {
  const router = Router()

  router.post('/', async (req, res, next) => {
    try {
      const body = addDomainSchema.parse(req.body)
      const result = await addDomain(db, config, organizationOf(req), body.domain)
      await audit(db, organizationOf(req), { actor: actorOf(req), action: 'domain.added', target: result.domain })
      res.status(201).json(result)
    } catch (err) {
      next(err)
    }
  })

  router.get('/', async (req, res, next) => {
    try {
      const data = await listDomains(db, organizationOf(req))
      res.json({ data })
    } catch (err) {
      next(err)
    }
  })

  router.get('/:id/stats', async (req, res, next) => {
    try {
      const stats = await getDomainStats(db, organizationOf(req), req.params.id)
      res.json(stats)
    } catch (err) {
      next(err)
    }
  })

  router.get('/:id/verify', async (req, res, next) => {
    try {
      const result = await verifyDomain(db, config, organizationOf(req), req.params.id)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:id', async (req, res, next) => {
    try {
      const result = await deleteDomain(db, config, organizationOf(req), req.params.id)
      await audit(db, organizationOf(req), { actor: actorOf(req), action: 'domain.deleted', target: req.params.id })
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  return router
}

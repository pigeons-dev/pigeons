import { Router } from 'express'
import { z } from 'zod'
import { apiKeyOf, organizationOf } from '../middleware/context.js'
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
import { ForbiddenError, ValidationError } from '../utils/errors.js'
import { grants } from '../utils/scopes.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const metadata = z.record(z.string(), z.unknown())

const createSchema = z.object({
  name: z.string().min(1).max(255),
  externalId: z.string().min(1).max(255).optional(),
  metadata: metadata.optional(),
})

const updateSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  metadata: metadata.optional(),
  status: z.enum(['active', 'suspended']).optional(),
})

const settingsSchema = z.object({
  defaultDomain: z.string().min(1).nullable().optional(),
  fromEmail: z.string().email().nullable().optional(),
})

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
        limit: req.query.limit ? parseInt(req.query.limit as string) : undefined,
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
      res.json(await getOrganization(db, organizationOf(req)))
    } catch (err) {
      next(err)
    }
  })

  router.patch('/', async (req, res, next) => {
    try {
      const key = apiKeyOf(req)
      if (key.kind === 'agent') throw new ForbiddenError('An agent key cannot do that. Use an admin key', 'admin_key_required')
      if (!grants(key.scopes ?? null, 'domains', 'write')) {
        throw new ForbiddenError("This API key needs the 'domains:write' scope")
      }
      res.json(await updateOrganizationSettings(db, config, key.organizationId, settingsSchema.parse(req.body)))
    } catch (err) {
      next(err)
    }
  })

  return router
}

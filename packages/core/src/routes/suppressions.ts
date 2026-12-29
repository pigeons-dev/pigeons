import { Router } from 'express'
import { z } from 'zod'
import { actorOf, organizationOf } from '../middleware/context.js'
import { addSuppression, getSuppression, listSuppressions, removeSuppression } from '../services/sending.js'
import type { DB } from '../db/index.js'

const addSchema = z.object({
  address: z.string().email(),
  /** Why, for whoever reads the list later */
  note: z.string().max(500).optional(),
})

/** `/v1/suppressions`: the addresses an organization no longer writes to. Bounces and complaints add to it by themselves. */
export function createSuppressionRoutes(db: DB): Router {
  const router = Router()

  router.get('/', async (req, res, next) => {
    try {
      res.json(
        await listSuppressions(db, organizationOf(req), {
          limit: req.query.limit,
          cursor: req.query.cursor as string | undefined,
          reason: req.query.reason as string | undefined,
        }),
      )
    } catch (err) {
      next(err)
    }
  })

  router.post('/', async (req, res, next) => {
    try {
      res.status(201).json(await addSuppression(db, organizationOf(req), addSchema.parse(req.body), actorOf(req)))
    } catch (err) {
      next(err)
    }
  })

  router.get('/:idOrAddress', async (req, res, next) => {
    try {
      res.json(await getSuppression(db, organizationOf(req), req.params.idOrAddress))
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:idOrAddress', async (req, res, next) => {
    try {
      res.json(await removeSuppression(db, organizationOf(req), req.params.idOrAddress, actorOf(req)))
    } catch (err) {
      next(err)
    }
  })

  return router
}

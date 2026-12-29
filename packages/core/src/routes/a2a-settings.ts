import { z } from 'zod'
import type { Request, Router } from 'express'
import { actorOf, organizationOf, requireAdmin } from '../middleware/context.js'
import { addContact, getA2a, removeContact, renewKey, setA2a } from '../services/a2a/contacts.js'
import { getAgent } from '../services/agent-service.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const enableSchema = z.object({ enabled: z.boolean() })
const contactSchema = z.object({
  name: z.string().min(1).max(100),
  invite: z.boolean().optional(),
  cardUrl: z.string().url().max(2000).optional(),
  key: z.string().min(1).max(4000).regex(/^[\x21-\x7e]+$/, 'A key has no spaces or line breaks').optional(),
})

/** Who an agent works with on other servers: /v1/agents/:agent/a2a. Only an operator changes it. */
export function addA2aSettingsRoutes(router: Router, db: DB, config: Config, agentOf: (req: Request) => string): void {
  const route = (work: (req: Request, res: any) => Promise<unknown>) => async (req: any, res: any, next: any) => {
    try {
      if (req.method !== 'GET') requireAdmin(req)
      res.json(await work(req, res))
    } catch (err) {
      next(err)
    }
  }
  const find = (req: Request) => getAgent(db, organizationOf(req), agentOf(req))

  router.get('/:agent/a2a', route(async (req) => getA2a(db, config, organizationOf(req), await find(req))))

  router.patch('/:agent/a2a', route(async (req) => {
    const agent = await find(req)
    return setA2a(db, config, organizationOf(req), agent, enableSchema.parse(req.body).enabled, actorOf(req))
  }))

  router.post('/:agent/a2a/contacts', route(async (req, res) => {
    const agent = await find(req)
    const contact = await addContact(db, organizationOf(req), agent, contactSchema.parse(req.body), actorOf(req))
    res.status(201)
    return contact
  }))

  router.post('/:agent/a2a/contacts/:contact/key', route(async (req) =>
    renewKey(db, organizationOf(req), await find(req), req.params.contact as string, actorOf(req)),
  ))

  router.delete('/:agent/a2a/contacts/:contact', route(async (req) =>
    removeContact(db, organizationOf(req), await find(req), req.params.contact as string, actorOf(req)),
  ))
}

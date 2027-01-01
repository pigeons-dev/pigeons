#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createPigeonsMcpServer } from './server.js'

const args = process.argv.slice(2)

function getFlag(name: string): string | undefined {
  const idx = args.indexOf(`--${name}`)
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1]
  return undefined
}

// --read-only (or PIGEONS_MCP_READ_ONLY=true) hides every tool that sends email or changes data
const readOnly = args.includes('--read-only') || process.env.PIGEONS_MCP_READ_ONLY === 'true'

const baseUrl = (getFlag('url') ?? process.env.PIGEONS_URL ?? '').replace(/\/+$/, '')
const apiKey = getFlag('api-key') ?? process.env.PIGEONS_API_KEY ?? ''

if (!baseUrl) {
  process.stderr.write('Missing Pigeons URL. Set PIGEONS_URL or pass --url <url>\n')
  process.exit(1)
}

if (!apiKey) {
  process.stderr.write('Missing API key. Set PIGEONS_API_KEY or pass --api-key <key>\n')
  process.exit(1)
}

await createPigeonsMcpServer({ baseUrl, apiKey, readOnly }).connect(new StdioServerTransport())

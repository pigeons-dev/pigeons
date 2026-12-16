import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export interface ResolvedConfig {
  url: string
  apiKey: string
}

const CONFIG_DIR = join(homedir(), '.config', 'pigeons')
const CONFIG_FILE = join(CONFIG_DIR, 'config.json')

interface StoredConfig {
  url?: string
  apiKey?: string
}

function loadStoredConfig(): StoredConfig {
  try {
    if (!existsSync(CONFIG_FILE)) return {}
    return JSON.parse(readFileSync(CONFIG_FILE, 'utf-8'))
  } catch {
    return {}
  }
}

export function saveConfig(config: StoredConfig): void {
  // The file holds an API key, so only the current user may read it
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
  chmodSync(CONFIG_FILE, 0o600)
}

export function resolveConfig(opts?: { url?: string; apiKey?: string }): ResolvedConfig {
  const stored = loadStoredConfig()

  const url = opts?.url ?? process.env.PIGEONS_URL ?? stored.url
  const apiKey = opts?.apiKey ?? process.env.PIGEONS_API_KEY ?? stored.apiKey

  if (!url) {
    console.error(
      'Error: No Pigeons URL configured.\n' +
        'Set it with: pigeons login --url <url>\n' +
        'Or set PIGEONS_URL environment variable.',
    )
    process.exit(1)
  }

  if (!apiKey) {
    console.error(
      'Error: No API key configured.\n' +
        'Set it with: pigeons login\n' +
        'Or set PIGEONS_API_KEY environment variable.',
    )
    process.exit(1)
  }

  return { url: url.replace(/\/+$/, ''), apiKey }
}

export function getConfigPath(): string {
  return CONFIG_FILE
}

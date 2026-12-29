import dns from 'node:dns'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { isBlockedAddress, validateWebhookUrl, fetchWebhook, safeLookup } from '../utils/url-validation.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '192.0.0.8',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fec0::1',
    'ff02::1',
    'not-an-ip',
  ])('blocks %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true)
  })

  it.each(['8.8.8.8', '93.184.216.34', '172.32.0.1', '::ffff:8.8.8.8', '2606:4700:4700::1111'])(
    'allows %s',
    (ip) => {
      expect(isBlockedAddress(ip)).toBe(false)
    },
  )
})

describe('validateWebhookUrl', () => {
  it.each([
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'http://[64:ff9b::7f00:1]/',
    'http://[fec0::1]/',
    'http://224.0.0.1/',
    'http://192.0.0.8/',
    'http://2130706433/',
    'http://169.254.169.254/',
    'http://localhost/',
  ])('rejects %s', async (url) => {
    await expect(validateWebhookUrl(url)).rejects.toThrow(/private or reserved/)
  })

  it('rejects other schemes and invalid URLs', async () => {
    await expect(validateWebhookUrl('ftp://example.com/hook')).rejects.toThrow(/scheme/)
    await expect(validateWebhookUrl('not a url')).rejects.toThrow(/Invalid webhook URL/)
  })

  it('rejects a hostname when any of its addresses is private', async () => {
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ] as never)
    await expect(validateWebhookUrl('https://hooks.example.com/x')).rejects.toThrow(/private or reserved/)
  })

  it('refuses a hostname that does not exist, or that leads nowhere', async () => {
    vi.spyOn(dns.promises, 'lookup').mockRejectedValueOnce(new Error('ENOTFOUND')).mockResolvedValueOnce([] as never)
    await expect(validateWebhookUrl('https://nowhere.example.com/')).rejects.toThrow("Cannot resolve webhook hostname 'nowhere.example.com'")
    await expect(validateWebhookUrl('https://nowhere.example.com/')).rejects.toThrow(/private or reserved/)
  })

  it('accepts a public address', async () => {
    await expect(validateWebhookUrl('https://93.184.216.34/hook')).resolves.toBeUndefined()
  })
})

describe('safeLookup', () => {
  /** What a connection gets for a name that leads to these addresses */
  const look = (found: string[] | Error, all: boolean) => {
    vi.spyOn(dns, 'lookup').mockImplementation(((_host: string, _options: unknown, done: Function) =>
      found instanceof Error ? done(found) : done(null, found.map((address) => ({ address, family: 4 })))) as never)
    return new Promise((resolve) => safeLookup('hooks.example.com', { all }, ((...answer: unknown[]) => resolve(answer)) as never))
  }

  it('hands on the addresses it checked, in the form that was asked for', async () => {
    expect(await look(['93.184.216.34', '93.184.216.35'], true)).toEqual([null, [{ address: '93.184.216.34', family: 4 }, { address: '93.184.216.35', family: 4 }]])
    expect(await look(['93.184.216.34'], false)).toEqual([null, '93.184.216.34', 4])
  })

  it('refuses a name with one bad address among good ones, one without any, and one that cannot be found', async () => {
    for (const found of [['93.184.216.34', '10.0.0.5'], [], ['169.254.169.254']]) {
      const [error, addresses] = (await look(found, true)) as [Error, unknown[]]
      expect([found, error?.message, addresses]).toEqual([found, expect.stringMatching(/private or reserved/), []])
    }
    expect(await look(new Error('ENOTFOUND'), true)).toEqual([new Error('ENOTFOUND'), []])
  })

  it('refuses a hostname that resolves to loopback', async () => {
    const error = await new Promise<Error | null>((resolve) => {
      safeLookup('localhost', { all: true }, (err) => resolve(err))
    })
    expect(error?.message).toMatch(/private or reserved/)
  })
})

describe('fetchWebhook', () => {
  it('blocks DNS rebinding: a host that validates as public but connects to loopback', async () => {
    let hits = 0
    const server = http.createServer((_req, res) => {
      hits++
      res.end('internal')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    // First answer (validation) is public, the answer at connect time is loopback
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never)
    vi.spyOn(dns, 'lookup').mockImplementation(((_host: string, _opts: unknown, cb: Function) => {
      cb(null, [{ address: '127.0.0.1', family: 4 }])
    }) as never)

    try {
      await expect(
        fetchWebhook(`http://rebind.example.com:${port}/`, { method: 'POST', body: '{}' }),
      ).rejects.toThrow()
      expect(hits).toBe(0)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

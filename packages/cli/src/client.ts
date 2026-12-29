import type { ResolvedConfig } from './config.js'

export function createClient(config: ResolvedConfig) {
  async function request<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const url = `${config.url}${path}`
    const res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.apiKey,
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    })

    const data = (await res.json()) as any

    if (!res.ok) {
      const msg = data?.error?.message ?? `HTTP ${res.status}`
      throw Object.assign(new Error(msg), { status: res.status, code: data?.error?.code as string | undefined })
    }

    return data as T
  }

  /** Fetches a file: its bytes, and the name and kind the server gives for it. */
  async function getFile(path: string): Promise<{ filename: string; contentType: string; content: Uint8Array }> {
    const res = await fetch(`${config.url}${path}`, { headers: { 'x-api-key': config.apiKey } })
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as any
      throw Object.assign(new Error(data?.error?.message ?? `HTTP ${res.status}`), { status: res.status, code: data?.error?.code as string | undefined })
    }
    const named = /filename\*=UTF-8''([^;]+)/i.exec(res.headers.get('content-disposition') ?? '')
    return {
      filename: named ? decodeURIComponent(named[1]) : 'attachment',
      contentType: res.headers.get('x-attachment-content-type') ?? 'application/octet-stream',
      content: new Uint8Array(await res.arrayBuffer()),
    }
  }

  return {
    getFile,
    get: <T = any>(path: string) => request<T>('GET', path),
    post: <T = any>(path: string, body: unknown, headers?: Record<string, string>) => request<T>('POST', path, body, headers),
    patch: <T = any>(path: string, body: unknown) => request<T>('PATCH', path, body),
    delete: <T = any>(path: string) => request<T>('DELETE', path),
  }
}

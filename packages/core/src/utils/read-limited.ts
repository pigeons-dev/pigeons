/**
 * The start of an answer from somebody else's server, as text. Such a server decides how much it sends, and can send
 * without end, or a few kilobytes that unpack to gigabytes. Reading stops at `maxBytes` and the rest is refused.
 */
export async function readStart(response: { body: ReadableStream<Uint8Array> | null }, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (size < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value.subarray(0, maxBytes - size))
      size += value.length
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks).toString('utf8')
}

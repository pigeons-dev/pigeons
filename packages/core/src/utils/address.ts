/**
 * A From line with a name. The name is somebody's text, so it is written in a way that cannot hold a second
 * address: in quotes, without the characters that end them, or encoded when it has letters outside ASCII.
 */
export function formatSender(name: string | null | undefined, address: string): string {
  const clean = (name ?? '').replace(/[\u0000-\u001f\u007f"\\<>]/g, (c) => (c === '\n' || c === '\r' ? ' ' : '')).replace(/\s+/g, ' ').trim().slice(0, 200)
  if (!clean) return address
  return /^[\x20-\x7e]*$/.test(clean) ? `"${clean}" <${address}>` : `=?UTF-8?B?${Buffer.from(clean).toString('base64')}?= <${address}>`
}

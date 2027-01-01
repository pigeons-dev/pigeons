/** Something in a name that a reader would take for an address. The second and third signs look like the first */
const ADDRESS_IN_NAME = /[^\s@\uff20\ufe6b]+[@\uff20\ufe6b][^\s@\uff20\ufe6b]+\.[^\s@\uff20\ufe6b]+/g

/**
 * A From line with a name. The name is somebody's text, so it is written in a way that cannot hold a second
 * address: in quotes, without the characters that end them, or encoded when it has letters outside ASCII.
 *
 * SES sends any name, also one that reads like another person's address, and many mail programs show the name
 * alone. So an address in the name that is not the sender's own is written out as "name at domain".
 */
export function formatSender(name: string | null | undefined, address: string): string {
  const clean = (name ?? '')
    .replace(/[\u0000-\u001f\u007f"\\<>]/g, (c) => (c === '\n' || c === '\r' ? ' ' : ''))
    .replace(ADDRESS_IN_NAME, (token) => (token.toLowerCase() === address.toLowerCase() ? token : token.replace(/[@\uff20\ufe6b]/, ' at ')))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
  if (!clean) return address
  return /^[\x20-\x7e]*$/.test(clean) ? `"${clean}" <${address}>` : `=?UTF-8?B?${Buffer.from(clean).toString('base64')}?= <${address}>`
}

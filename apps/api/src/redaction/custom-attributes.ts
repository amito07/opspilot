import { scrub } from './scrub.js'

export const MAX_CUSTOM_ATTRIBUTES = 20

const NAME = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/

// Attributes that hold credentials, SQL, or the contents of requests, whatever an admin thinks of them. Scrubbing could
// miss a secret in them. Found anywhere in a name, so some harmless names, such as `token.count`, are refused too.
const FORBIDDEN = [
  'authorization', 'cookie', 'password', 'passwd', 'passphrase', 'passcode', 'pwd', 'secret', 'token', 'jwt', 'bearer',
  'credential', 'apikey', 'privatekey', 'signature', 'session', 'sql', 'statement', 'querytext', 'parameter', 'body',
  'header', 'urlfull', 'urlquery',
]

/** Whether an admin may let a service send an attribute with this name. */
export function isAllowedName(name: string): boolean {
  if (!NAME.test(name) || scrub(name) !== name) return false
  const letters = name.toLowerCase().replace(/[._-]/g, '')
  return !FORBIDDEN.some((word) => letters.includes(word))
}

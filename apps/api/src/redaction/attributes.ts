import { isAllowedName } from './custom-attributes.js'
import { scrub } from './scrub.js'
import { replaceIds } from './urls.js'

export type AttributeValue = string | number | boolean

const ALLOWED = [
  'http.request.method',
  'http.response.status_code',
  'http.route',
  'url.path',
  'server.address',
  'server.port',
  'error.type',
  'exception.type',
  'exception.message',
  'db.system.name',
  'db.operation.name',
  'db.client.connection.pool.name',
  'db.client.connection.state',
  'messaging.system',
  'messaging.destination.name',
  'messaging.operation.name',
  'rpc.system',
  'rpc.service',
  'rpc.method',
  'peer.service',
  'service.version',
  'service.instance.id',
  'host.name',
  'k8s.pod.name',
  'k8s.namespace.name',
  'cloud.region',
  'logger.name',
  'thread.name',
  'requestId',
]

// Free text may name source files, but every segment of `url.path` belongs to a URL.
function scrubValue(name: string, value: string): string {
  return name === 'url.path' ? replaceIds(scrub(value)) : scrub(value)
}

// A card number can be sent as a number. JSON has no way to write the numbers that are not finite.
function isHarmless(value: number): boolean {
  return Number.isFinite(value) && scrub(String(value)) === String(value)
}

/**
 * Keeps the listed attributes, with their text scrubbed. Everything else is dropped. `extraNames` are those that an
 * admin has added. They are checked again, because one may have been added before it was forbidden.
 */
export function filterAttributes(
  input: Record<string, unknown>,
  extraNames: readonly string[] = [],
): Record<string, AttributeValue> {
  const kept: Record<string, AttributeValue> = {}
  // Looping over the list, not the input, means that names such as `__proto__` have no effect.
  for (const name of [...ALLOWED, ...extraNames.filter(isAllowedName)]) {
    const value = Object.hasOwn(input, name) ? input[name] : undefined
    if (typeof value === 'string') kept[name] = scrubValue(name, value)
    else if (typeof value === 'boolean' || (typeof value === 'number' && isHarmless(value))) kept[name] = value
  }
  return kept
}

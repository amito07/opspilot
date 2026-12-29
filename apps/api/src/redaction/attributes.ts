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

/** Keeps the listed attributes, with their text scrubbed. Everything else is dropped. */
export function filterAttributes(input: Record<string, unknown>): Record<string, AttributeValue> {
  const kept: Record<string, AttributeValue> = {}
  // Looping over the list, not the input, means that names such as `__proto__` have no effect.
  for (const name of ALLOWED) {
    const value = Object.hasOwn(input, name) ? input[name] : undefined
    if (typeof value === 'string') kept[name] = scrubValue(name, value)
    else if (typeof value === 'number' || typeof value === 'boolean') kept[name] = value
  }
  return kept
}

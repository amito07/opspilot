import { scrub } from './scrub.js'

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

/** Keeps the listed attributes, with their text scrubbed. Everything else is dropped. */
export function filterAttributes(input: Record<string, unknown>): Record<string, AttributeValue> {
  const kept: Record<string, AttributeValue> = {}
  // Looping over the list, not the input, means that names such as `__proto__` have no effect.
  for (const name of ALLOWED) {
    const value = Object.hasOwn(input, name) ? input[name] : undefined
    if (typeof value === 'string') kept[name] = scrub(value)
    else if (typeof value === 'number' || typeof value === 'boolean') kept[name] = value
  }
  return kept
}

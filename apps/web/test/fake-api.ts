import { vi } from 'vitest'
import type { Me } from '@/lib/types'

export interface Call {
  method: string
  path: string
  body: unknown
  headers: Headers
}

export type Handler = (call: Call) => Response | Promise<Response>

export const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
  Response.json(body, { status, headers })
export const empty = () => new Response(null, { status: 204 })
export const refuse = (status: number, code: string, message = 'Refused', field?: string, headers?: Record<string, string>) =>
  json({ error: { code, message, details: field && { field } } }, status, headers)
export const broken = () => Promise.reject(new TypeError('Failed to fetch'))

export const ACME = { id: '01900000-0000-7000-8000-00000000000a', name: 'Acme', role: 'admin' } as const
export const GLOBEX = { id: '01900000-0000-7000-8000-00000000000b', name: 'Globex', role: 'viewer' } as const

export function me(role: 'viewer' | 'engineer' | 'admin' = 'admin', changes: Partial<Me> = {}): Me {
  const organization = { ...ACME, role }
  return {
    user: { id: '01900000-0000-7000-8000-000000000001', email: 'ada@example.com', name: 'Ada' },
    activeOrganization: organization,
    organizations: [organization, GLOBEX],
    ...changes,
  }
}

/**
 * Answers the requests of the page. The routes are written as `GET /v1/services`, without the query, and can be
 * replaced during a test. Any other request fails the test, because it gets an answer that no page expects.
 */
export function fakeApi(routes: Record<string, Handler>) {
  const calls: Call[] = []
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET'
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const call = { method, path, body, headers: new Headers(init.headers) }
    calls.push(call)
    const handler = routes[`${method} ${path.split('?')[0]}`]
    // Later, as in a browser.
    await Promise.resolve()
    return handler ? handler(call) : refuse(500, `unexpected ${method} ${path}`)
  })
  return {
    routes,
    calls,
    sent: (method: string, path: string) => calls.filter((call) => call.method === method && call.path.split('?')[0] === path),
  }
}

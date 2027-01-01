import { useCallback, useState } from 'react'
import useSWR from 'swr'
import useSWRInfinite from 'swr/infinite'

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** A request that did not succeed, also when no answer came at all. */
export class ApiFailure extends Error {
  /** 0 without an answer. */
  readonly status: number
  readonly code: string
  /** The field that the API refused. */
  readonly field: string | null
  /** In seconds. */
  readonly retryAfter: number | null
  /** Whether the request may have changed something all the same. */
  readonly mayBeSaved: boolean

  constructor(
    method: Method,
    status: number,
    code: string,
    {
      message = '',
      field = null,
      retryAfter = null,
      isRepeatable = method === 'GET',
    }: { message?: string; field?: string | null; retryAfter?: number | null; isRepeatable?: boolean } = {},
  ) {
    super(message)
    this.status = status
    this.code = code
    this.field = field
    this.retryAfter = retryAfter
    this.mayBeSaved = !isRepeatable && (code === 'no_answer' || code === 'api_unreachable')
  }
}

/** Fires the code of each refusal that says something about the session itself. */
export const sessionRefusals = new EventTarget()
const SESSION_CODES = ['not_signed_in', 'no_active_organization', 'organization_changed', 'forbidden']

// Nothing is lost or doubled if these are sent again.
const REPEATABLE = ['auth/login', 'auth/logout']

let shownOrganization: string | null = null

/** Names the organization that is on the screen. The API refuses requests for it once another one is active. */
export function showOrganization(id: string | null): void {
  shownOrganization = id
}

/**
 * Sends a request to the API. `path` comes after `/v1/`, and its variable parts must be encoded. With an
 * `idempotencyKey`, sending it again does nothing twice.
 */
export async function request<T = void>(
  method: Method,
  path: string,
  body?: unknown,
  { idempotencyKey }: { idempotencyKey?: string } = {},
): Promise<T> {
  const isRepeatable = method === 'GET' || idempotencyKey !== undefined || REPEATABLE.includes(path)
  const headers = new Headers()
  if (shownOrganization) headers.set('X-Organization-Id', shownOrganization)
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  if (idempotencyKey !== undefined) headers.set('Idempotency-Key', idempotencyKey)
  let response: Response
  let text: string
  try {
    response = await fetch(`/v1/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    text = await response.text()
  } catch {
    throw new ApiFailure(method, 0, 'no_answer', { isRepeatable })
  }
  const answer = text === '' ? undefined : parse(text)
  if (response.ok && answer !== null) return answer as T
  if (response.ok) throw new ApiFailure(method, response.status, 'no_answer', { isRepeatable })

  const { error } = (answer ?? {}) as { error?: { code?: string; message?: string; details?: { field?: string } } }
  const code = error?.code ?? 'unknown'
  if (SESSION_CODES.includes(code)) sessionRefusals.dispatchEvent(new Event(code))
  throw new ApiFailure(method, response.status, code, {
    isRepeatable,
    message: error?.message,
    // The database finds a taken name, so the API does not say which field that is.
    field: error?.details?.field ?? (code === 'name_taken' ? 'name' : null),
    retryAfter: Number(response.headers.get('Retry-After')) || null,
  })
}

/** Null for what is no JSON, such as the error page of something between here and the API. */
function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Loads something and keeps it up to date. Without a path, it loads nothing. */
export function useApi<T>(path: string | null) {
  return useSWR<T, ApiFailure>(path, (key: string) => request<T>('GET', key), { shouldRetryOnError: false })
}

const POLL_MS = 2000

/**
 * Loads something again every two seconds until it is over, but not in a hidden tab. `isOver` must stay the same
 * function, because each new one starts the two seconds again.
 */
export function usePolling<T>(
  path: string | null,
  isOver: (data: T) => boolean,
  load: (path: string) => Promise<T> = (key) => request<T>('GET', key),
) {
  const pause = useCallback((latest?: T) => (latest !== undefined && isOver(latest) ? 0 : POLL_MS), [isOver])
  // SWR looks at the interval again only when it gets another one, so it must learn that something goes on again.
  const [isResting, setResting] = useState(false)
  const { data, error, mutate } = useSWR<T, ApiFailure>(path, load, {
    refreshInterval: isResting ? 0 : pause,
    dedupingInterval: POLL_MS / 2,
    focusThrottleInterval: POLL_MS / 2,
    // After a failure, SWR rests until a retry succeeds.
    onErrorRetry: (failure, _key, _config, revalidate, { retryCount }) => {
      const mayPass = failure.status === 0 || failure.status >= 500
      if (mayPass) setTimeout(() => void revalidate({ retryCount }), POLL_MS)
    },
  })
  const isNowOver = data !== undefined && isOver(data)
  if (isNowOver !== isResting) setResting(isNowOver)
  return { data, failure: error, reload: async () => void (await mutate()) }
}

const always = () => true

/** Loads something that does not change by itself, and tries again until it is there. */
export function useOnce<T>(path: string | null) {
  return usePolling<T>(path, always)
}

/** Loads a list part by part. `path` may have a query. */
export function useApiPages<T extends { nextCursor: string | null }>(path: string | null) {
  const { data, error, size, setSize, mutate } = useSWRInfinite<T, ApiFailure>(
    (index: number, before: T | null) => {
      if (path === null || index === 0) return path
      if (!before?.nextCursor) return null
      return `${path}${path.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(before.nextCursor)}`
    },
    (key: string) => request<T>('GET', key),
    { shouldRetryOnError: false },
  )
  return {
    pages: data,
    failure: error,
    isLoadingMore: !error && data !== undefined && data.length < size,
    /** Undefined when everything is there. */
    loadMore: data?.at(-1)?.nextCursor ? () => void setSize(size + (error ? 0 : 1)) : undefined,
    reload: () => void mutate(),
  }
}

const EXPLANATIONS: Record<string, string> = {
  busy: 'OpsPilot is busy. Try again in a few seconds.',
  forbidden: 'Your role does not allow this.',
  organization_changed: 'Another organization is active now, so nothing was sent. Reload the page to go on.',
  not_found: 'This does not exist, or not in this organization.',
  origin_not_allowed:
    'Open OpsPilot at its configured address. On your own computer, that is usually http://localhost:3000, not 127.0.0.1.',
}

/** What to tell the person. */
export function explain({ code, message, field, retryAfter, mayBeSaved }: ApiFailure): string {
  if (mayBeSaved) return 'OpsPilot did not answer. This may have been saved. Check before you send it again.'
  if (code === 'no_answer' || code === 'api_unreachable') return 'OpsPilot does not answer. Try again in a moment.'
  if (code === 'too_many_attempts') {
    const minutes = Math.ceil((retryAfter ?? 60) / 60)
    return `Too many attempts. Try again in ${minutes === 1 ? '1 minute' : `${minutes} minutes`}.`
  }
  const known = EXPLANATIONS[code]
  if (known) return known
  if (message === '' || code === 'unknown' || code === 'internal_error') return 'Something went wrong. Try again in a moment.'
  // Next to its label, a message need not name the field again.
  const text = field && message.startsWith(`${field} `) ? message.slice(field.length + 1) : message
  return text.charAt(0).toUpperCase() + text.slice(1)
}

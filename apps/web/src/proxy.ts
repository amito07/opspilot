import { type NextRequest, NextResponse } from 'next/server'

const IS_DEVELOPMENT = process.env.NODE_ENV === 'development'

/** Gives every page its security headers. Next.js reads the nonce from the policy and puts it on its scripts. */
export function proxy(request: NextRequest): NextResponse {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64')
  const policy = [
    `default-src 'self'`,
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${IS_DEVELOPMENT ? ` 'unsafe-eval'` : ''}`,
    `style-src 'self'${IS_DEVELOPMENT ? ` 'unsafe-inline'` : ''}`,
    `object-src 'none'`,
    `base-uri 'none'`,
    `form-action 'self'`,
    `frame-ancestors 'none'`,
  ].join('; ')
  const headers = new Headers(request.headers)
  headers.set('Content-Security-Policy', policy)
  const response = NextResponse.next({ request: { headers } })
  response.headers.set('Content-Security-Policy', policy)
  response.headers.set('X-Content-Type-Options', 'nosniff')
  response.headers.set('Referrer-Policy', 'no-referrer')
  return response
}

// Not for what the API answers, nor for the files that the pages load.
export const config = { matcher: ['/((?!v1/|_next/static/).*)'] }

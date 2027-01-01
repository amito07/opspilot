// The browser knows only the address of the web app. This passes its requests on to the API, which decides everything.
const MAX_BODY_BYTES = 1_048_576 // as in the API
const TIME_LIMIT_MS = 30_000
const REQUEST_HEADERS = ['accept', 'content-type', 'cookie', 'idempotency-key', 'origin', 'x-organization-id']
const ANSWER_HEADERS = ['cache-control', 'content-type', 'retry-after']
// For senders, which use the API itself.
const NOT_FOR_BROWSERS = /^\/v1\/(ingestion|integrations)(\/|$)/i

async function forward(request: Request): Promise<Response> {
  const { pathname, search } = new URL(request.url)
  if (!isForBrowsers(pathname)) return refusal(404, 'not_found', 'Not found')
  let body: Uint8Array<ArrayBuffer> | null | undefined
  try {
    body = request.body ? await readBody(request.body) : undefined
  } catch {
    return refusal(400, 'invalid_request', 'The body could not be read')
  }
  if (body === null) return refusal(413, 'body_too_large', 'The request is too large')

  let answer: Response
  try {
    answer = await fetch((process.env.API_URL ?? 'http://127.0.0.1:3001') + pathname + search, {
      method: request.method,
      headers: pick(request.headers, REQUEST_HEADERS),
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIME_LIMIT_MS),
    })
  } catch {
    // Without the reason, which would name the inner address.
    return refusal(502, 'api_unreachable', 'The API cannot be reached')
  }
  const headers = pick(answer.headers, ANSWER_HEADERS)
  for (const cookie of answer.headers.getSetCookie()) headers.append('set-cookie', cookie)
  return new Response(answer.body, { status: answer.status, headers })
}

export { forward as DELETE, forward as GET, forward as PATCH, forward as POST, forward as PUT }

function isForBrowsers(pathname: string): boolean {
  try {
    return !NOT_FOR_BROWSERS.test(decodeURIComponent(pathname))
  } catch {
    return false
  }
}

function pick(headers: Headers, names: string[]): Headers {
  const picked = new Headers()
  for (const name of names) {
    const value = headers.get(name)
    if (value !== null) picked.set(name, value)
  }
  return picked
}

/** Returns null as soon as it gets too long. */
async function readBody(stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer> | null> {
  const chunks: Uint8Array[] = []
  let length = 0
  for await (const chunk of stream) {
    length += chunk.length
    if (length > MAX_BODY_BYTES) return null
    chunks.push(chunk)
  }
  return new Uint8Array(Buffer.concat(chunks))
}

function refusal(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status, headers: { 'Cache-Control': 'no-store' } })
}

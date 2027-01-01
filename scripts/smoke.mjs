// Checks that the running stack answers. Start it first with `pnpm stack:up`.
const apps = { api: 'http://127.0.0.1:3001', 'ai-engine': 'http://127.0.0.1:8000' }
const paths = ['/health', '/ready']

async function check(name, url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
    return { name, ok: response.status === 200, detail: `HTTP ${response.status}` }
  } catch (error) {
    return { name, ok: false, detail: error.cause?.code ?? error.name }
  }
}

const WEB = 'http://127.0.0.1:3000'
const POLICY = [
  /default-src 'self';/,
  /script-src 'self' 'nonce-[\w+/=]{20,}' 'strict-dynamic';/,
  /style-src 'self';/,
  /object-src 'none';/,
  /base-uri 'none';/,
  /form-action 'self';/,
  /frame-ancestors 'none'$/,
]

/** The pages have their security headers, and reach the API. */
async function checkWeb() {
  try {
    const options = () => ({ signal: AbortSignal.timeout(5000) })
    const [page, again, me] = await Promise.all([
      fetch(`${WEB}/login`, options()),
      fetch(`${WEB}/login`, options()),
      fetch(`${WEB}/v1/auth/me`, options()),
    ])
    const policies = [page, again].map(({ headers }) => headers.get('content-security-policy') ?? '')
    const nonce = /'nonce-([^']+)'/.exec(policies[0])?.[1]
    const html = await page.text()
    return [
      { name: 'web /login', ok: page.status === 200, detail: `HTTP ${page.status}` },
      { name: 'web has the security policy', ok: POLICY.every((rule) => rule.test(policies[0])) },
      { name: 'web has a new nonce for each page', ok: policies[0] !== policies[1] },
      { name: 'web puts the nonce on its scripts', ok: nonce !== undefined && html.includes(`nonce="${nonce}"`) },
      { name: 'web reaches the API', ok: me.status === 401, detail: `HTTP ${me.status}` },
    ]
  } catch (error) {
    return [{ name: 'web', ok: false, detail: error.cause?.code ?? error.name }]
  }
}

const results = (
  await Promise.all([
    ...Object.entries(apps).flatMap(([app, base]) => paths.map((path) => check(`${app} ${path}`, base + path))),
    checkWeb(),
  ])
).flat()
for (const { name, ok, detail } of results) console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`)
process.exitCode = results.every(({ ok }) => ok) ? 0 : 1

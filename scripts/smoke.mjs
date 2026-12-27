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

const results = await Promise.all(
  Object.entries(apps).flatMap(([app, base]) => paths.map((path) => check(`${app} ${path}`, base + path))),
)
for (const { name, ok, detail } of results) console.log(`${ok ? 'PASS' : 'FAIL'} ${name} (${detail})`)
process.exitCode = results.every(({ ok }) => ok) ? 0 : 1

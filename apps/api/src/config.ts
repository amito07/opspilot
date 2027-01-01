export interface AppConfig {
  port: number
  databaseUrl: string
  /** Where the web app runs, exactly as browsers send it in `Origin`. */
  webOrigin: string
  /** How many telemetry records one credential may send in a minute. */
  recordsPerMinute: number
}

const DEFAULT_PORT = '3001'
const DEFAULT_RECORDS_PER_MINUTE = '6000'
const DEFAULT_WEB_ORIGIN = 'http://localhost:3000'

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const databaseUrl = env.DATABASE_URL?.trim()
  if (!databaseUrl) throw new Error('DATABASE_URL is required')

  const port = Number(env.API_PORT?.trim() || DEFAULT_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('API_PORT must be 1-65535')

  const webOrigin = env.WEB_ORIGIN?.trim() || DEFAULT_WEB_ORIGIN
  // Any other spelling would never equal the header, so every change would be refused.
  if (!/^https?:/.test(webOrigin) || URL.parse(webOrigin)?.origin !== webOrigin) {
    throw new Error('WEB_ORIGIN must be an origin, such as https://app.example.com')
  }

  const recordsPerMinute = Number(env.INGESTION_RECORDS_PER_MINUTE?.trim() || DEFAULT_RECORDS_PER_MINUTE)
  // One request can hold 500 records. A lower limit would refuse it forever.
  if (!Number.isInteger(recordsPerMinute) || recordsPerMinute < 500 || recordsPerMinute > 1_000_000) {
    throw new Error('INGESTION_RECORDS_PER_MINUTE must be 500-1000000')
  }

  return { port, databaseUrl, webOrigin, recordsPerMinute }
}

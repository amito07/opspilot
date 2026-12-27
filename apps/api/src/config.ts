export interface AppConfig {
  port: number
  databaseUrl: string
}

const DEFAULT_PORT = '3001'

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const databaseUrl = env.DATABASE_URL?.trim()
  if (!databaseUrl) throw new Error('DATABASE_URL is required')

  const port = Number(env.API_PORT?.trim() || DEFAULT_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('API_PORT must be 1-65535')

  return { port, databaseUrl }
}

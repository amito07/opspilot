// Recreates the test database on the `postgres-test` server. Run it with `pnpm db:test`.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const setup = join(import.meta.dirname, '../apps/api/dist/database/setup.js')
const { status } = spawnSync(process.execPath, [setup, '--recreate'], {
  stdio: 'inherit',
  // Set here rather than inherited, so these can never point at the development database.
  env: {
    ...process.env,
    ADMIN_DATABASE_URL: 'postgresql://opspilot:opspilot_dev@127.0.0.1:5435/opspilot',
    DATABASE_NAME: 'opspilot_test',
    MIGRATOR_DB_PASSWORD: 'migrator_dev',
    API_DB_PASSWORD: 'api_dev',
    WORKER_DB_PASSWORD: 'worker_dev',
  },
})
process.exitCode = status ?? 1

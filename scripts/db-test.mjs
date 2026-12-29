// Recreates the test databases on the `postgres-test` server. Run it with `pnpm db:test`.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const setup = join(import.meta.dirname, '../apps/api/dist/database/setup.js')

// The API and Python tests run at the same time, and claiming a job looks across organizations, so
// each has its own database. Setup holds a server-wide lock, so running both at once would not be faster.
for (const database of ['opspilot_test', 'opspilot_worker_test']) {
  const { status } = spawnSync(process.execPath, [setup, '--recreate'], {
    stdio: 'inherit',
    // Set here rather than inherited, so these can never point at the development database.
    env: {
      ...process.env,
      ADMIN_DATABASE_URL: 'postgresql://opspilot:opspilot_dev@127.0.0.1:5435/opspilot',
      DATABASE_NAME: database,
      MIGRATOR_DB_PASSWORD: 'migrator_dev',
      API_DB_PASSWORD: 'api_dev',
      WORKER_DB_PASSWORD: 'worker_dev',
    },
  })
  if (status !== 0) process.exit(status ?? 1)
}

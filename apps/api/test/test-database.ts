import { roleUrl } from '../src/database/setup.js'

const database = 'opspilot_test'
/** Bypasses row-level security. */
const admin = `postgresql://opspilot:opspilot_dev@127.0.0.1:5435/${database}`

/** Connection URLs for the database that `pnpm db:test` recreates. */
export const testUrls = {
  admin,
  api: roleUrl(admin, database, 'opspilot_api', 'api_dev'),
  worker: roleUrl(admin, database, 'opspilot_worker', 'worker_dev'),
}

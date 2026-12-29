import { roleUrl } from '../src/database/setup.js'

/** Connection URLs for one database on the test server. */
export function urlsFor(database: string) {
  /** Bypasses row-level security. */
  const admin = `postgresql://opspilot:opspilot_dev@127.0.0.1:5435/${database}`
  return {
    admin,
    migrator: roleUrl(admin, database, 'opspilot_migrator', 'migrator_dev'),
    api: roleUrl(admin, database, 'opspilot_api', 'api_dev'),
    worker: roleUrl(admin, database, 'opspilot_worker', 'worker_dev'),
  }
}

/** For the database that `pnpm db:test` recreates. */
export const testUrls = urlsFor('opspilot_test')

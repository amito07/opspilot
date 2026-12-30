import { sql, type Transaction } from 'kysely'
import type { Database } from '../database/schema.js'

/**
 * The names and emails of these users, also of those who have left. Somebody without an entry in the audit log of
 * the current organization is missing, and so is a deleted account.
 */
export async function findActors(
  trx: Transaction<Database>,
  ids: string[],
): Promise<Map<string, { name: string; email: string }>> {
  if (ids.length === 0) return new Map()
  const { rows } = await sql<{ id: string; name: string; email: string }>`
    select id, name, email from app.find_actors(${ids}::uuid[])`.execute(trx)
  return new Map(rows.map(({ id, name, email }) => [id, { name, email }]))
}

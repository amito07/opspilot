import { UUID } from '../database/tenant-database.js'
import { invalidField } from './input.js'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100

/** Which part of a list to return. The cursor is the ID of the last item that the client already has. */
export interface Page {
  limit: number
  cursor: string | null
}

/** Reads `?limit=` and `?cursor=`. A parameter that is sent twice arrives as a list, and is refused. */
export function readPage(query: Record<string, unknown>): Page {
  const { limit, cursor } = query
  if (limit !== undefined && !(typeof limit === 'string' && /^[1-9][0-9]{0,2}$/.test(limit) && Number(limit) <= MAX_LIMIT)) {
    throw invalidField('limit', `must be a whole number from 1 to ${MAX_LIMIT}`)
  }
  if (cursor !== undefined && !(typeof cursor === 'string' && UUID.test(cursor))) {
    throw invalidField('cursor', 'must be the nextCursor of an earlier page')
  }
  return { limit: limit === undefined ? DEFAULT_LIMIT : Number(limit), cursor: cursor ?? null }
}

/**
 * Fetch `limit + 1` rows with `id < cursor`, ordered by `id` descending, and pass them here. IDs are UUIDv7, so that
 * is newest first. The extra row only shows that there is more.
 */
export function toPage<T extends { id: string }>(rows: T[], limit: number): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit)
  return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null }
}

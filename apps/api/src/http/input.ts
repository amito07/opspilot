import { NotFoundException } from '@nestjs/common'
import { UUID } from '../database/tenant-database.js'
import { ApiError } from './api-error.js'

const MAX_EMAIL_LENGTH = 254
// The same rule as in 0002_services.sql.
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/
// \p{C} and \p{DI} are the characters that are not drawn, and U+2800 is drawn as a blank. With one of them, two
// different emails would look the same.
const EMAIL = /^[^@\s\p{C}\p{DI}\u2800]+@[^@\s\p{C}\p{DI}\u2800]+$/u

/** Matches a text that has at least one character to see. */
export const VISIBLE = /[^\s\p{C}\p{DI}\u2800]/u
// Control characters, line breaks, half of a pair, and the characters that change the text direction, which could
// make a name look like another. Other undrawn characters stay, because some languages and emoji need them.
const NOT_IN_A_NAME = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u

// The same, but for a tab or a line break.
const NOT_IN_A_TEXT = new RegExp(`(?![\\t\\n])${NOT_IN_A_NAME.source}`, 'u')

/** The error for one field. `rule` completes the sentence, and must not contain input. */
export function invalidField(field: string, rule: string): ApiError {
  return new ApiError(400, 'invalid_request', `${field} ${rule}`, { field })
}

/** The fields of a JSON object. Each still needs its own check. */
export function readBody<Name extends string>(body: unknown, names: Name[]): Partial<Record<Name, unknown>> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ApiError(400, 'invalid_request', 'The body must be an object, sent as application/json')
  }
  // The name of an unknown field is input, so the message lists the known ones instead.
  if (!Object.keys(body).every((name) => (names as string[]).includes(name))) {
    const rule = names.length === 0 ? 'must have no fields' : `can have only these fields: ${names.join(', ')}`
    throw new ApiError(400, 'invalid_request', `The body ${rule}`)
  }
  return Object.assign(Object.create(null) as object, body)
}

/** An email without the spaces around it. The database ignores capitals when it compares emails. */
export function readEmail(value: unknown): string {
  // The length comes first, so that the other steps only handle small input.
  if (typeof value === 'string' && value.length <= MAX_EMAIL_LENGTH) {
    // Only the spaces that the database also removes. NFC, because one letter can be written in two ways.
    const email = value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').normalize('NFC')
    if (email.length <= MAX_EMAIL_LENGTH && EMAIL.test(email)) return email
  }
  throw invalidField('email', 'must be an email address')
}

/** A name of 1 to `maxLength` characters, without the spaces around it. */
export function readName(value: unknown, field: string, maxLength: number): string {
  // The length comes first, so that the other steps only handle small input. A character takes at most four units.
  if (typeof value === 'string' && value.length <= maxLength * 4) {
    const name = value.trim().normalize('NFC')
    if (Array.from(name).length <= maxLength && VISIBLE.test(name) && !NOT_IN_A_NAME.test(name)) return name
  }
  throw invalidField(field, `must have 1 to ${maxLength} characters, all on one line`)
}

/** A text of 1 to `maxLength` characters, without the spaces around it. It may have tabs and line breaks. */
export function readText(value: unknown, field: string, maxLength: number): string {
  // The length comes first, as in `readName`.
  if (typeof value === 'string' && value.length <= maxLength * 4) {
    const text = value.replaceAll('\r\n', '\n').trim().normalize('NFC')
    if (Array.from(text).length <= maxLength && VISIBLE.test(text) && !NOT_IN_A_TEXT.test(text)) return text
  }
  throw invalidField(field, `must have 1 to ${maxLength} characters, and no control characters`)
}

/** One of a few known values. */
export function readChoice<Choice extends string>(value: unknown, field: string, choices: readonly Choice[]): Choice {
  const choice = choices.find((known) => known === value)
  if (choice === undefined) throw invalidField(field, `must be one of ${choices.join(', ')}`)
  return choice
}

/** The name of a service or environment, which senders write in their requests. */
export function readSlug(value: unknown, field: string): string {
  if (typeof value === 'string' && SLUG.test(value)) return value
  throw invalidField(field, 'must be 1 to 63 lowercase letters, digits and dashes, starting with a letter or digit')
}

/** An ID to look up. A malformed one cannot exist, so it gets the same answer as an unknown one. */
export function readId(value: unknown, field: string): string {
  if (typeof value !== 'string') throw invalidField(field, 'must be an ID')
  if (!UUID.test(value)) throw new NotFoundException()
  return value
}

import { NotFoundException } from '@nestjs/common'
import { UUID } from '../database/tenant-database.js'
import { ApiError } from './api-error.js'

const MAX_EMAIL_LENGTH = 254
// \p{C} and \p{DI} are the characters that are not drawn, and U+2800 is drawn as a blank. With one of them, two
// different emails would look the same.
const EMAIL = /^[^@\s\p{C}\p{DI}\u2800]+@[^@\s\p{C}\p{DI}\u2800]+$/u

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
    throw new ApiError(400, 'invalid_request', `The body can have only these fields: ${names.join(', ')}`)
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

/** An ID to look up. A malformed one cannot exist, so it gets the same answer as an unknown one. */
export function readId(value: unknown, field: string): string {
  if (typeof value !== 'string') throw invalidField(field, 'must be an ID')
  if (!UUID.test(value)) throw new NotFoundException()
  return value
}

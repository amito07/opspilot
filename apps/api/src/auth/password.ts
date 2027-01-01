import { argon2, type Argon2Parameters, randomBytes, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { invalidField } from '../http/input.js'
import { runHash, withHashingPlace } from './hashing-limit.js'

const MIN_LENGTH = 12
const MAX_LENGTH = 128

// Memory is in KiB. A stored hash names its own cost, so raising this keeps the existing ones valid. But then also
// hash the password again at login: an older account would take a different time to check than an unknown email,
// which tells the two apart.
const COST = { memory: 19_456, passes: 2, parallelism: 1 }
const SALT_BYTES = 16
const HASH_BYTES = 32
// The standard text form, with base64 that has no padding.
const STORED = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/

type Cost = Pick<Argon2Parameters, 'memory' | 'passes' | 'parallelism'>

// The asynchronous form, so that hashing does not hold up other requests.
const deriveKey = promisify(argon2)

/** Checked when there is no account, so that this takes as long as for a real one. No password matches it. */
export const UNKNOWN_PASSWORD_HASH = format(COST, randomBytes(SALT_BYTES), randomBytes(HASH_BYTES))

/** Refuses with 503 when too many passwords are being hashed. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES)
  return format(COST, salt, await withHashingPlace(() => derive(password, salt, COST, HASH_BYTES)))
}

/** Call it within `withHashingPlace`, which limits how many wait. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [, memory, passes, parallelism, salt, hash] = STORED.exec(stored) ?? []
  if (!salt || !hash) throw new Error('The stored password hash is not valid')
  const expected = Buffer.from(hash, 'base64')
  const cost = { memory: Number(memory), passes: Number(passes), parallelism: Number(parallelism) }
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'base64'), cost, expected.length), expected)
}

/** Whether a password could have been chosen here. Also keeps very long input away from the hashing. */
export function isPassword(value: unknown): value is string {
  // A character takes at most four units, also when it is decomposed. Half of a pair is refused, because all of
  // them hash the same.
  if (typeof value !== 'string' || value.length > MAX_LENGTH * 4 || !value.isWellFormed()) return false
  const { length } = Array.from(normalForm(value))
  return length >= MIN_LENGTH && length <= MAX_LENGTH
}

/** The rule for a new password. A login uses `isPassword`, because there it is just a wrong password. */
export function readPassword(value: unknown, field = 'password'): string {
  if (!isPassword(value)) throw invalidField(field, `must have ${MIN_LENGTH} to ${MAX_LENGTH} characters`)
  return value
}

/** One letter can be written in two ways, and which one is sent depends on the device. */
function normalForm(password: string): string {
  return password.normalize('NFC')
}

function derive(password: string, salt: Buffer, cost: Cost, tagLength: number): Promise<Buffer> {
  return runHash(() => deriveKey('argon2id', { message: normalForm(password), nonce: salt, tagLength, ...cost }))
}

function format({ memory, passes, parallelism }: Cost, salt: Buffer, hash: Buffer): string {
  return `$argon2id$v=19$m=${memory},t=${passes},p=${parallelism}$${encode(salt)}$${encode(hash)}`
}

function encode(bytes: Buffer): string {
  return bytes.toString('base64').replaceAll('=', '')
}

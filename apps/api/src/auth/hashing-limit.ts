import { ApiError } from '../http/api-error.js'

// Hashing takes threads that unpacking gzip and new database connections need too. Node has 4 of them.
const MAX_RUNNING = 2
// One hash takes about 25 ms, so the last in the queue waits a quarter of a second. On a server that is four times
// slower, that is one second, and then it is better to try again than to wait.
const MAX_WAITING = 20
const RETRY_AFTER_SECONDS = 1

let places = 0
let running = 0
const waiting: (() => void)[] = []

/**
 * Runs `work`, which hashes at most once at a time, or refuses it at once with 503 when too many others are at it.
 * Take the place before anything that a refusal must not use up, such as a login attempt.
 */
export async function withHashingPlace<T>(work: () => Promise<T>): Promise<T> {
  if (places >= MAX_RUNNING + MAX_WAITING) {
    throw new ApiError(503, 'busy', 'Too many requests at once. Try again shortly', undefined, RETRY_AFTER_SECONDS)
  }
  places++
  try {
    return await work()
  } finally {
    places--
  }
}

/** Waits until fewer than `MAX_RUNNING` hashes are running. The places above are what limits the queue. */
export async function runHash<T>(hash: () => Promise<T>): Promise<T> {
  if (running < MAX_RUNNING) running++
  else await new Promise<void>((resolve) => waiting.push(resolve))
  try {
    return await hash()
  } finally {
    // The next one takes over this turn, so the count stays the same.
    const next = waiting.shift()
    if (next) next()
    else running--
  }
}

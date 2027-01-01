const MINUTE_MS = 60_000
/** How long the quiet period before an incident lasts, and the incident itself. */
export const PERIOD_MINUTES = 30

/**
 * Builds what one service sent, from the start of the quiet period to the end of the incident. Calls `write` for each
 * minute, which is negative before the incident. `start` is the start of the incident in milliseconds.
 */
export function tellByMinute(start, write) {
  const told = { logs: [], metrics: [], deployments: [] }
  for (let minute = -PERIOD_MINUTES; minute < PERIOD_MINUTES; minute++) {
    const at = (second) => new Date(start + minute * MINUTE_MS + second * 1000).toISOString()
    const measure = (type) => (name, unit, value, attributes) =>
      told.metrics.push({ timestamp: at(0), name, type, unit, value: Number(value.toFixed(3)), ...(attributes && { attributes }) })
    write(minute, {
      log: (second, severity, message, attributes) =>
        told.logs.push({ timestamp: at(second), severity, message, ...(attributes && { attributes }) }),
      gauge: measure('gauge'),
      delta: measure('delta'),
      deployment: (second, version, description, status = 'succeeded') =>
        told.deployments.push({ timestamp: at(second), version, status, description }),
    })
  }
  return told
}

/** From -size to size, and 0 on average over 5 minutes, so that a quiet metric is not perfectly flat. */
export function wave(minute, size) {
  return (((((minute * 2) % 5) + 5) % 5) - 2) * (size / 2)
}

/** 0 until the minute `from`, then rising evenly to 1 in the minute `to`. */
export function rise(minute, from, to) {
  return Math.min(Math.max((minute - from) / (to - from), 0), 1)
}

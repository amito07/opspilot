/**
 * The milliseconds that the fastest of several runs takes. A slow pattern slows every run, but a busy computer only
 * some of them, so this notices the first and not the second.
 */
export function fastestRun(work: () => unknown, runs = 64): number {
  const times = Array.from({ length: runs }, () => {
    const started = performance.now()
    work()
    return performance.now() - started
  })
  return Math.min(...times)
}

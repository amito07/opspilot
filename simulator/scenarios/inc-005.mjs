import { rise, tellByMinute, wave } from '../timeline.mjs'

const SERVICE = 'receipt-service'
const FULL_FROM = 15
const DEPLOYED_IN = 12

/** A disk runs full shortly after a new version was deployed that has nothing to do with it. */
export default {
  id: 'INC-005',
  title: 'Receipts cannot be created',
  severity: 'sev2',
  service: SERVICE,
  tell: (start) => ({
    [SERVICE]: tellByMinute(start, (minute, { log, gauge, delta, deployment }) => {
      if (minute === DEPLOYED_IN) deployment(30, 'v5.3.1', 'Update the French translations')
      const used = Number((0.52 + 0.48 * rise(minute, -20, FULL_FROM)).toFixed(3))
      const isFull = minute >= FULL_FROM
      gauge('system.filesystem.utilization', '1', used)
      gauge('system.cpu.utilization', '1', 0.25 + wave(minute, 0.02))
      gauge('http.server.request.duration.p95', 'ms', 90 + wave(minute, 8))
      delta('receipts.created', '{receipt}', isFull ? 0 : 5)

      const where = { 'http.route': '/receipts', 'service.version': minute > DEPLOYED_IN ? 'v5.3.1' : 'v5.3.0' }
      for (const second of [5, 16, 27, 38, 49]) {
        if (isFull) {
          log(second, 'error', 'Cannot write receipt: no space left on device', { ...where, 'http.response.status_code': 500 })
        } else {
          log(second, 'info', 'Receipt created', { ...where, 'http.response.status_code': 201 })
        }
      }
      if (minute >= 5 && !isFull && minute % 3 === 2) {
        log(10, 'warn', `Disk /var/receipts is ${Math.floor(used * 100)} % used`, { 'service.version': where['service.version'] })
      }
      if (minute % 10 === 0) log(20, 'warn', 'Logo is larger than 200 KB, creating receipts takes longer', where)
    }),
  }),
}

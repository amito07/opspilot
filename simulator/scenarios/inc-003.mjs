import { rise, tellByMinute, wave } from '../timeline.mjs'

const SERVICE = 'order-service'
const INVENTORY = 'inventory-service'
const QUIET_MS = 80
const SLOW_MS = 2400

/** The time of the inventory service's answers, which both services measure. */
const answerTime = (minute) => Math.round(QUIET_MS + (SLOW_MS - QUIET_MS) * rise(minute, 4, 8) + wave(minute, 4))

/** Order pages wait for the inventory service, whose processor is busy. */
export default {
  id: 'INC-003',
  title: 'Order pages load slowly',
  severity: 'sev3',
  service: SERVICE,
  tell: (start) => ({
    [SERVICE]: tellByMinute(start, (minute, { log, gauge }) => {
      gauge('http.server.request.duration.p95', 'ms', 120 + answerTime(minute))
      gauge('inventory.client.duration.p95', 'ms', answerTime(minute), { 'server.address': INVENTORY })
      gauge('customer.client.duration.p95', 'ms', 40 + wave(minute, 4), { 'server.address': 'customer-service' })
      gauge('db.client.connection.used', '{connection}', 20 + wave(minute, 2))
      gauge('system.cpu.utilization', '1', 0.35 + wave(minute, 0.02))

      const page = { 'http.route': '/orders/{id}' }
      for (const second of [4, 24, 44]) log(second, 'info', 'Order page shown', { ...page, 'http.response.status_code': 200 })
      for (const second of minute >= 6 ? [12, 32, 52] : []) {
        const took = answerTime(minute) - second
        log(second, 'warn', `Call to ${INVENTORY} took ${took} ms`, { ...page, 'peer.service': INVENTORY })
      }
      if (minute % 10 === 0) log(15, 'warn', 'Customer photo is missing, showing the default one', page)
    }),
    [INVENTORY]: tellByMinute(start, (minute, { log, gauge }) => {
      gauge('http.server.request.duration.p95', 'ms', answerTime(minute) - 5)
      gauge('system.cpu.utilization', '1', 0.35 + 0.61 * rise(minute, 3, 7) + wave(minute, 0.01))
      log(6, 'info', 'Stock level read', { 'http.route': '/stock/{id}', 'http.response.status_code': 200 })
      if (minute >= 6) log(36, 'warn', `Request queue is ${40 + wave(minute, 4)} deep`)
    }),
  }),
}

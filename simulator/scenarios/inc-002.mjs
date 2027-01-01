import { tellByMinute, wave } from '../timeline.mjs'

const SERVICE = 'checkout-service'
const OLDEST = 'v2.13.1'
const OLD = 'v2.13.2'
const NEW = 'v2.14.0'
const INSTANCES = ['checkout-1', 'checkout-2', 'checkout-3']

/** Everything on one of three instances fails after it got a new version. */
export default {
  id: 'INC-002',
  title: 'Checkout returns errors',
  severity: 'sev1',
  service: SERVICE,
  tell: (start) => ({
    [SERVICE]: tellByMinute(start, (minute, { log, delta, gauge, deployment }) => {
      if (minute === -25) deployment(10, OLD, 'Faster address search')
      if (minute === 8) deployment(20, NEW, 'Show prices in the currency of the customer, first on one of three instances')
      const failing = minute >= 9
      const usual = minute > -25 ? OLD : OLDEST
      const requests = 60 + wave(minute, 6)
      const errors = failing ? Math.round(requests / 3) : 0
      delta('http.server.requests', '{request}', requests)
      delta('http.server.errors', '{request}', errors)
      gauge('http.server.request.duration.p95', 'ms', 180 + wave(minute, 10))
      gauge('db.client.operation.duration.p95', 'ms', 12 + wave(minute, 1))

      INSTANCES.forEach((instance, index) => {
        const isNew = index === 2 && failing
        const where = { 'http.route': '/checkout', 'service.instance.id': instance, 'service.version': isNew ? NEW : usual }
        if (!isNew) log(3 + index, 'info', 'Order placed', { ...where, 'http.response.status_code': 200 })
        for (let error = 0; isNew && error < errors; error++) {
          log(10 + 2 * error, 'error', "Cannot read properties of undefined (reading 'currency')", {
            ...where,
            'http.response.status_code': 500,
            'exception.type': 'TypeError',
          })
        }
      })
      if (minute % 10 === 0) log(8, 'warn', 'Address search took 900 ms', { 'http.route': '/address' })
    }),
  }),
}

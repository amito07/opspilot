import { rise, tellByMinute } from '../timeline.mjs'

const SERVICE = 'payment-service'
const POOL_SIZE = 100
export const POOL_ERROR = 'unable to acquire connection'

/** The connection pool of the payment service fills up. Also the story of the demo and the smoke test of incidents. */
export default {
  id: 'INC-001',
  title: 'Payments are slow and failing',
  severity: 'sev2',
  service: SERVICE,
  tell: (start) => ({
    [SERVICE]: tellByMinute(start, (minute, { log, gauge }) => {
      const trouble = rise(minute, 0, 20)
      gauge('db.client.connection.used', '{connection}', Math.round(20 + 78 * trouble))
      gauge('db.client.connection.max', '{connection}', POOL_SIZE)
      gauge('http.server.request.duration.p95', 'ms', Math.round(200 + 3800 * trouble ** 2))

      const pay = { 'http.route': '/pay' }
      log(5, 'info', 'Payment accepted', { ...pay, 'http.response.status_code': 200 })
      // As frequent before the incident as during it.
      if (minute % 10 === 0) log(15, 'warn', 'Exchange rates are 2 minutes old, using the cached ones', pay)
      if (minute === 16) log(20, 'warn', `Connection pool is almost full: 82 of ${POOL_SIZE} in use`, pay)
      // One more error in each of the last minutes, up to 13.
      for (let error = 0; error <= minute - 17; error++) {
        log(25 + 2 * error, 'error', `${POOL_ERROR} from pool within 3000 ms`, {
          ...pay,
          'http.response.status_code': 503,
          'db.client.connection.pool.name': 'payments',
        })
      }
    }),
  }),
}

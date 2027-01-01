import { tellByMinute, wave } from '../timeline.mjs'

const SERVICE = 'payment-service'
const FRAUD = 'fraud-service'
const SILENT_FROM = 6

/** Payments that need a fraud check fail, because the service that does it no longer answers. */
export default {
  id: 'INC-004',
  title: 'Some payments fail',
  severity: 'sev2',
  service: SERVICE,
  tell: (start) => ({
    [SERVICE]: tellByMinute(start, (minute, { log, gauge, delta }) => {
      const isSilent = minute >= SILENT_FROM
      gauge('fraud.client.duration.p95', 'ms', isSilent ? 2000 : 60 + wave(minute, 6), { 'server.address': FRAUD })
      gauge('bank.client.duration.p95', 'ms', 150 + wave(minute, 10), { 'server.address': 'bank-gateway' })
      gauge('system.cpu.utilization', '1', 0.3 + wave(minute, 0.02))
      delta('http.server.requests', '{request}', 6)
      delta('http.server.errors', '{request}', isSilent ? 3 : 0)

      const pay = { 'http.route': '/pay' }
      for (const second of [2, 22, 42]) {
        log(second, 'info', 'Payment accepted, too small for a fraud check', { ...pay, 'http.response.status_code': 200 })
        if (isSilent) {
          log(second + 10, 'error', `Request to ${FRAUD} timed out after 2000 ms`, {
            ...pay,
            'http.response.status_code': 504,
            'error.type': 'timeout',
            'peer.service': FRAUD,
          })
        } else {
          log(second + 10, 'info', 'Payment accepted after a fraud check', { ...pay, 'http.response.status_code': 200 })
        }
      }
      if (minute % 10 === 0) log(15, 'warn', 'Exchange rates are 2 minutes old, using the cached ones', pay)
    }),
    [FRAUD]: tellByMinute(start, (minute, { log, gauge }) => {
      if (minute >= SILENT_FROM) return
      gauge('http.server.request.duration.p95', 'ms', 55 + wave(minute, 6))
      gauge('system.cpu.utilization', '1', 0.4 + wave(minute, 0.02))
      for (const second of [12, 32, 52]) log(second, 'info', 'Payment checked', { 'http.route': '/check' })
    }),
  }),
}

import { tellByMinute, wave } from '../timeline.mjs'

const SERVICE = 'shop-service'

/** A complaint without anything in the telemetry that explains it. */
export default {
  id: 'INC-006',
  title: 'Some customers say the shop feels slow',
  severity: 'sev4',
  service: SERVICE,
  tell: (start) => ({
    [SERVICE]: tellByMinute(start, (minute, { log, gauge, delta }) => {
      gauge('http.server.request.duration.p95', 'ms', 210 + wave(minute, 20))
      gauge('db.client.operation.duration.p95', 'ms', 14 + wave(minute, 2))
      gauge('system.cpu.utilization', '1', 0.4 + wave(minute, 0.04))
      delta('http.server.requests', '{request}', 120 + wave(minute, 10))

      for (const second of [3, 23, 43]) log(second, 'info', 'Page shown', { 'http.route': '/', 'http.response.status_code': 200 })
      if (minute % 10 === 0) log(15, 'warn', 'Exchange rates are 2 minutes old, using the cached ones')
      if (minute % 6 === 0) log(35, 'warn', 'Newsletter signup worked only at the second attempt', { 'http.route': '/newsletter' })
    }),
  }),
}

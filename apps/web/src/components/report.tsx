import type { Report } from '@/lib/types'

export function ReportView({ report }: { report: Report }) {
  return (
    <section className="card">
      <h2>Summary</h2>
      <p className="written">{report.summary}</p>
    </section>
  )
}

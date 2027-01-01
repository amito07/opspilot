'use client'

import Link from 'next/link'
import { useParams } from 'next/navigation'
import { FollowUp } from '@/components/follow-up'
import { Heading } from '@/components/heading'
import { Loading } from '@/components/loading'
import { Progress } from '@/components/progress'
import { ReportView } from '@/components/report'
import { Time } from '@/components/time'
import { ApiFailure, request, useOnce, usePolling } from '@/lib/api'
import { formatNumber } from '@/lib/incidents'
import { investigationPath, isQuiet, isRunning } from '@/lib/investigations'
import type { IncidentDetail, Investigation, Report, Steps } from '@/lib/types'

interface Shown {
  investigation: Investigation
  steps: Steps
}

/** One after the other, so that the steps of a finished investigation are complete. */
async function load(path: string): Promise<Shown> {
  const investigation = await request<Investigation>('GET', path)
  return { investigation, steps: await request<Steps>('GET', `${path}/steps`) }
}

const isOver = ({ investigation }: Shown) => !isRunning(investigation.status)

export default function InvestigationPage() {
  const params = useParams<{ id: string; investigationId: string }>()
  // A follow-up opens the same page for another investigation, which must start anew.
  return <InvestigationView key={params.investigationId} incidentId={params.id} investigationId={params.investigationId} />
}

function InvestigationView({ incidentId, investigationId }: { incidentId: string; investigationId: string }) {
  const path = `investigations/${encodeURIComponent(investigationId)}`
  const { data: incident, failure: error, reload: reloadIncident } = usePolling<IncidentDetail>(`incidents/${encodeURIComponent(incidentId)}`, isQuiet)
  const { data, failure, reload } = usePolling<Shown>(path, isOver, load)
  const investigation = data?.investigation
  const hasReport = investigation?.status === 'completed' || investigation?.status === 'inconclusive'
  const report = useOnce<Report>(hasReport ? `${path}/report` : null)

  const isElsewhere = incident && investigation && investigation.incidentId !== incident.id
  if (!incident || !investigation || isElsewhere) {
    return (
      <>
        <Heading title="Investigation" />
        <Loading failure={isElsewhere ? new ApiFailure('GET', 404, 'not_found') : (error ?? failure)} />
      </>
    )
  }
  const number = formatNumber(incident.number)
  return (
    <>
      <p>
        <Link href={`/incidents/${incident.id}`}>
          {number} <bdi>{incident.title}</bdi>
        </Link>
      </p>
      <Heading title={`Investigation of ${number}`} />
      <p className="soft">
        Started <Time at={investigation.createdAt} />. It looks at {incident.service.name} / {incident.environment.name} from{' '}
        <Time at={incident.from} /> to <Time at={incident.to} />.
      </p>
      {investigation.parentInvestigationId && (
        <p>
          It follows up on{' '}
          <Link href={investigationPath(incident.id, investigation.parentInvestigationId)}>an earlier investigation</Link>.
        </p>
      )}
      {investigation.note && <blockquote className="written">{investigation.note}</blockquote>}
      <Progress investigation={investigation} steps={data.steps} isOld={failure !== undefined} reload={reload} />
      {hasReport &&
        (report.data ? (
          <ReportView investigationId={investigation.id} report={report.data} reload={() => void report.reload()} />
        ) : (
          <Loading failure={report.failure} />
        ))}
      {hasReport && <FollowUp incident={incident} investigation={investigation} reload={reloadIncident} />}
    </>
  )
}

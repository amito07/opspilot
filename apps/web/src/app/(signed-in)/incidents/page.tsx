'use client'

import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useEffect } from 'react'
import { SelectField } from '@/components/form'
import { Heading } from '@/components/heading'
import { LoadMore } from '@/components/load-more'
import { Loading } from '@/components/loading'
import { Time } from '@/components/time'
import { useApi, useApiPages } from '@/lib/api'
import { formatNumber, STATUSES } from '@/lib/incidents'
import { useSession } from '@/lib/session'
import type { Incident, IncidentList, ServiceList, Status } from '@/lib/types'

const STATUS_OPTIONS = Object.entries(STATUSES).map(([value, { text }]) => ({ value, label: text }))
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export default function IncidentsPage() {
  const { can } = useSession()
  const router = useRouter()
  const params = useSearchParams()
  const services = useApi<ServiceList>('services')

  // Anybody can write anything into an address, so only what the API knows is used.
  const status = STATUS_OPTIONS.find(({ value }) => value === params.get('status'))?.value ?? ''
  const wanted = UUID.test(params.get('serviceId') ?? '') ? params.get('serviceId')! : ''
  // Such as one of the organization that was active before.
  const isGone = wanted !== '' && services.data?.services.every(({ id }) => id !== wanted) === true && !services.isValidating
  const serviceId = isGone ? '' : wanted
  const query = toQuery({ status, serviceId })
  const { pages, failure, ...more } = useApiPages<IncidentList>(`incidents${query}`)
  useEffect(() => {
    if (isGone) router.replace(`/incidents${query}`)
  }, [router, isGone, query])
  const incidents = pages?.flatMap((page) => page.incidents)
  const filter = (changes: { status?: string; serviceId?: string }) =>
    router.replace(`/incidents${toQuery({ status, serviceId, ...changes })}`)

  return (
    <>
      <Heading
        title="Incidents"
        actions={
          can('engineer') && (
            <Link href="/incidents/new" className="button primary">
              New incident
            </Link>
          )
        }
      />
      <div className="columns">
        <SelectField
          label="Status"
          name="status"
          prompt="All"
          options={STATUS_OPTIONS}
          value={status}
          onChange={(event) => filter({ status: event.target.value })}
        />
        <SelectField
          label="Service"
          name="serviceId"
          prompt="All"
          options={services.data?.services.map(({ id, name }) => ({ value: id, label: name })) ?? []}
          value={serviceId}
          onChange={(event) => filter({ serviceId: event.target.value })}
        />
      </div>
      <div className="card">
        {!incidents ? (
          <Loading failure={failure} />
        ) : incidents.length === 0 ? (
          <p>{query ? 'No incident matches these filters.' : 'There are no incidents yet.'}</p>
        ) : (
          <>
            <ul className="list">
              {incidents.map((incident) => (
                <IncidentRow key={incident.id} incident={incident} />
              ))}
            </ul>
            <LoadMore failure={failure} {...more} />
          </>
        )}
      </div>
    </>
  )
}

function IncidentRow({ incident }: { incident: Incident }) {
  const { text, look } = STATUSES[incident.status as Status]
  return (
    <li className="row">
      <div>
        <p>
          <span className="soft">{formatNumber(incident.number)}</span>{' '}
          <Link href={`/incidents/${incident.id}`}>
            <bdi>{incident.title}</bdi>
          </Link>
        </p>
        <p className="soft">
          {incident.service.name} / {incident.environment.name} · from <Time at={incident.from} />
        </p>
      </div>
      <span className="tag plain">{incident.severity}</span>
      <span className={`tag ${look}`}>{text}</span>
    </li>
  )
}

function toQuery(values: Record<string, string>): string {
  const query = new URLSearchParams(Object.entries(values).filter(([, value]) => value !== '')).toString()
  return query && `?${query}`
}

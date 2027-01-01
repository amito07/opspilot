'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { Field, Form, SelectField } from '@/components/form'
import { Heading } from '@/components/heading'
import { Loading } from '@/components/loading'
import { request, useApi } from '@/lib/api'
import { SECRET_REMOVED, severityOptions, wasScrubbed } from '@/lib/incidents'
import { useSession } from '@/lib/session'
import { formatLocal, fromUtcInput, toUtcInput, windowProblem } from '@/lib/time'
import type { Incident, Service, ServiceList } from '@/lib/types'
import { useSubmit } from '@/lib/use-submit'

const WINDOWS = [
  { text: 'Last 30 minutes', minutes: 30 },
  { text: 'Last hour', minutes: 60 },
  { text: 'Last 3 hours', minutes: 180 },
]

export default function NewIncidentPage() {
  const { can } = useSession()
  const { data, error } = useApi<ServiceList>('services')
  const services = data?.services.filter(({ environments }) => environments.length > 0)
  return (
    <>
      <Heading title="New incident" />
      <div className="card">
        {!can('engineer') ? (
          <p>Your role can read incidents, but not create them.</p>
        ) : !services ? (
          <Loading failure={error} />
        ) : services.length === 0 ? (
          <p>
            An incident belongs to a service and one of its environments, and there is none yet.{' '}
            {can('admin') ? <Link href="/services">Create a service</Link> : 'Ask an admin to create a service.'}
          </p>
        ) : (
          <IncidentForm services={services} />
        )}
      </div>
    </>
  )
}

function IncidentForm({ services }: { services: Service[] }) {
  const router = useRouter()
  const { announce } = useSession()
  const [serviceId, setServiceId] = useState('')
  const [environmentId, setEnvironmentId] = useState('')
  const [title, setTitle] = useState('')
  const [severity, setSeverity] = useState('sev3')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const environments = services.find(({ id }) => id === serviceId)?.environments ?? []

  const form = useSubmit(
    () =>
      request<Incident>('POST', 'incidents', {
        environmentId,
        title,
        severity,
        from: fromUtcInput(from),
        to: fromUtcInput(to),
      }),
    (incident) => {
      if (wasScrubbed(title, incident.title)) announce(SECRET_REMOVED)
      router.push(`/incidents/${incident.id}`)
      return 'leaving'
    },
    () => {
      if (serviceId === '') return { field: 'serviceId', message: 'Choose a service' }
      if (environmentId === '') return { field: 'environmentId', message: 'Choose an environment' }
      if (title.trim() === '') return { field: 'title', message: 'Enter a title' }
      return windowProblem(from, to, new Date())
    },
  )

  function chooseService(id: string) {
    const found = services.find((service) => service.id === id)?.environments ?? []
    setServiceId(id)
    setEnvironmentId(found.length === 1 ? found[0]!.id : '')
  }

  function chooseWindow(minutes: number) {
    const now = new Date()
    setTo(toUtcInput(now))
    setFrom(toUtcInput(new Date(now.getTime() - minutes * 60_000)))
  }

  return (
    <Form form={form} fields={['serviceId', 'environmentId', 'title', 'severity', 'from', 'to']} button="Create incident">
      <div className="columns">
        <SelectField
          label="Service"
          name="serviceId"
          prompt="Choose…"
          options={services.map(({ id, name }) => ({ value: id, label: name }))}
          value={serviceId}
          onChange={(event) => chooseService(event.target.value)}
        />
        <SelectField
          label="Environment"
          name="environmentId"
          prompt="Choose…"
          options={environments.map(({ id, name }) => ({ value: id, label: name }))}
          value={environmentId}
          onChange={(event) => setEnvironmentId(event.target.value)}
        />
      </div>
      <Field
        label="Title"
        name="title"
        autoComplete="off"
        hint="What people notice, such as “Payments are slow”. Secrets are removed."
        value={title}
        onChange={(event) => setTitle(event.target.value)}
      />
      <SelectField
        label="Severity"
        name="severity"
        options={severityOptions}
        value={severity}
        onChange={(event) => setSeverity(event.target.value)}
      />
      <fieldset>
        <legend>When it happened</legend>
        <p className="hint">An investigation looks at this time, and compares it with the same length before it. At most 6 hours.</p>
        <div className="actions windows">
          {WINDOWS.map(({ text, minutes }) => (
            <button key={minutes} type="button" onClick={() => chooseWindow(minutes)}>
              {text}
            </button>
          ))}
        </div>
        <div className="columns">
          <TimeField label="From (UTC)" name="from" value={from} onChange={setFrom} />
          <TimeField label="To (UTC)" name="to" value={to} onChange={setTo} />
        </div>
      </fieldset>
    </Form>
  )
}

function TimeField({
  label,
  name,
  value,
  onChange,
}: {
  label: string
  name: string
  value: string
  onChange: (value: string) => void
}) {
  const time = fromUtcInput(value)
  return (
    <Field
      label={label}
      name={name}
      type="datetime-local"
      hint={time ? formatLocal(time) : undefined}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}

'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { useSWRConfig } from 'swr'
import { CancelButton, Dialog } from '@/components/dialog'
import { Field, Form } from '@/components/form'
import { Heading } from '@/components/heading'
import { Loading } from '@/components/loading'
import { Time } from '@/components/time'
import { request, useApi } from '@/lib/api'
import { useSession } from '@/lib/session'
import type { Service, ServiceHealth, ServiceList } from '@/lib/types'
import { useSubmit } from '@/lib/use-submit'

export default function ServicesPage() {
  const { can } = useSession()
  const { data, error } = useApi<ServiceList>('services')
  const [isCreating, setCreating] = useState(false)
  return (
    <>
      <Heading
        title="Services"
        actions={
          can('admin') && (
            <button type="button" className="primary" onClick={() => setCreating(true)}>
              New service
            </button>
          )
        }
      />
      <div className="card">
        {!data ? (
          <Loading failure={error} />
        ) : data.services.length === 0 ? (
          <p>
            A service is a program that OpsPilot gets logs, metrics and deployments from.{' '}
            {can('admin') ? 'Create the first one to start.' : 'Ask an admin to create the first one.'}
          </p>
        ) : (
          <ul className="list">
            {data.services.map((service) => (
              <ServiceRow key={service.id} service={service} />
            ))}
          </ul>
        )}
      </div>
      {isCreating && <NewServiceDialog onClose={() => setCreating(false)} />}
    </>
  )
}

function ServiceRow({ service }: { service: Service }) {
  const { data } = useApi<ServiceHealth>(`services/${service.id}/health`)
  // These times sort as text.
  const last = data?.environments
    .map(({ lastContactAt }) => lastContactAt)
    .filter((at) => at !== null)
    .sort()
    .at(-1)
  return (
    <li className="row">
      <div>
        <Link href={`/services/${service.id}`}>{service.name}</Link>
        <p className="soft">{service.environments.map(({ name }) => name).join(', ') || 'No environment'}</p>
      </div>
      <p className="soft">
        {last ? (
          <>
            Last contact <Time at={last} />
          </>
        ) : (
          data && 'Nothing received yet'
        )}
      </p>
    </li>
  )
}

const SLUG_HINT = 'Lowercase letters, digits and dashes'

function NewServiceDialog({ onClose }: { onClose: () => void }) {
  const router = useRouter()
  const { mutate } = useSWRConfig()
  const [name, setName] = useState('')
  const [environments, setEnvironments] = useState('production')
  const form = useSubmit(
    () => {
      const names = environments.split(/[\s,]+/).filter(Boolean)
      return request<Service>('POST', 'services', { name: name.trim(), environments: names })
    },
    ({ id }) => {
      void mutate('services')
      router.push(`/services/${id}`)
      return 'leaving'
    },
  )
  return (
    <Dialog title="New service" onClose={onClose}>
      <Form
        form={form}
        fields={['name', 'environments']}
        button="Create service"
        more={<CancelButton onClick={onClose} />}
      >
        <Field label="Name" name="name" hint={SLUG_HINT} value={name} onChange={(event) => setName(event.target.value)} />
        <Field
          label="Environments"
          name="environments"
          hint="Separated by commas, such as production, staging"
          value={environments}
          onChange={(event) => setEnvironments(event.target.value)}
        />
      </Form>
    </Dialog>
  )
}

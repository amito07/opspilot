'use client'

import Link from 'next/link'
import { useParams } from 'next/navigation'
import { type ReactNode, useState } from 'react'
import { useSWRConfig } from 'swr'
import { Credentials } from '@/components/credentials'
import { CancelButton, Dialog } from '@/components/dialog'
import { Field, Form, TextField } from '@/components/form'
import { Heading } from '@/components/heading'
import { Loading } from '@/components/loading'
import { Time } from '@/components/time'
import { request, useApi } from '@/lib/api'
import { explainReason } from '@/lib/reasons'
import { useSession } from '@/lib/session'
import type { Service, ServiceHealth, ServiceList } from '@/lib/types'
import { useSubmit } from '@/lib/use-submit'

type Change = 'name' | 'environment' | 'dependencies' | 'attributes'

export default function ServicePage() {
  const id = encodeURIComponent(useParams<{ id: string }>().id)
  const { can } = useSession()
  const { data: service, error } = useApi<Service>(`services/${id}`)
  const health = useApi<ServiceHealth>(`services/${id}/health`)
  const { mutate } = useSWRConfig()
  const [change, setChange] = useState<Change | null>(null)
  const isAdmin = can('admin')

  if (!service) {
    return (
      <>
        <Heading title="Service" />
        <Loading failure={error} />
      </>
    )
  }
  const dialog = {
    service,
    onClose: () => setChange(null),
    done: (changed?: Service) => {
      setChange(null)
      if (changed) void mutate(`services/${id}`, changed, { revalidate: false })
      else void mutate(`services/${id}`)
      void Promise.all([mutate('services'), mutate(`services/${id}/health`)])
    },
  }
  return (
    <>
      <Heading title={service.name} actions={isAdmin && <Button text="Rename" onClick={() => setChange('name')} />} />

      <section className="card">
        <div className="heading">
          <h2>Connection</h2>
          {isAdmin && <Button text="Add environment" onClick={() => setChange('environment')} />}
        </div>
        {!health.data ? (
          <Loading failure={health.error} />
        ) : (
          health.data.environments.map((environment) => <EnvironmentHealth key={environment.id} environment={environment} isAdmin={isAdmin} />)
        )}
      </section>

      {isAdmin && <Credentials serviceId={service.id} environments={service.environments} />}

      <section className="card">
        <div className="heading">
          <h2>Connected services</h2>
          {isAdmin && (
            <Button text="Change" label="Change the services that it calls" onClick={() => setChange('dependencies')} />
          )}
        </div>
        <p>An investigation of this service also looks at the services that it calls, and at those that call it.</p>
        <dl className="facts">
          <dt>Calls</dt>
          <dd>
            <ServiceLinks services={service.dependsOn} />
          </dd>
          <dt>Called by</dt>
          <dd>
            <ServiceLinks services={service.usedBy} />
          </dd>
        </dl>
      </section>

      <section className="card">
        <div className="heading">
          <h2>Extra attributes</h2>
          {isAdmin && (
            <Button text="Change" label="Change the extra attributes" onClick={() => setChange('attributes')} />
          )}
        </div>
        <p>Attributes of a log or metric are dropped unless OpsPilot knows them, or they are listed here.</p>
        {service.attributes.length === 0 ? (
          <p className="soft">None</p>
        ) : (
          <ul>
            {service.attributes.map((name) => (
              <li key={name}>
                <code>{name}</code>
              </li>
            ))}
          </ul>
        )}
      </section>

      {change === 'name' && (
        <NameDialog
          {...dialog}
          title="Rename the service"
          start={service.name}
          button="Rename"
          send={(name) => request<Service>('PATCH', `services/${id}`, { name })}
        />
      )}
      {change === 'environment' && (
        <NameDialog
          {...dialog}
          title="Add an environment"
          start=""
          button="Add"
          send={async (name) => {
            await request('POST', `services/${id}/environments`, { name })
            return undefined
          }}
        />
      )}
      {change === 'dependencies' && <DependenciesDialog {...dialog} />}
      {change === 'attributes' && <AttributesDialog {...dialog} />}
    </>
  )
}

function Button({ text, label, onClick }: { text: string; label?: string; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} onClick={onClick}>
      {text}
    </button>
  )
}

function ServiceLinks({ services }: { services: { id: string; name: string }[] }): ReactNode {
  if (services.length === 0) return <span className="soft">None</span>
  return services.map(({ id, name }, index) => (
    <span key={id}>
      {index > 0 && ', '}
      <Link href={`/services/${id}`}>{name}</Link>
    </span>
  ))
}

function EnvironmentHealth({
  environment,
  isAdmin,
}: {
  environment: ServiceHealth['environments'][number]
  isAdmin: boolean
}) {
  const { name, activeCredentials, lastContactAt, rejections } = environment
  return (
    <section>
      <h3>{name}</h3>
      <dl className="facts">
        <dt>Last contact</dt>
        <dd>{lastContactAt ? <Time at={lastContactAt} /> : 'Nothing received yet'}</dd>
        <dt>Active credentials</dt>
        <dd>{activeCredentials}</dd>
      </dl>
      {activeCredentials === 0 && !isAdmin && (
        <p>Nothing can arrive without a credential. Ask an admin of your organization to create one.</p>
      )}
      {rejections.length > 0 && (
        <>
          <p>Rejected records:</p>
          <ul>
            {rejections.map(({ source, reason, count, lastSeenAt }) => (
              <li key={`${source} ${reason}`}>
                <span>{explainReason(reason)}</span>{' '}
                <span className="soft">
                  {count.toLocaleString('en')} in {source}, last <Time at={lastSeenAt} />
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}

interface DialogProps {
  service: Service
  onClose: () => void
  /** With the changed service, if the API has returned it. */
  done: (service?: Service) => void
}

function NameDialog({
  title,
  start,
  button,
  send,
  done,
  onClose,
}: DialogProps & { title: string; start: string; button: string; send: (name: string) => Promise<Service | undefined> }) {
  const [name, setName] = useState(start)
  const form = useSubmit(() => send(name.trim()), done)
  return (
    <Dialog title={title} onClose={onClose}>
      <Form form={form} fields={['name']} button={button} more={<CancelButton onClick={onClose} />}>
        <Field
          label="Name"
          name="name"
          hint="Lowercase letters, digits and dashes"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </Form>
    </Dialog>
  )
}

function DependenciesDialog({ service, done, onClose }: DialogProps) {
  const { data, error } = useApi<ServiceList>('services')
  const [chosen, setChosen] = useState(service.dependsOn.map(({ id }) => id))
  const form = useSubmit(() => request<Service>('PUT', `services/${service.id}/dependencies`, { dependsOn: chosen }), done)
  const others = data?.services.filter(({ id }) => id !== service.id)
  return (
    <Dialog title={`Services that ${service.name} calls`} onClose={onClose}>
      {!others ? (
        <Loading failure={error} />
      ) : (
        <Form form={form} button="Save" more={<CancelButton onClick={onClose} />}>
          {others.length === 0 && <p>There is no other service yet.</p>}
          <div className="field choices">
            {others.map(({ id, name }) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={chosen.includes(id)}
                  onChange={(event) =>
                    setChosen(event.target.checked ? [...chosen, id] : chosen.filter((other) => other !== id))
                  }
                />
                {name}
              </label>
            ))}
          </div>
        </Form>
      )}
    </Dialog>
  )
}

function AttributesDialog({ service, done, onClose }: DialogProps) {
  const [text, setText] = useState(service.attributes.join('\n'))
  const form = useSubmit(() => {
    const attributes = text.split(/[\s,]+/).filter(Boolean)
    return request<Service>('PUT', `services/${service.id}/attributes`, { attributes })
  }, done)
  return (
    <Dialog title="Extra attributes" onClose={onClose}>
      <Form form={form} fields={['attributes']} button="Save" more={<CancelButton onClick={onClose} />}>
        <TextField
          label="Attributes"
          name="attributes"
          rows={6}
          spellCheck={false}
          hint="One name on each line, up to 20. Never choose one that can hold a secret or personal data."
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </Form>
    </Dialog>
  )
}

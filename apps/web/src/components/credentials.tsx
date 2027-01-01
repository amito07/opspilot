'use client'

import { useState } from 'react'
import { useSWRConfig } from 'swr'
import { request, useApi } from '@/lib/api'
import type { Capability, Credential, CredentialList, Environment, NewCredential } from '@/lib/types'
import { useSubmit } from '@/lib/use-submit'
import { CancelButton, Confirmation, Dialog } from './dialog'
import { Form, SelectField } from './form'
import { Loading } from './loading'
import { SecretBox } from './secret-box'
import { Time } from './time'

const CAPABILITIES: Record<Capability, string> = { logs: 'Logs', metrics: 'Metrics', deployments: 'Deployments' }
const ALL = Object.keys(CAPABILITIES) as Capability[]
const STATUSES: Record<Credential['status'], { text: string; look: string }> = {
  active: { text: 'Active', look: 'good' },
  expired: { text: 'Expired', look: 'warn' },
  revoked: { text: 'Revoked', look: 'plain' },
}
const EXPIRIES = [
  { value: '', label: 'Never' },
  { value: '30', label: 'After 30 days' },
  { value: '90', label: 'After 90 days' },
  { value: '365', label: 'After a year' },
]

/** The keys of a service, for admins. */
export function Credentials({ serviceId, environments }: { serviceId: string; environments: Environment[] }) {
  const path = `services/${serviceId}/credentials`
  const { data, error } = useApi<CredentialList>(path)
  const { mutate } = useSWRConfig()
  const [isCreating, setCreating] = useState(false)
  const [newKey, setNewKey] = useState<string | null>(null)
  const [revoking, setRevoking] = useState<Credential | null>(null)
  const reload = () => void Promise.all([mutate(path), mutate(`services/${serviceId}/health`)])

  return (
    <section className="card">
      <div className="heading">
        <h2>Credentials</h2>
        {environments.length > 0 && (
          <button type="button" onClick={() => setCreating(true)}>
            New credential
          </button>
        )}
      </div>
      {!data ? (
        <Loading failure={error} />
      ) : data.credentials.length === 0 ? (
        <p>
          There are none yet.{' '}
          {environments.length > 0
            ? 'Create a credential, so that this service can send its logs, metrics and deployments.'
            : 'Add an environment first. Each credential belongs to one.'}
        </p>
      ) : (
        <ul className="list">
          {data.credentials.map((credential) => (
            <li key={credential.id} className="row">
              <div>
                <p>
                  <code>{credential.keyId}</code> for {credential.environment.name}
                </p>
                <p className="soft">
                  {credential.capabilities.map((name) => CAPABILITIES[name as Capability] ?? name).join(', ')}
                  {' · '}
                  {credential.lastUsedAt ? (
                    <>
                      last used <Time at={credential.lastUsedAt} />
                    </>
                  ) : (
                    'never used'
                  )}
                  {credential.expiresAt && (
                    <>
                      {' · '}
                      {credential.status === 'expired' ? 'expired' : 'expires'} <Time at={credential.expiresAt} />
                    </>
                  )}
                </p>
              </div>
              <span className={`tag ${STATUSES[credential.status].look}`}>{STATUSES[credential.status].text}</span>
              {credential.status === 'active' && (
                <button
                  type="button"
                  className="danger"
                  aria-label={`Revoke ${credential.keyId}`}
                  onClick={() => setRevoking(credential)}
                >
                  Revoke
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {isCreating && (
        <NewCredentialDialog
          path={path}
          environments={environments}
          onClose={() => setCreating(false)}
          done={({ key }) => {
            setCreating(false)
            setNewKey(key)
            reload()
          }}
        />
      )}
      {newKey !== null && (
        <SecretBox title="The new credential" label="Key" value={newKey} onClose={() => setNewKey(null)}>
          <p>Put this key into the settings of the service that sends. Whoever has it can send in its name.</p>
        </SecretBox>
      )}
      {revoking && (
        <Confirmation
          title="Revoke this credential?"
          button="Revoke the key"
          send={() => request('POST', `credentials/${revoking.id}/revoke`)}
          done={() => {
            setRevoking(null)
            reload()
          }}
          onClose={() => setRevoking(null)}
        >
          <p>{`Key ${revoking.keyId} for ${revoking.environment.name}.`}</p>
          <p>Whatever uses this key stops sending at once. This cannot be undone.</p>
        </Confirmation>
      )}
    </section>
  )
}

function NewCredentialDialog({
  path,
  environments,
  onClose,
  done,
}: {
  path: string
  environments: Environment[]
  onClose: () => void
  done: (credential: NewCredential) => void
}) {
  const [environmentId, setEnvironmentId] = useState(environments[0]!.id)
  const [capabilities, setCapabilities] = useState(ALL)
  const [days, setDays] = useState('')
  const [isNoneChosen, setNoneChosen] = useState(false)
  const form = useSubmit(
    () =>
      request<NewCredential>('POST', path, {
        environmentId,
        capabilities,
        expiresInDays: days === '' ? undefined : Number(days),
      }),
    done,
  )
  const submit: typeof form.submit = async (event) => {
    event?.preventDefault()
    setNoneChosen(capabilities.length === 0)
    if (capabilities.length > 0) await form.submit(event)
  }

  return (
    <Dialog title="New credential" onClose={onClose}>
      <Form form={{ ...form, submit }} button="Create credential" more={<CancelButton onClick={onClose} />}>
        <SelectField
          label="Environment"
          name="environmentId"
          options={environments.map(({ id, name }) => ({ value: id, label: name }))}
          value={environmentId}
          onChange={(event) => setEnvironmentId(event.target.value)}
        />
        <fieldset>
          <legend>It may send</legend>
          <div className="choices">
            {ALL.map((name) => (
              <label key={name}>
                <input
                  type="checkbox"
                  checked={capabilities.includes(name)}
                  onChange={(event) =>
                    setCapabilities(ALL.filter((other) => (other === name ? event.target.checked : capabilities.includes(other))))
                  }
                />
                {CAPABILITIES[name]}
              </label>
            ))}
          </div>
          <p role="alert" className="error">
            {isNoneChosen && capabilities.length === 0 && 'Choose at least one'}
          </p>
        </fieldset>
        <SelectField
          label="Expires"
          name="expiresInDays"
          options={EXPIRIES}
          value={days}
          onChange={(event) => setDays(event.target.value)}
        />
      </Form>
    </Dialog>
  )
}

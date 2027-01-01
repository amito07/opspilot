'use client'

import { useState } from 'react'
import { CancelButton, Confirmation, Dialog } from '@/components/dialog'
import { Field, Form, SelectField } from '@/components/form'
import { Heading } from '@/components/heading'
import { Loading } from '@/components/loading'
import { SecretBox } from '@/components/secret-box'
import { Time } from '@/components/time'
import { request, useApi } from '@/lib/api'
import { useSession } from '@/lib/session'
import type { Invite, InviteList, Member, MemberList, NewInvite, NewPasswordReset, Role } from '@/lib/types'
import { useSubmit } from '@/lib/use-submit'

const ROLES: Record<Role, { text: string; label: string }> = {
  viewer: { text: 'Viewer', label: 'Viewer: reads everything' },
  engineer: { text: 'Engineer', label: 'Engineer: also works on incidents' },
  admin: { text: 'Admin', label: 'Admin: also manages services and members' },
}
const ROLE_OPTIONS = Object.entries(ROLES).map(([value, { label }]) => ({ value, label }))

export default function MembersPage() {
  const { can } = useSession()
  if (!can('admin')) {
    return (
      <>
        <Heading title="Members" />
        <p>Only admins can see this.</p>
        <p>Ask an admin of your organization.</p>
      </>
    )
  }
  return <Members />
}

/** A link that the API has just made. It is held only here. */
interface Link {
  title: string
  value: string
  email: string
  expiresAt: string
}

type Open =
  | { kind: 'invite' }
  | { kind: 'cancel'; invite: Invite }
  | { kind: 'role' | 'reset' | 'remove'; member: Member }
  | { kind: 'link'; link: Link }

function Members() {
  const { me, refresh } = useSession()
  const members = useApi<MemberList>('members')
  const invites = useApi<InviteList>('invites')
  const [open, setOpen] = useState<Open | null>(null)
  const close = () => setOpen(null)
  const reload = () => {
    close()
    void Promise.all([members.mutate(), invites.mutate()])
  }

  return (
    <>
      <Heading
        title="Members"
        actions={
          <button type="button" className="primary" onClick={() => setOpen({ kind: 'invite' })}>
            Invite somebody
          </button>
        }
      />
      <section className="card">
        <h2>Members</h2>
        {!members.data ? (
          <Loading failure={members.error} />
        ) : (
          <ul className="list">
            {members.data.members.map((member) => (
              <li key={member.id} className="row">
                <div>
                  <p>
                    <bdi>{member.name}</bdi>
                    {member.email === me.user.email && ' (you)'}
                  </p>
                  <p className="soft">{member.email}</p>
                </div>
                <span className="tag plain">{ROLES[member.role].text}</span>
                <button
                  type="button"
                  aria-label={`Change role of ${member.name}`}
                  onClick={() => setOpen({ kind: 'role', member })}
                >
                  Change role
                </button>
                <button
                  type="button"
                  aria-label={`Reset link for ${member.name}`}
                  onClick={() => setOpen({ kind: 'reset', member })}
                >
                  Reset link
                </button>
                <button
                  type="button"
                  className="danger"
                  aria-label={`Remove ${member.name}`}
                  onClick={() => setOpen({ kind: 'remove', member })}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="card">
        <h2>Invites that were not accepted yet</h2>
        {!invites.data ? (
          <Loading failure={invites.error} />
        ) : invites.data.invites.length === 0 ? (
          <p className="soft">None</p>
        ) : (
          <ul className="list">
            {invites.data.invites.map((invite) => (
              <li key={invite.id} className="row">
                <div>
                  <p>{invite.email}</p>
                  <p className="soft">
                    {invite.status === 'open' ? 'Open until' : 'Expired'} <Time at={invite.expiresAt} />
                  </p>
                </div>
                <span className="tag plain">{ROLES[invite.role].text}</span>
                <button
                  type="button"
                  className="danger"
                  aria-label={`Cancel the invite for ${invite.email}`}
                  onClick={() => setOpen({ kind: 'cancel', invite })}
                >
                  Cancel
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <OrganizationName />

      {open?.kind === 'invite' && (
        <InviteDialog
          onClose={close}
          done={(link) => {
            reload()
            setOpen({ kind: 'link', link })
          }}
        />
      )}
      {open?.kind === 'link' && (
        <SecretBox title={open.link.title} label="Link" value={open.link.value} onClose={close}>
          <p>
            OpsPilot sends no email. Give this link only to {open.link.email}: whoever opens it first can use it. It works
            once, until <Time at={open.link.expiresAt} />.
          </p>
        </SecretBox>
      )}
      {open?.kind === 'cancel' && (
        <Confirmation
          title="Cancel this invite?"
          button="Cancel the invite"
          send={() => request('DELETE', `invites/${open.invite.id}`)}
          done={reload}
          onClose={close}
        >
          <p>The link for {open.invite.email} stops working.</p>
        </Confirmation>
      )}
      {open?.kind === 'role' && (
        <RoleDialog
          member={open.member}
          onClose={close}
          done={() => {
            reload()
            // It may be the role of the person who changed it.
            void refresh()
          }}
        />
      )}
      {open?.kind === 'reset' && (
        <Confirmation
          title={`Reset link for ${open.member.name}`}
          button="Create reset link"
          send={() => request<NewPasswordReset>('POST', `members/${open.member.id}/password-reset`)}
          done={({ token, expiresAt }) => {
            const value = `${window.location.origin}/reset#${token}`
            setOpen({ kind: 'link', link: { title: 'The reset link', value, email: open.member.email, expiresAt } })
          }}
          onClose={close}
        >
          <p>With this link, {open.member.email} can choose a new password. Until then, the current one still works.</p>
        </Confirmation>
      )}
      {open?.kind === 'remove' && (
        <Confirmation
          title={`Remove ${open.member.name}?`}
          button="Remove"
          send={() => request('DELETE', `members/${open.member.id}`)}
          done={() => {
            reload()
            void refresh()
          }}
          onClose={close}
        >
          <p>{open.member.email} loses access to this organization at once. What they wrote stays.</p>
        </Confirmation>
      )}
    </>
  )
}

function InviteDialog({ done, onClose }: { done: (link: Link) => void; onClose: () => void }) {
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<string>('engineer')
  const form = useSubmit(
    () => request<NewInvite>('POST', 'invites', { email: email.trim(), role }),
    ({ token, expiresAt }) =>
      done({
        title: 'The invite link',
        value: `${window.location.origin}/invite#${token}`,
        email: email.trim(),
        expiresAt,
      }),
  )
  return (
    <Dialog title="Invite somebody" onClose={onClose}>
      <Form form={form} fields={['email', 'role']} button="Create invite" more={<CancelButton onClick={onClose} />}>
        <Field
          label="Email"
          name="email"
          type="email"
          autoComplete="off"
          hint="A new invite replaces an open one for the same email."
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <SelectField
          label="Role"
          name="role"
          options={ROLE_OPTIONS}
          value={role}
          onChange={(event) => setRole(event.target.value)}
        />
      </Form>
    </Dialog>
  )
}

function RoleDialog({ member, done, onClose }: { member: Member; done: () => void; onClose: () => void }) {
  const [role, setRole] = useState<string>(member.role)
  const form = useSubmit(() => request<Member>('PATCH', `members/${member.id}`, { role }), done)
  return (
    <Dialog title={`The role of ${member.name}`} onClose={onClose}>
      <Form form={form} fields={['role']} button="Change role" more={<CancelButton onClick={onClose} />}>
        <SelectField
          label="Role"
          name="role"
          options={ROLE_OPTIONS}
          value={role}
          onChange={(event) => setRole(event.target.value)}
        />
      </Form>
    </Dialog>
  )
}

function OrganizationName() {
  const { me, announce, refresh } = useSession()
  const [name, setName] = useState(me.activeOrganization?.name ?? '')
  const form = useSubmit(
    () => request('PATCH', 'organization', { name }),
    () => {
      announce('The organization is renamed.')
      void refresh()
    },
  )
  return (
    <section className="card">
      <h2>Organization</h2>
      <Form form={form} fields={['name']} button="Rename">
        <Field
          label="Name of the organization"
          name="name"
          autoComplete="off"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </Form>
    </section>
  )
}

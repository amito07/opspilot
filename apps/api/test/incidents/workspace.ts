import type { Role } from '../../src/auth/session.js'
import { addMember, addOrganization, type Http, signIn, WEB_ORIGIN } from '../test-app.js'

// What the tests of the incident routes share.

export type Method = 'get' | 'post' | 'patch' | 'delete'

export function send(http: Http, method: Method, path: string, cookie: string, body?: object) {
  return http[method](`/v1/${path}`).set('Origin', WEB_ORIGIN).set('Cookie', cookie).send(body)
}

export interface Member {
  id: string
  name: string
  cookie: string
}

export async function join(http: Http, organizationId: string, role: Role): Promise<Member> {
  const { id, name, email, password } = await addMember(organizationId, role)
  return { id, name, cookie: await signIn(http, email, password) }
}

export interface Service {
  id: string
  name: string
  environments: { id: string; name: string }[]
}

export async function addService(http: Http, admin: Member, name: string): Promise<Service> {
  const body = { name, environments: ['production'] }
  return (await send(http, 'post', 'services', admin.cookie, body).expect(201)).body as Service
}

export interface Workspace {
  id: string
  admin: Member
  engineer: Member
  service: Service
}

/** A new organization with an admin and an engineer, who are signed in, and one service. */
export async function addWorkspace(http: Http): Promise<Workspace> {
  const { id } = await addOrganization()
  const [admin, engineer] = [await join(http, id, 'admin'), await join(http, id, 'engineer')]
  return { id, admin, engineer, service: await addService(http, admin, 'payment-service') }
}

export interface Incident {
  id: string
  number: number
  title: string
  severity: string
  status: string
  service: { id: string; name: string }
  environment: { id: string; name: string }
  from: string
  to: string
  createdAt: string
}

/** The body of a request that creates an incident. */
export function incidentIn(service: Service, changes: object = {}) {
  return {
    environmentId: service.environments[0]!.id,
    title: 'Payment API latency',
    severity: 'sev2',
    from: '2026-12-28T10:00:00Z',
    to: '2026-12-28T10:30:00Z',
    ...changes,
  }
}

export async function create(http: Http, { engineer, service }: Workspace, changes: object = {}): Promise<Incident> {
  const response = await send(http, 'post', 'incidents', engineer.cookie, incidentIn(service, changes)).expect(201)
  return response.body as Incident
}

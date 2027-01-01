import type { AuthController } from '@api/auth/auth.controller'
import type { CredentialsController } from '@api/credentials/credentials.controller'
import type { IncidentsController } from '@api/incidents/incidents.controller'
import type { InvestigationsController } from '@api/incidents/investigations.controller'
import type { InvitesController } from '@api/members/invites.controller'
import type { MembersController } from '@api/members/members.controller'
import type { PasswordResetsController } from '@api/members/password-resets.controller'
import type { ServicesController } from '@api/services/services.controller'

export type { Role } from '@api/auth/session'
export type { Capability } from '@api/credentials/capabilities'
export type { Severity, Status } from '@api/incidents/incidents'
export type { Decision } from '@api/incidents/reviews'
export type { Reason } from '@api/ingestion/records'

/** What is left of a value after it was sent as JSON. */
export type Json<T> = T extends Date
  ? string
  : T extends (infer Item)[]
    ? Json<Item>[]
    : T extends object
      ? { [Key in keyof T]: Json<T[Key]> }
      : T

/** What a route of the API answers. */
type Answer<Controller, Method extends keyof Controller> = Controller[Method] extends (...args: never[]) => infer Result
  ? Json<Awaited<Result>>
  : never

export type Me = Answer<AuthController, 'me'>

export type ServiceList = Answer<ServicesController, 'list'>
export type Service = Answer<ServicesController, 'find'>
export type Environment = Answer<ServicesController, 'addEnvironment'>
export type ServiceHealth = Answer<ServicesController, 'health'>
export type CredentialList = Answer<CredentialsController, 'list'>
export type Credential = CredentialList['credentials'][number]
export type NewCredential = Answer<CredentialsController, 'create'>

export type MemberList = Answer<MembersController, 'list'>
export type Member = MemberList['members'][number]
export type InviteList = Answer<InvitesController, 'list'>
export type Invite = InviteList['invites'][number]
export type NewInvite = Answer<InvitesController, 'create'>
export type NewPasswordReset = Answer<PasswordResetsController, 'issue'>

export type IncidentList = Answer<IncidentsController, 'list'>
export type Incident = Answer<IncidentsController, 'create'>
export type IncidentDetail = Answer<IncidentsController, 'find'>
export type Timeline = Answer<IncidentsController, 'timeline'>
export type TimelineEntry = Timeline['entries'][number]
export type Comment = Answer<IncidentsController, 'comment'>

export type Investigation = Answer<InvestigationsController, 'find'>
export type Steps = Answer<InvestigationsController, 'steps'>
export type Report = Answer<InvestigationsController, 'report'>
export type Hypothesis = Report['hypotheses'][number]
export type Evidence = Answer<InvestigationsController, 'evidence'>
export type Review = Answer<InvestigationsController, 'review'>

import { Body, Controller, Get, Param, Patch, Post, Query, Req } from '@nestjs/common'
import { Access, type SessionRequest } from '../auth/access.guard.js'
import { ApiError } from '../http/api-error.js'
import { invalidField, readBody, readId, readName, readText } from '../http/input.js'
import { readPage } from '../http/page.js'
import { toMilliseconds } from '../ingestion/records.js'
import { MAX_COMMENT } from './comments.js'
import { MAX_TITLE, SEVERITIES, STATUSES } from './incidents.js'
import { IncidentsService } from './incidents.service.js'

@Controller('v1/incidents')
export class IncidentsController {
  constructor(private readonly incidents: IncidentsService) {}

  @Post()
  @Access('engineer')
  create(@Req() { session }: SessionRequest, @Body() body: unknown) {
    const fields = readBody(body, ['environmentId', 'title', 'severity', 'from', 'to'])
    return this.incidents.create(session.organizationId!, session.userId, {
      environmentId: readId(fields.environmentId, 'environmentId'),
      title: readName(fields.title, 'title', MAX_TITLE),
      severity: readChoice(fields.severity, 'severity', SEVERITIES),
      from: readTime(fields.from, 'from'),
      to: readTime(fields.to, 'to'),
    })
  }

  @Get()
  @Access('viewer')
  list(@Req() { session }: SessionRequest, @Query() query: Record<string, unknown>) {
    const filter = {
      status: query.status === undefined ? undefined : readChoice(query.status, 'status', STATUSES),
      serviceId: query.serviceId === undefined ? undefined : readId(query.serviceId, 'serviceId'),
    }
    return this.incidents.list(session.organizationId!, filter, readPage(query))
  }

  @Get(':id')
  @Access('viewer')
  find(@Req() { session }: SessionRequest, @Param('id') id: string) {
    return this.incidents.find(session.organizationId!, readId(id, 'id'))
  }

  @Patch(':id')
  @Access('engineer')
  change(@Req() { session }: SessionRequest, @Param('id') id: string, @Body() body: unknown) {
    const incidentId = readId(id, 'id')
    const { title, severity, status } = readBody(body, ['title', 'severity', 'status'])
    if (title === undefined && severity === undefined && status === undefined) {
      throw new ApiError(400, 'invalid_request', 'The body must have at least one of these fields: title, severity, status')
    }
    return this.incidents.change(session.organizationId!, session.userId, incidentId, {
      title: title === undefined ? undefined : readName(title, 'title', MAX_TITLE),
      severity: severity === undefined ? undefined : readChoice(severity, 'severity', SEVERITIES),
      status: status === undefined ? undefined : readChoice(status, 'status', STATUSES),
    })
  }

  @Get(':id/timeline')
  @Access('viewer')
  timeline(@Req() { session }: SessionRequest, @Param('id') id: string, @Query() query: Record<string, unknown>) {
    return this.incidents.timeline(session.organizationId!, readId(id, 'id'), readPage(query))
  }

  @Post(':id/comments')
  @Access('engineer')
  comment(@Req() { session }: SessionRequest, @Param('id') id: string, @Body() body: unknown) {
    const incidentId = readId(id, 'id')
    const text = readText(readBody(body, ['body']).body, 'body', MAX_COMMENT)
    return this.incidents.comment(session.organizationId!, session.userId, incidentId, text)
  }
}

function readChoice<Choice extends string>(value: unknown, field: string, choices: readonly Choice[]): Choice {
  const choice = choices.find((known) => known === value)
  if (choice === undefined) throw invalidField(field, `must be one of ${choices.join(', ')}`)
  return choice
}

function readTime(value: unknown, field: string): Date {
  const time = typeof value === 'string' ? toMilliseconds(value) : null
  if (time === null) {
    throw invalidField(field, 'must be a time with a zone, such as 2026-12-29T10:00:00Z or 2026-12-29T12:00:00+02:00')
  }
  return new Date(time)
}

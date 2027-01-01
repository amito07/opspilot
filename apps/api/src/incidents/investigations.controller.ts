import type { ServerResponse } from 'node:http'
import { Body, Controller, Get, Headers, HttpCode, Param, Post, Req, Res } from '@nestjs/common'
import { Access, type SessionRequest } from '../auth/access.guard.js'
import { ApiError } from '../http/api-error.js'
import { invalidField, readBody, readChoice, readId, readText } from '../http/input.js'
import { type FollowUp, MAX_FOLLOW_UP_NOTE } from './incidents.js'
import { InvestigationsService } from './investigations.service.js'
import { DECISIONS, MAX_NOTE } from './reviews.js'

// The same rule as in 0012_investigation_access.sql.
const IDEMPOTENCY_KEY = /^[!-~]{1,200}$/

@Controller('v1')
export class InvestigationsController {
  constructor(private readonly investigations: InvestigationsService) {}

  @Post('incidents/:id/investigations')
  @Access('engineer')
  async start(
    @Req() { session }: SessionRequest,
    @Param('id') id: string,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const incidentId = readId(id, 'id')
    const idempotencyKey = readIdempotencyKey(key)
    const followUp = readFollowUp(body)
    const { investigation, isNew } = await this.investigations.start(
      session.organizationId!,
      session.userId,
      incidentId,
      idempotencyKey,
      followUp,
    )
    if (!isNew) response.statusCode = 200
    return investigation
  }

  @Get('investigations/:id')
  @Access('viewer')
  find(@Req() { session }: SessionRequest, @Param('id') id: string) {
    return this.investigations.find(session.organizationId!, readId(id, 'id'))
  }

  @Post('investigations/:id/cancel')
  @Access('engineer')
  @HttpCode(200)
  cancel(@Req() { session }: SessionRequest, @Param('id') id: string, @Body() body: unknown) {
    const investigationId = readId(id, 'id')
    readBody(body, [])
    return this.investigations.cancel(session.organizationId!, session.userId, investigationId)
  }

  @Get('investigations/:id/report')
  @Access('viewer')
  report(@Req() { session }: SessionRequest, @Param('id') id: string) {
    return this.investigations.report(session.organizationId!, readId(id, 'id'))
  }

  @Get('investigations/:id/steps')
  @Access('viewer')
  steps(@Req() { session }: SessionRequest, @Param('id') id: string) {
    return this.investigations.steps(session.organizationId!, readId(id, 'id'))
  }

  @Get('investigations/:id/evidence/:evidenceId')
  @Access('viewer')
  evidence(@Req() { session }: SessionRequest, @Param('id') id: string, @Param('evidenceId') evidenceId: string) {
    return this.investigations.evidence(
      session.organizationId!,
      readId(id, 'id'),
      readId(evidenceId, 'evidenceId'),
    )
  }

  @Post('hypotheses/:id/reviews')
  @Access('engineer')
  review(@Req() { session }: SessionRequest, @Param('id') id: string, @Body() body: unknown) {
    const hypothesisId = readId(id, 'id')
    const { decision, note } = readBody(body, ['decision', 'note'])
    return this.investigations.review(session.organizationId!, session.userId, hypothesisId, {
      decision: readChoice(decision, 'decision', DECISIONS),
      // Null too, because that is how a review without a note is returned.
      note: note === undefined || note === null ? null : readText(note, 'note', MAX_NOTE),
    })
  }
}

/** Null counts as left out, because that is how an investigation without them is returned. */
function readFollowUp(body: unknown): FollowUp | null {
  const { parentInvestigationId, note } = readBody(body, ['parentInvestigationId', 'note'])
  const text = note === undefined || note === null ? null : readText(note, 'note', MAX_FOLLOW_UP_NOTE)
  if (parentInvestigationId !== undefined && parentInvestigationId !== null) {
    return { parentId: readId(parentInvestigationId, 'parentInvestigationId'), note: text }
  }
  if (text !== null) throw invalidField('note', 'needs a parentInvestigationId')
  return null
}

/** Two header lines arrive as one text with a comma and a space between them, so they are refused too. */
function readIdempotencyKey(value: unknown): string {
  if (typeof value === 'string' && IDEMPOTENCY_KEY.test(value)) return value
  const message = 'The Idempotency-Key header must have 1 to 200 visible ASCII characters without spaces'
  throw new ApiError(400, 'idempotency_key_required', message)
}

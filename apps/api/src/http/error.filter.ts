import type { ServerResponse } from 'node:http'
import { type ArgumentsHost, Catch, HttpException, Logger } from '@nestjs/common'
import { BaseExceptionFilter } from '@nestjs/core'
import { errorCode } from '../database/database.module.js'
import { ApiError } from './api-error.js'

// NestJS and the body parser put parts of the URL or body in their messages, so only the status is used.
const KNOWN_STATUSES = new Map([
  [400, new ApiError(400, 'invalid_body', 'The request is not valid JSON or could not be read')],
  [404, new ApiError(404, 'not_found', 'Not found')],
  [413, new ApiError(413, 'body_too_large', 'The request body is larger than 1 MB')],
  [415, new ApiError(415, 'unsupported_media_type', 'The content type or encoding is not supported')],
])
const INTERNAL_ERROR = new ApiError(500, 'internal_error', 'Something went wrong')

@Catch()
export class ErrorFilter extends BaseExceptionFilter {
  private readonly errors = new Logger(ErrorFilter.name)

  override catch(exception: unknown, host: ArgumentsHost): void {
    const error = this.toSafeError(exception, host)
    if (error instanceof ApiError && error.retryAfter !== undefined) {
      host.switchToHttp().getResponse<ServerResponse>().setHeader('Retry-After', error.retryAfter)
    }
    super.catch(error, host)
  }

  private toSafeError(exception: unknown, host: ArgumentsHost): HttpException {
    if (exception instanceof HttpException) {
      if (isOurs(exception)) return exception
      const known = KNOWN_STATUSES.get(exception.getStatus())
      if (known) return known
    }
    const { method, route } = host.switchToHttp().getRequest<{ method: string; route?: { path: string } }>()
    // The route pattern, because the real URL can contain secrets.
    this.errors.error(`Unexpected error ${errorCode(exception)} at ${method} ${route?.path ?? '(no route)'}`)
    return INTERNAL_ERROR
  }
}

/** Whether our own code wrote the body. The built-in ones are a text, or carry a `statusCode`. */
function isOurs(exception: HttpException): boolean {
  const body = exception.getResponse()
  return typeof body === 'object' && !('statusCode' in body)
}

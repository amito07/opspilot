import { HttpException } from '@nestjs/common'

/** An error the client gets as written, so its text must never contain input. */
export class ApiError extends HttpException {
  /** `retryAfter` is in seconds, for the header of that name. */
  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
    readonly retryAfter?: number,
  ) {
    super({ error: { code, message, details } }, status)
    // Otherwise it is only the name of the class. The operator command prints it.
    this.message = message
  }
}

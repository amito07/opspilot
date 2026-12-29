import type { ServerResponse } from 'node:http'
import type { NestExpressApplication } from '@nestjs/platform-express'

const MAX_BODY_BYTES = 1_048_576

/** Settings that can only be made on an app created with `bodyParser: false`. Used by `main.ts` and the tests. */
export function configureApp(app: NestExpressApplication): void {
  // First, so that it also covers the errors of the body parser. Answers can hold personal or customer data.
  app.use((_request: unknown, response: ServerResponse, next: () => void) => {
    response.setHeader('Cache-Control', 'no-store')
    next()
  })
  app.useBodyParser('json', { limit: MAX_BODY_BYTES })
}

import type { NestExpressApplication } from '@nestjs/platform-express'

const MAX_BODY_BYTES = 1_048_576

/** Settings that can only be made on an app created with `bodyParser: false`. Used by `main.ts` and the tests. */
export function configureApp(app: NestExpressApplication): void {
  app.useBodyParser('json', { limit: MAX_BODY_BYTES })
}

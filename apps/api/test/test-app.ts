import { format } from 'node:util'
import { ConsoleLogger, type Type } from '@nestjs/common'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { vi } from 'vitest'
import { AppModule } from '../src/app.module.js'
import { testUrls } from './test-database.js'

/** The real app, logging everything. `prepare` runs before it starts. */
export async function startApp(
  prepare: (app: NestExpressApplication) => void,
  controllers: Type<unknown>[] = [],
): Promise<{ app: NestExpressApplication; http: ReturnType<typeof request> }> {
  const module = await Test.createTestingModule({
    imports: [AppModule.register({ port: 0, databaseUrl: testUrls.api })],
    controllers,
  }).compile()
  const app = module.createNestApplication<NestExpressApplication>({
    logger: new ConsoleLogger(),
    bodyParser: false, // as in main.ts
  })
  prepare(app)
  await app.init()
  return { app, http: request(app.getHttpServer()) }
}

/** Collects everything the app prints. Undo it with `vi.restoreAllMocks()`. */
export function captureOutput(): { text: () => string } {
  const chunks: string[] = []
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk))
      return true
    })
  }
  // Vitest replaces the console with one that does not write to those streams.
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...values: unknown[]) => {
      chunks.push(format(...values))
    })
  }
  return { text: () => chunks.join('\n') }
}

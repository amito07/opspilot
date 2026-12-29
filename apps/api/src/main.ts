import 'reflect-metadata'
import { NestFactory } from '@nestjs/core'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { AppModule } from './app.module.js'
import { type AppConfig, loadConfig } from './config.js'
import { configureApp } from './http/configure-app.js'

function readConfig(): AppConfig {
  try {
    return loadConfig(process.env)
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid configuration')
    process.exit(1)
  }
}

const config = readConfig()
const app = await NestFactory.create<NestExpressApplication>(AppModule.register(config), {
  // configureApp registers the only parser. The default ones also accept forms.
  bodyParser: false,
})
configureApp(app)
app.enableShutdownHooks()
await app.listen(config.port, '0.0.0.0')

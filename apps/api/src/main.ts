import 'reflect-metadata'
import { NestFactory } from '@nestjs/core'
import { AppModule } from './app.module.js'
import { type AppConfig, loadConfig } from './config.js'

function readConfig(): AppConfig {
  try {
    return loadConfig(process.env)
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid configuration')
    process.exit(1)
  }
}

const config = readConfig()
const app = await NestFactory.create(AppModule.register(config))
app.enableShutdownHooks()
await app.listen(config.port, '0.0.0.0')

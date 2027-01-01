import { resolve } from 'node:path'
import type { NextConfig } from 'next'

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: resolve(import.meta.dirname, '../..'),
  poweredByHeader: false,
  // The image has no sources of the API, which the types come from. `pnpm check` checks them.
  typescript: { ignoreBuildErrors: true },
}

export default config

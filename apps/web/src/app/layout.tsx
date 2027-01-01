import type { Metadata } from 'next'
import { connection } from 'next/server'
import type { ReactNode } from 'react'
import './globals.css'

export const metadata: Metadata = { title: { default: 'OpsPilot', template: '%s · OpsPilot' } }

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Each page is made for its request, because its scripts carry the nonce of that request's security policy.
  await connection()
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}

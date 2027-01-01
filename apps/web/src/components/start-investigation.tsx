'use client'

import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { ApiFailure, request } from '@/lib/api'
import { investigationPath, newKey } from '@/lib/investigations'
import type { Investigation } from '@/lib/types'
import { useSubmit } from '@/lib/use-submit'
import { Form } from './form'

/** Starts an investigation and opens it. `outdated` is called if the incident was closed in the meantime. */
export function StartInvestigation({ incidentId, outdated }: { incidentId: string; outdated: () => void }) {
  const router = useRouter()
  // One for this button: a click after a lost answer means the same investigation.
  const [idempotencyKey] = useState(newKey)
  const form = useSubmit(
    async () => {
      try {
        return await request<Investigation>('POST', `incidents/${incidentId}/investigations`, {}, { idempotencyKey })
      } catch (failure) {
        if (!(failure instanceof ApiFailure) || failure.code !== 'incident_closed') throw failure
        return null
      }
    },
    (investigation) => {
      if (!investigation) return outdated()
      router.push(investigationPath(incidentId, investigation.id))
      return 'leaving'
    },
  )
  return (
    <Form form={form} button="Investigate">
      <p className="soft">An AI model looks at the logs, metrics and deployments of that time. This takes about a minute.</p>
    </Form>
  )
}

'use client'

import { type ReactNode, useEffect } from 'react'

/** The heading of a page, which also names the browser's tab. `actions` stand next to it. */
export function Heading({ title, children, actions }: { title: string; children?: ReactNode; actions?: ReactNode }) {
  useEffect(() => {
    document.title = `${title} · OpsPilot`
  }, [title])
  return (
    <div className="heading">
      <h1>{children ?? title}</h1>
      {actions && <div className="actions">{actions}</div>}
    </div>
  )
}

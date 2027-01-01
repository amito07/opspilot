import { type ApiFailure, explain } from '@/lib/api'

/** Stands in for what is not there yet, or cannot be loaded. */
export function Loading({ failure }: { failure: ApiFailure | undefined }) {
  return failure ? <p role="alert">{explain(failure)}</p> : <p className="soft">Loading…</p>
}

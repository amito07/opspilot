import { formatUtc } from '@/lib/time'

export function Time({ at }: { at: string }) {
  return <time dateTime={at}>{formatUtc(at)}</time>
}

import type { ApiFailure } from '@/lib/api'
import { Loading } from './loading'

/** What stands below a list that is loaded part by part. */
export function LoadMore({
  loadMore,
  isLoadingMore,
  failure,
}: {
  loadMore: (() => void) | undefined
  isLoadingMore: boolean
  failure: ApiFailure | undefined
}) {
  if (!loadMore) return null
  return (
    <>
      {failure && <Loading failure={failure} />}
      <button type="button" aria-disabled={isLoadingMore} onClick={() => !isLoadingMore && loadMore()}>
        Load more
      </button>
    </>
  )
}

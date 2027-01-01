/** What a page says that was opened without a link that works. */
export function DeadLink({ isMissing = false }: { isMissing?: boolean }) {
  return (
    <p role="alert">
      {isMissing
        ? 'A part of the link is missing. Open the whole link again, as you got it.'
        : 'This link is not valid, or no longer works. Ask an admin for a new one.'}
    </p>
  )
}

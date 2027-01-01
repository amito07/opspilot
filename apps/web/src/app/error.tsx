'use client'

export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main className="narrow">
      <h1>Something went wrong</h1>
      <p>This page could not be shown. Nothing that was saved is lost.</p>
      <button type="button" onClick={reset}>
        Try again
      </button>
    </main>
  )
}

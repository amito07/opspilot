import Link from 'next/link'

// Also because the built-in page has styles that the security policy refuses.
export default function NotFound() {
  return (
    <main className="narrow">
      <h1>Page not found</h1>
      <p>
        <Link href="/incidents">Go to the incidents</Link>
      </p>
    </main>
  )
}

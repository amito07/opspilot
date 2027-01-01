import { useEffect, useState } from 'react'

/**
 * The secret part of an invite or reset link. It stands after the #, which browsers never send. It is removed from
 * the address at once, so that it does not stay in the history or in a screenshot. Undefined until the page has
 * looked, and null if there is none.
 */
export function useLinkToken(): string | null | undefined {
  const [token, setToken] = useState<string | null>()
  useEffect(() => {
    const take = () => {
      const found = window.location.hash.slice(1)
      if (found) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
      setToken((earlier) => found || earlier || null)
    }
    // Later, because the page must first appear as the server made it.
    const timer = setTimeout(take)
    // Another link of the same kind, opened in this tab, changes only this part and loads nothing.
    window.addEventListener('hashchange', take)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('hashchange', take)
    }
  }, [])
  return token
}

'use client'

import { usePathname, useRouter } from 'next/navigation'
import { createContext, type ReactNode, use, useCallback, useEffect, useRef, useState } from 'react'
import { SWRConfig } from 'swr'
import { flushSync } from 'react-dom'
import { ApiFailure, explain, request, sessionRefusals, showOrganization } from './api'
import { loginPath } from './next-path'
import type { Me, Role } from './types'

// As in the API, which decides. This only hides what would be refused.
const ROLES: Role[] = ['viewer', 'engineer', 'admin']

const NO_NOTICE = { text: '', isNew: false }

interface SessionValue {
  me: Me
  /** Whether the role in the active organization allows what this role does. */
  can: (role: Role) => boolean
  switchTo: (organizationId: string) => Promise<void>
  signOut: () => Promise<void>
  /** Shows a message at the top of the page, which is also read out. */
  announce: (text: string) => void
  /** Reads again who is signed in, for example after a change of a name. */
  refresh: () => Promise<void>
}

const SessionContext = createContext<SessionValue | null>(null)

export function useSession(): SessionValue {
  const value = use(SessionContext)
  if (!value) throw new Error('useSession needs a SessionProvider')
  return value
}

/** Knows who is signed in. Shows nothing of a person or an organization that is no longer the current one. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const router = useRouter()
  const pathname = usePathname()
  const [me, setMe] = useState<Me | null>(null)
  const [failure, setFailure] = useState<ApiFailure | null>(null)
  const [notice, setNotice] = useState(NO_NOTICE)
  const [shownOn, setShownOn] = useState(pathname)
  const current = useRef<Me | null>(null)
  const lastLoad = useRef(0)
  const hasEnded = useRef(false)

  const announce = useCallback((text: string) => setNotice({ text, isNew: true }), [])

  const end = useCallback(
    (path: string) => {
      hasEnded.current = true
      lastLoad.current++
      current.current = null
      showOrganization(null)
      setMe(null)
      setFailure(null)
      router.replace(path)
    },
    [router],
  )
  const endHere = useCallback(() => {
    // Of several requests that are refused together, the first knows where the person was.
    if (hasEnded.current) return
    const { pathname, search } = window.location
    end(loginPath(pathname + search, current.current !== null))
  }, [end])

  const refresh = useCallback(async () => {
    const load = ++lastLoad.current
    try {
      const next = await request<Me>('GET', 'auth/me')
      // A later one is on its way, or the session has ended.
      if (load !== lastLoad.current) return
      const change = current.current && describeChange(current.current, next)
      if (change) announce(change)
      current.current = next
      // At once, so that nobody can click on the old page after this.
      showOrganization(next.activeOrganization?.id ?? null)
      flushSync(() => setMe(next))
      setFailure(null)
    } catch (error) {
      if (!(error instanceof ApiFailure)) throw error
      if (load !== lastLoad.current) return
      if (error.code === 'not_signed_in') endHere()
      // With a page on the screen, a lost connection is no reason to take it away.
      else if (!current.current) setFailure(error)
    }
  }, [announce, endHere])

  useEffect(() => {
    hasEnded.current = false
    const check = () => void refresh()
    const checkIfVisible = () => document.visibilityState === 'visible' && check()
    check()
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', checkIfVisible)
    sessionRefusals.addEventListener('not_signed_in', endHere)
    sessionRefusals.addEventListener('no_active_organization', check)
    sessionRefusals.addEventListener('organization_changed', check)
    sessionRefusals.addEventListener('forbidden', check)
    return () => {
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', checkIfVisible)
      sessionRefusals.removeEventListener('not_signed_in', endHere)
      sessionRefusals.removeEventListener('no_active_organization', check)
      sessionRefusals.removeEventListener('organization_changed', check)
      sessionRefusals.removeEventListener('forbidden', check)
    }
  }, [refresh, endHere])

  // A message outlives one change of the page, because that change may come with it.
  if (pathname !== shownOn) {
    setShownOn(pathname)
    setNotice(notice.isNew ? { ...notice, isNew: false } : NO_NOTICE)
  }

  async function switchTo(organizationId: string): Promise<void> {
    try {
      await request('POST', 'auth/active-organization', { organizationId })
    } catch (error) {
      if (!(error instanceof ApiFailure)) throw error
      announce(explain(error))
    }
    await refresh()
    // What was open belongs to the other organization.
    if (current.current?.activeOrganization?.id === organizationId) router.push('/incidents')
  }

  async function signOut(): Promise<void> {
    try {
      await request('POST', 'auth/logout')
    } catch (error) {
      if (!(error instanceof ApiFailure)) throw error
      if (error.code !== 'not_signed_in') return announce(`You are still signed in. ${explain(error)}`)
    }
    end('/login')
  }

  const role = me?.activeOrganization?.role
  const can = (needed: Role) => role != null && ROLES.indexOf(role) >= ROLES.indexOf(needed)
  return (
    <>
      <div role="status" className="notice">
        {notice.text && (
          <p>
            <span>{notice.text}</span>
            <button type="button" className="quiet" onClick={() => setNotice(NO_NOTICE)}>
              Dismiss
            </button>
          </p>
        )}
      </div>
      {me ? (
        // With another key, everything below starts again: the open forms, and with the new map all loaded data.
        <SWRConfig key={identityOf(me)} value={{ provider: () => new Map() }}>
          <SessionContext value={{ me, can, switchTo, signOut, announce, refresh }}>{children}</SessionContext>
        </SWRConfig>
      ) : failure ? (
        <main className="narrow">
          <h1>OpsPilot</h1>
          <p role="alert">{explain(failure)}</p>
          <button type="button" onClick={() => void refresh()}>
            Try again
          </button>
        </main>
      ) : (
        <main className="narrow">
          <p>Loading…</p>
        </main>
      )}
    </>
  )
}

function identityOf({ user, activeOrganization }: Me): string {
  return `${user.id} ${activeOrganization?.id ?? ''}`
}

function describeChange(before: Me, after: Me): string | null {
  if (before.user.id !== after.user.id) return `You are now signed in as ${after.user.email}.`
  if (before.activeOrganization?.id === after.activeOrganization?.id) return null
  return after.activeOrganization
    ? `You are now working in ${after.activeOrganization.name}.`
    : 'You are no longer in that organization.'
}

'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import type { ReactNode } from 'react'
import { useSession } from '@/lib/session'

/** The bar at the top, with the page below it. */
export function Frame({ children }: { children: ReactNode }) {
  const { me, can, switchTo, signOut } = useSession()
  const pathname = usePathname()
  const { activeOrganization, organizations } = me
  const links = [
    { href: '/incidents', text: 'Incidents', isShown: activeOrganization !== null },
    { href: '/services', text: 'Services', isShown: activeOrganization !== null },
    { href: '/members', text: 'Members', isShown: can('admin') },
  ].filter(({ isShown }) => isShown)
  // These work without an organization.
  const needsOrganization = pathname !== '/account'

  return (
    <>
      <a href="#content" className="skip">
        Skip to the content
      </a>
      <header className="bar">
        <span className="brand">OpsPilot</span>
        <nav aria-label="Main">
          {links.map(({ href, text }) => (
            <Link key={href} href={href} aria-current={pathname.startsWith(href) ? 'page' : undefined}>
              {text}
            </Link>
          ))}
        </nav>
        <div className="person">
          {organizations.length > 0 && (
            <label>
              <span className="unseen">Organization</span>
              <select value={activeOrganization?.id ?? ''} onChange={(event) => void switchTo(event.target.value)}>
                {!activeOrganization && <option value="">Choose…</option>}
                {organizations.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Link href="/account" aria-current={pathname === '/account' ? 'page' : undefined}>
            {me.user.name}
          </Link>
          <button type="button" onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </header>
      <main id="content" tabIndex={-1}>
        {activeOrganization || !needsOrganization ? (
          children
        ) : organizations.length > 0 ? (
          <p>Choose an organization at the top of the page to go on.</p>
        ) : (
          <p>You are not in an organization. Ask an admin of yours to invite {me.user.email}.</p>
        )}
      </main>
    </>
  )
}

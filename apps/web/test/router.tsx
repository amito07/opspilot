import { type AnchorHTMLAttributes, createElement, useSyncExternalStore } from 'react'

/** Stands in for the router of Next.js. It changes the address, and the page under test stays. */
let params: Record<string, string> = {}
const listeners = new Set<() => void>()
const go = (path: string) => {
  window.history.pushState(null, '', path)
  for (const listener of listeners) listener()
}
const routerMethods = { push: go, replace: go, refresh: () => {} }

export const router = {
  go,
  setParams: (values: Record<string, string>) => (params = values),
  reset: () => {
    params = {}
    window.history.replaceState(null, '', '/')
  },
  /** The path and query. */
  get path() {
    return window.location.pathname + window.location.search
  },
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const navigation = {
  useRouter: () => routerMethods,
  useParams: () => params,
  usePathname: () => useSyncExternalStore(subscribe, () => window.location.pathname, () => window.location.pathname),
  useSearchParams: () => new URLSearchParams(useSyncExternalStore(subscribe, () => window.location.search, () => window.location.search)),
}

export const link = {
  default: ({ href, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement>) =>
    createElement('a', {
      href,
      ...rest,
      onClick: (event: MouseEvent) => {
        event.preventDefault()
        go(href!)
      },
    }),
}

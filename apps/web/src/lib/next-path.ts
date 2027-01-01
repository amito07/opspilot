const HOME = '/incidents'
const BASE = 'http://opspilot.invalid'
// The login would only lead back here, and the API has no pages.
const NO_PAGE = /^\/(login|v1)(\/|$)/

/** Where to go after the login: a page of this site, whatever somebody has put into the link. */
export function safeNext(value: string | null): string {
  if (!value?.startsWith('/')) return HOME
  const url = URL.parse(value, BASE)
  if (url?.origin !== BASE || NO_PAGE.test(url.pathname) || url.pathname.startsWith('//')) return HOME
  return url.pathname + url.search
}

/** `hasEnded` if somebody was signed in until now, which the login page then says. */
export function loginPath(next: string, hasEnded: boolean): string {
  return `/login?next=${encodeURIComponent(next)}${hasEnded ? '&ended=1' : ''}`
}

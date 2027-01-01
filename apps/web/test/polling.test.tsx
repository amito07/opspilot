import { act, render, screen } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { SessionProvider } from '@/lib/session'
import { usePolling } from '@/lib/api'
import { broken, fakeApi, type Handler, json, me, refuse } from './fake-api'
import { router } from './router'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

interface Thing {
  n: number
  over?: boolean
}
const isOver = ({ over }: Thing) => over === true

function Shown() {
  const { data, failure } = usePolling<Thing>('thing', isOver)
  return (
    <p>
      {data ? `n=${data.n}` : 'nothing'} {failure ? 'failed' : 'fine'}
    </p>
  )
}

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

async function open(thing: Handler) {
  const api = fakeApi({ 'GET /v1/auth/me': () => json(me()), 'GET /v1/thing': thing })
  render(
    <SessionProvider>
      <Shown />
    </SessionProvider>,
  )
  await pass(10)
  return { ...api, asked: () => api.sent('GET', '/v1/thing').length }
}

test('asks every two seconds until it is over', async () => {
  let n = 0
  const { asked } = await open(() => json({ n: ++n, over: n === 3 }))
  expect(screen.getByText('n=1 fine')).toBeTruthy()
  await pass(1900)
  expect(asked()).toBe(1)
  await pass(200)
  expect(screen.getByText('n=2 fine')).toBeTruthy()
  await pass(2100)
  expect(screen.getByText('n=3 fine')).toBeTruthy()
  await pass(20_000)
  expect(asked()).toBe(3)
})

test('goes on after failed requests, and keeps what it has', async () => {
  let n = 0
  const api = await open(() => json({ n: ++n }))
  const good = api.routes['GET /v1/thing']!
  api.routes['GET /v1/thing'] = broken
  await pass(2100)
  expect(screen.getByText('n=1 failed')).toBeTruthy()
  await pass(6000)
  expect(api.asked()).toBeGreaterThanOrEqual(4)
  api.routes['GET /v1/thing'] = good
  await pass(2100)
  expect(screen.getByText('n=2 fine')).toBeTruthy()
  await pass(2100)
  expect(screen.getByText('n=3 fine')).toBeTruthy()
})

test('does not ask again for what does not exist', async () => {
  const { asked } = await open(() => refuse(404, 'not_found'))
  await pass(10_000)
  expect(asked()).toBe(1)
})

test('rests in a hidden tab, and goes on when it is seen again', async () => {
  let n = 0
  const { asked } = await open(() => json({ n: ++n }))
  const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  await pass(10_000)
  expect(asked()).toBe(1)
  state.mockReturnValue('visible')
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
  await pass(100)
  expect(asked()).toBe(2)
})

test('ends with the session', async () => {
  const api = await open(() => json({ n: 1 }))
  api.routes['GET /v1/thing'] = () => refuse(401, 'not_signed_in')
  await pass(2100)
  expect(router.path).toMatch(/^\/login/)
  const before = api.asked()
  await pass(10_000)
  expect(api.asked()).toBe(before)
})

test('another part of the page that changes does not delay it', async () => {
  const api = fakeApi({ 'GET /v1/auth/me': () => json(me()), 'GET /v1/thing': () => json({ n: 1 }) })
  const isOver = () => false
  function Busy() {
    const [ticks, setTicks] = useState(0)
    useEffect(() => {
      const timer = setInterval(() => setTicks((earlier) => earlier + 1), 1500)
      return () => clearInterval(timer)
    }, [])
    usePolling('thing', isOver)
    return <p>{ticks}</p>
  }
  render(
    <SessionProvider>
      <Busy />
    </SessionProvider>,
  )
  // In small steps, because the page is drawn again only after each.
  for (let ms = 0; ms < 10_100; ms += 100) await pass(100)
  expect(api.sent('GET', '/v1/thing').length).toBeGreaterThanOrEqual(5)
})

test('goes on when something that was over goes on', async () => {
  let n = 0
  const over = [false, true, false, false, true]
  const { asked } = await open(() => json({ n: n + 1, over: over[n++] }))
  await pass(2100)
  expect(screen.getByText('n=2 fine')).toBeTruthy()
  await pass(10_000)
  expect(asked()).toBe(2)
  act(() => void window.dispatchEvent(new Event('focus')))
  await pass(100)
  expect(screen.getByText('n=3 fine')).toBeTruthy()
  for (let ms = 0; ms < 10_000; ms += 100) await pass(100)
  expect(screen.getByText('n=5 fine')).toBeTruthy()
  expect(asked()).toBe(5)
})

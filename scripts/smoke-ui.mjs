// Uses the web app on the running stack as people do, in two browsers at the same time. Start the stack first with
// `pnpm stack:up`, and download the browsers once with `pnpm exec playwright install chromium firefox`.
// With UI_SCREENSHOTS=<folder>, it keeps a picture of every page. They show test data only.
import { AxeBuilder } from '@axe-core/playwright'
import { chromium, firefox } from '@playwright/test'
import { join } from 'node:path'
import { SCENARIOS } from '../simulator/index.mjs'
import { loadScenario } from '../simulator/load.mjs'
import {
  check,
  checkForLeaks,
  createOrganization,
  KEY,
  newPassword,
  newPerson,
  operator,
  readClock,
  readLogs,
  readWebOrigin,
  run,
  SafeError,
  secret,
  secrets,
  send,
  TOKEN,
} from './stack.mjs'

const BROWSERS = { Chromium: chromium, Firefox: firefox }
const STEP_MS = 10_000
// Both browsers share one AI engine, which works on one investigation at a time.
const INVESTIGATION_MS = 150_000
const WIDE = { width: 1200, height: 900 }
const NARROW = { width: 360, height: 740 }
const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']
const HTML = '<img src=x onerror="document.title=1"> ' + 'long'.repeat(25)

let started

async function main(toRemove) {
  started = await readClock()
  const origin = await readWebOrigin()
  const results = await Promise.allSettled(
    Object.entries(BROWSERS).map(([name, type]) => useBrowser(name, type, origin, toRemove)),
  )
  const failed = results.find(({ status }) => status === 'rejected')
  if (failed) throw failed.reason
}

async function useBrowser(name, type, origin, toRemove) {
  const organization = `Smoke UI ${name}`
  const organizationId = await createOrganization(organization, toRemove)
  const admin = newPerson('admin')
  const viewer = newPerson('viewer')
  const token = secret('an invite token', await operator(['invite-admin', '--organization', organizationId, '--email', admin.email], TOKEN))

  const browser = await type.launch()
  // The name of the step that is going on, because an error of the browser can hold what was typed.
  let step = 'starting'
  try {
    const errors = []
    const open = async () => {
      const context = await browser.newContext({ baseURL: origin, viewport: WIDE, timezoneId: 'Asia/Kolkata' })
      context.setDefaultTimeout(STEP_MS)
      const page = await context.newPage()
      page.on('pageerror', () => errors.push(`an error in "${step}"`))
      // The refusals that this test causes are written there too.
      page.on('console', (message) => {
        if (message.type() === 'error' && !/the server responded with a status of 4\d\d/.test(message.text())) {
          errors.push(`a message in "${step}"`)
        }
      })
      return page
    }
    const problems = []
    /** Checks the page as it is now: accessibility, and whether it fits on a phone. */
    const inspect = async (page, what) => {
      const { violations } = await new AxeBuilder({ page }).withTags(WCAG).analyze()
      problems.push(...violations.map(({ id }) => `${what}: ${id}`))
      const shot = (size) =>
        process.env.UI_SCREENSHOTS &&
        page.screenshot({ path: join(process.env.UI_SCREENSHOTS, `${name}-${what}-${size}.png`.replaceAll(' ', '-')), fullPage: true })
      await shot('wide')
      await page.setViewportSize(NARROW)
      const isTooWide = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
      if (isTooWide) problems.push(`${what}: wider than a phone`)
      await shot('narrow')
      await page.setViewportSize(WIDE)
    }
    const does = async (what, work) => {
      step = what
      await work()
      check(`${name}: ${what}`, true)
    }

    const page = await open()
    const button = (text, on = page) => on.getByRole('button', { name: text, exact: true })
    const heading = (text, on = page) => on.getByRole('heading', { level: 1, name: text })
    const dialog = page.getByRole('dialog')

    await does('an admin opens an invite and creates an account', async () => {
      await page.goto(`/invite#${token}`)
      await page.getByLabel('Your name').fill(admin.name)
      await page.getByLabel('Password', { exact: true }).fill(admin.password)
      if (page.url().includes(token)) throw new SafeError('the token is still in the address')
      await inspect(page, 'invite')
      await button('Create account and join').click()
      await heading('Incidents').waitFor()
      await page.getByText('There are no incidents yet.').waitFor()
    })

    let key
    await does('the admin creates a service and a credential', async () => {
      await page.getByRole('link', { name: 'Services' }).click()
      await page.getByText('Create the first one').waitFor()
      await button('New service').click()
      await dialog.getByLabel('Name').fill('payment-service')
      await inspect(page, 'new service')
      await dialog.getByRole('button', { name: 'Create service' }).click()
      await heading('payment-service').waitFor()
      await button('New credential').click()
      await dialog.getByRole('button', { name: 'Create credential' }).click()
      const field = dialog.getByLabel('Key')
      key = secret('a key', await field.inputValue())
      if (!KEY.test(key)) throw new SafeError('the key has the wrong form')
      await inspect(page, 'new credential')
      // After a few times, browsers no longer ask the page.
      for (let presses = 0; presses < 5; presses++) await page.keyboard.press('Escape')
      await dialog.getByText('You have not copied it').waitFor()
      if ((await field.inputValue()) !== key) throw new SafeError('another key is shown')
      await dialog.getByRole('button', { name: 'Close without copying' }).click()
      await dialog.waitFor({ state: 'detached' })
      const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.body.innerHTML]))
      if (kept.includes(key)) throw new SafeError('the key is still in the page')
    })

    await does('the page shows what the service sent, and what was rejected', async () => {
      const timestamp = new Date().toISOString()
      const records = [
        { timestamp, severity: 'ERROR', message: 'planted by the smoke test' },
        { timestamp, severity: 'planted', message: 'planted by the smoke test' },
      ]
      const { status } = await send('logs', key, JSON.stringify({ records }))
      if (status !== 202) throw new SafeError(`the API answered ${status}`)
      await page.reload()
      await page.getByText('The severity is not one that OpsPilot knows.').waitFor()
      await page.getByText('Last contact', { exact: true }).locator('+ dd time').waitFor()
      await inspect(page, 'service')
    })

    await does('with the keyboard alone, signs out, signs in, creates an incident and comments on it', async () => {
      await tabTo(page, button('Sign out'))
      await page.keyboard.press('Enter')
      await heading('Sign in to OpsPilot').waitFor()
      await inspect(page, 'login')
      await tabTo(page, page.getByLabel('Email'))
      await page.keyboard.type(admin.email)
      await page.keyboard.press('Tab')
      await page.keyboard.type(admin.password)
      await page.keyboard.press('Enter')
      await heading('Incidents').waitFor()
      await tabTo(page, page.getByRole('link', { name: 'New incident' }))
      await page.keyboard.press('Enter')
      // The list has a field with the same label.
      await heading('New incident').waitFor()
      await tabTo(page, page.getByLabel('Service'))
      await page.keyboard.press('p')
      await tabTo(page, page.getByLabel('Title'))
      await page.keyboard.type(HTML)
      await tabTo(page, button('Last hour'))
      await page.keyboard.press('Enter')
      await inspect(page, 'new incident')
      await tabTo(page, button('Create incident'))
      await page.keyboard.press('Enter')
      await heading(/INC-001/).waitFor()
      await tabTo(page, page.getByLabel('Comment'))
      await page.keyboard.type('Looking at it')
      await tabTo(page, button('Add comment'))
      await page.keyboard.press('Enter')
      await page.getByText('Looking at it', { exact: true }).waitFor()
      if ((await page.locator('img').count()) > 0) throw new SafeError('the title became HTML')
    })

    await does('a slow double click changes the status once, and it is resolved, closed and reopened', async () => {
      await button('Mark as investigating').hover()
      await page.mouse.down({ clickCount: 1 })
      await page.mouse.up({ clickCount: 1 })
      await button('Mark as investigating').waitFor({ state: 'detached' })
      await page.mouse.down({ clickCount: 2 })
      await page.mouse.up({ clickCount: 2 })
      await page.getByText('changed the status from open to investigating').waitFor()
      for (const [text, next] of [['Resolve', 'Close'], ['Close', 'Reopen'], ['Reopen', 'Resolve']]) {
        await button(text).click()
        await button(next).waitFor()
      }
      await page.getByText('changed the status from closed to open').waitFor()
      await inspect(page, 'incident')
      await page.getByRole('link', { name: 'Incidents' }).click()
      await page.getByText('INC-001').waitFor()
      await inspect(page, 'incidents')
    })

    const { incidentId } = await loadScenario(SCENARIOS.find(({ id }) => id === 'INC-001'), organizationId)
    let investigation
    let isTest
    await does('with the keyboard alone, starts an investigation, follows it and accepts an explanation', async () => {
      await page.goto(`/incidents/${incidentId}`)
      await tabTo(page, button('Investigate'))
      await page.keyboard.press('Enter')
      await heading(/Investigation of INC-/).waitFor()
      investigation = page.url()
      await page.locator('.steps li').first().waitFor({ state: 'attached', timeout: INVESTIGATION_MS })
      // The fake model is done before anybody can look.
      const isWorking = (await button('Cancel the investigation').count()) > 0
      if (isWorking) await inspect(page, 'investigation')
      await page.getByRole('heading', { name: 'Summary' }).waitFor({ timeout: INVESTIGATION_MS })
      isTest = (await page.getByText('Test output.').count()) > 0
      if (!isWorking && !isTest) throw new SafeError('no step was shown before the end')

      const explanation = page.getByRole('article').first()
      if ((await explanation.count()) === 0) throw new SafeError('the model found no explanation, so try again')
      await tabTo(page, explanation.getByRole('link').first())
      await page.keyboard.press('Enter')
      await page.getByText('What was searched:').waitFor()
      const hasFocus = await page.evaluate(() => document.activeElement?.tagName === 'SUMMARY')
      if (!hasFocus) throw new SafeError('the focus did not move to the evidence')
      await tabTo(page, explanation.getByRole('button', { name: 'Accept' }), 'Shift+Tab')
      await page.keyboard.press('Enter')
      await tabTo(page, dialog.getByLabel('Note (optional)'))
      await page.keyboard.type('We will make it larger')
      await inspect(page, 'review')
      await tabTo(page, dialog.getByRole('button', { name: 'Accept' }))
      await page.keyboard.press('Enter')
      await dialog.waitFor({ state: 'detached' })
      await explanation.getByText('Accepted', { exact: true }).waitFor()
      await inspect(page, 'report')
      await page.reload()
      await explanation.getByText('We will make it larger').waitFor()
    })

    await does('follows up with a hint, and cancels it', async () => {
      await button('Follow up').click()
      await dialog.getByLabel('What should it look at? (optional)').fill('Look at the pool')
      await dialog.getByRole('button', { name: 'Start' }).click()
      await page.getByRole('link', { name: 'an earlier investigation' }).waitFor()
      await page.getByText('Look at the pool').waitFor()
      if (isTest) return page.getByRole('heading', { name: 'Summary' }).waitFor({ timeout: INVESTIGATION_MS })
      await button('Cancel the investigation').click()
      await dialog.getByRole('button', { name: 'Stop it' }).click()
      await page.getByText('Nothing of it was saved.').waitFor()
      await page.goto(`/incidents/${incidentId}`)
      await page.getByText('cancelled an investigation').waitFor()
      await inspect(page, 'investigated incident')
    })

    const other = await open()
    await does('a viewer joins with a link from the page, and can only read', async () => {
      await page.getByRole('link', { name: 'Members' }).click()
      await button('Invite somebody').click()
      await dialog.getByLabel('Email').fill(viewer.email)
      await dialog.getByLabel('Role').selectOption('viewer')
      await dialog.getByRole('button', { name: 'Create invite' }).click()
      const link = await dialog.getByLabel('Link').inputValue()
      secret('an invite token', link.split('#')[1])
      await page.keyboard.press('Escape')
      await dialog.getByRole('button', { name: 'Close without copying' }).click()
      await inspect(page, 'members')

      await other.goto(link)
      await other.getByLabel('Your name').fill(viewer.name)
      await other.getByLabel('Password', { exact: true }).fill(viewer.password)
      await button('Create account and join', other).click()
      await other.getByRole('link', { name: HTML }).click()
      await other.getByText('created the incident').waitFor()
      for (const text of ['Edit', 'Resolve', 'Add comment']) {
        if ((await button(text, other).count()) > 0) throw new SafeError(`the viewer sees ${text}`)
      }
      await other.goto(investigation)
      await other.getByText('We will make it larger').waitFor()
      for (const text of ['Accept', 'Reject', 'Mark as confirmed cause', 'Follow up']) {
        if ((await button(text, other).count()) > 0) throw new SafeError(`the viewer sees ${text}`)
      }
      await other.goto('/members')
      await other.getByText('Only admins can see this.').waitFor()
    })

    await does('a new password signs out the other browser, and works for the next login', async () => {
      await page.getByRole('link', { name: admin.name }).click()
      await inspect(page, 'account')
      const password = newPassword()
      const second = await open()
      // On a slow connection, the form must not be there before its scripts.
      await second.route('**/*.js*', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        await route.continue()
      })
      await second.goto('/login', { waitUntil: 'commit' })
      await second.getByText('Loading…').waitFor()
      if ((await second.locator('input').count()) > 0) throw new SafeError('the form is there too early')
      await second.getByLabel('Email').fill(admin.email)
      await second.getByLabel('Password', { exact: true }).fill(admin.password)
      await button('Sign in', second).click()
      await heading('Incidents', second).waitFor()

      await page.getByLabel('Current password').fill(admin.password)
      await page.getByLabel('New password').fill(password)
      await button('Change password').click()
      await page.getByText('Your password is changed. Other browsers were signed out.').waitFor()
      await second.reload()
      await heading('Sign in to OpsPilot', second).waitFor()
      await button('Sign out').click()
      await page.getByLabel('Email').fill(admin.email)
      await page.getByLabel('Password', { exact: true }).fill(password)
      await button('Sign in').click()
      await heading('Incidents').waitFor()
    })

    await does('a page that does not exist says so', async () => {
      await page.goto('/planted')
      await heading('Page not found').waitFor()
      await inspect(page, 'not found')
    })

    check(`${name}: no page has a problem with accessibility or on a phone${list(problems)}`, problems.length === 0)
    check(`${name}: no page writes an error${list(errors)}`, errors.length === 0)
  } catch (error) {
    check(`${name}: ${step}${error instanceof SafeError ? ` (${error.message})` : ` (${error.name})`}`, false)
    if (process.env.UI_DEBUG) console.log(error)
  } finally {
    await browser.close()
  }
}

/** Moves the focus with the keyboard, as somebody without a mouse does. */
async function tabTo(page, target, key = 'Tab') {
  await target.waitFor()
  for (let presses = 0; presses < 80; presses++) {
    if (await target.evaluate((element) => element === document.activeElement)) return
    await page.keyboard.press(key)
  }
  throw new SafeError('the keyboard does not get there')
}

function list(found) {
  return found.length ? `: ${[...new Set(found)].join(', ')}` : ''
}

async function lastChecks() {
  if (started) checkForLeaks(secrets, await readLogs(started))
}

await run(main, { limitMs: 240_000, lastChecks })

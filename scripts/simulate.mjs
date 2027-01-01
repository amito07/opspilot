// Loads realistic incidents into the running stack, through the public API. Start the stack first with `pnpm stack:up`.
// Without a scenario, it lists them. What it loads stays, until you remove it with the command it prints.
import { parseArgs } from 'node:util'
import { SCENARIOS } from '../simulator/index.mjs'
import { loadScenario } from '../simulator/load.mjs'
import { createOrganization, removalCommand, run, UUID } from './stack.mjs'

const USAGE = 'Use: pnpm simulate <ID or all> [--organization <organization ID>]'

/** The scenarios to load and the organization for them, or a sentence that says what is wrong. */
function readInput() {
  let input
  try {
    input = parseArgs({ allowPositionals: true, options: { organization: { type: 'string' } } })
  } catch {
    return { problem: USAGE }
  }
  const [name, ...others] = input.positionals
  const { organization } = input.values
  if (others.length > 0) return { problem: USAGE }
  if (organization !== undefined && !UUID.test(organization)) return { problem: '--organization must be a valid ID' }
  if (name === undefined) return organization === undefined ? {} : { problem: USAGE }
  const chosen = SCENARIOS.filter(({ id }) => name.toLowerCase() === 'all' || id === name.toUpperCase())
  if (chosen.length === 0) return { problem: 'There is no such scenario. To see them all, run: pnpm simulate' }
  return { chosen, organization }
}

async function load(chosen, organization, toRemove) {
  const organizationId = organization ?? (await createOrganization('Simulated incidents', toRemove))
  for (const scenario of chosen) {
    let environment
    const { incidentId } = await loadScenario(scenario, organizationId, (name) => (environment = name)).catch((error) => {
      // A new organization is removed as a whole. Nothing is taken out of one that was given.
      if (organization && environment) {
        console.log(`NOTE ${scenario.id} is loaded only in part, and stays in the environment ${environment}`)
      }
      throw error
    })
    console.log(`
${scenario.id}  ${scenario.title}
  ${scenario.service} / ${environment}
  To investigate it:
  pnpm operator start-investigation --organization ${organizationId} --incident ${incidentId}`)
  }
  console.log(`
To see a report, with the ID that start-investigation prints:

  pnpm operator show-report --organization ${organizationId} --investigation <investigation ID> --wait
`)
  // Only now, so that an unfinished organization is removed. One that was given is never in there.
  toRemove.delete(organizationId)
  if (organization) return
  console.log(`To remove the new organization with everything in it, and the accounts of people who are only in it:

  ${removalCommand(organizationId)}
`)
}

const { problem, chosen, organization } = readInput()
if (problem) {
  console.error(problem)
  process.exitCode = 1
} else if (!chosen) {
  for (const { id, title, service } of SCENARIOS) console.log(`${id}  ${title} (${service})`)
  console.log(`\n${USAGE}`)
} else {
  await run((toRemove) => load(chosen, organization, toRemove), { limitMs: 180_000 })
}

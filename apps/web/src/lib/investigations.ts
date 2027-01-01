import type { IncidentDetail, Steps } from './types'

const STATUSES: Record<string, string> = {
  queued: 'Waiting',
  running: 'Running',
  completed: 'Completed',
  inconclusive: 'No cause found',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

export function investigationStatus(status: string): string {
  return STATUSES[status] ?? status
}

export function isRunning(status: string): boolean {
  return status === 'queued' || status === 'running'
}

/** Whether no investigation of the incident is waiting or running. */
export function isQuiet({ investigations }: IncidentDetail): boolean {
  return !investigations.some(({ status }) => isRunning(status))
}

export function investigationPath(incidentId: string, investigationId: string): string {
  return `/incidents/${incidentId}/investigations/${investigationId}`
}

/**
 * For the header `Idempotency-Key`. The same one is sent again after a lost answer, and the API then starts nothing
 * twice. Not `randomUUID`, which browsers have only with https or on localhost.
 */
export function newKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

const FAILURES: Record<string, string> = {
  llm_not_configured: 'No AI model is configured. Ask whoever runs OpsPilot.',
  llm_unavailable: 'The AI model could not be reached. Ask whoever runs OpsPilot to check that Ollama is running.',
  llm_model_missing: 'The AI model is not downloaded. Ask whoever runs OpsPilot to download it in Ollama.',
  llm_error: 'The AI model reported an error. Try again, or ask whoever runs OpsPilot to look at the log of Ollama.',
  invalid_model_output: 'The AI model gave an answer that could not be used. Try again.',
  timeout: 'It took too long. Try again, or create an incident with a shorter window.',
  worker_lost: 'The AI engine stopped in the middle of it. Try again.',
  internal_error: 'Something went wrong in the AI engine. Ask whoever runs OpsPilot to look at its log.',
}

export function describeFailure(errorCode: string | null): string {
  if (errorCode === null) return 'It failed for an unknown reason.'
  return FAILURES[errorCode] ?? `It failed for an unknown reason (${errorCode}).`
}

type Step = Steps['steps'][number]

const KINDS: Record<string, string> = {
  plan: 'Chose what to check next',
  hypotheses: 'Wrote explanations',
  challenge: 'Looked for what could disprove the explanations',
  report: 'Wrote the report',
}

const TOOLS: Record<string, (service: string) => string> = {
  search_logs: (service) => `Searched the logs of ${service}`,
  list_metrics: (service) => `Compared the metrics of ${service}`,
  get_metric_timeseries: (service) => `Looked at a metric of ${service} over time`,
  get_deployment_history: (service) => `Looked for deployments of ${service}`,
  find_silence: (service) => `Checked whether ${service} stopped sending`,
}

/** What a step did, in a sentence. A newer kind or tool than this page knows is shown by its name. */
export function describeStep({ kind, tool, service, status, evidenceCount }: Step): string {
  if (kind === 'first_look' || kind === 'tool') {
    // The model can ask for anything, and the API does not repeat what that was.
    if (service === null) return 'Asked for a check that does not exist'
    const name = tool ?? kind
    const text = TOOLS[name]?.(service) ?? `${name} of ${service}`
    if (status === 'failed') return `${text}: this took too long`
    return `${text}: ${countFindings(evidenceCount ?? 0)}`
  }
  const text = KINDS[kind] ?? kind
  if (status === 'skipped') return `Skipped: ${text.charAt(0).toLowerCase()}${text.slice(1)}`
  return status === 'failed' ? `${text}: this did not work` : text
}

function countFindings(count: number): string {
  if (count === 0) return 'nothing new'
  return count === 1 ? '1 finding' : `${count} findings`
}

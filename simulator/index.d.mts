type Attributes = Record<string, string | number | boolean>

export interface LogRecord {
  timestamp: string
  severity: string
  message: string
  attributes?: Attributes
}

export interface MetricRecord {
  timestamp: string
  name: string
  type: 'gauge' | 'delta'
  unit: string
  value: number
  attributes?: Attributes
}

export interface DeploymentRecord {
  timestamp: string
  version: string
  status: string
  description: string
}

export interface Telemetry {
  logs: LogRecord[]
  metrics: MetricRecord[]
  deployments: DeploymentRecord[]
}

export interface Scenario {
  id: string
  /** What a person on call would write. */
  title: string
  severity: 'sev1' | 'sev2' | 'sev3' | 'sev4'
  /** The service that has the incident. */
  service: string
  /** What each service sent, by its name. `start` is the start of the incident in milliseconds. */
  tell(start: number): Record<string, Telemetry>
}

export const PERIOD_MINUTES: number
export const SCENARIOS: readonly Scenario[]

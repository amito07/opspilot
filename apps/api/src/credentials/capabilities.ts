/** The kinds of data a credential can allow. The same list as in 0003_integration_credentials.sql. */
export const CAPABILITIES = ['logs', 'metrics', 'deployments'] as const
export type Capability = (typeof CAPABILITIES)[number]

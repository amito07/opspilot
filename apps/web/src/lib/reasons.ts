import type { Reason } from './types'

/** Why a record was not stored. The type makes sure that there is a sentence for every reason of the API. */
const REASONS: Record<Reason, string> = {
  invalid_record: 'The record is not an object.',
  unknown_field: 'The record has a field that OpsPilot does not know.',
  record_too_large: 'The record is too large.',
  invalid_event_id: 'The event ID is not valid.',
  invalid_timestamp: 'The time is missing or not in the right format.',
  timestamp_too_old: 'The time is more than 24 hours ago.',
  timestamp_in_future: 'The time is more than 5 minutes ahead. Check the clock of the sender.',
  invalid_attributes: 'The attributes are not simple names and values.',
  too_many_attributes: 'The record has too many attributes.',
  invalid_severity: 'The severity is not one that OpsPilot knows.',
  invalid_message: 'The message is missing or empty.',
  invalid_trace_id: 'The trace ID is not valid.',
  invalid_span_id: 'The span ID is not valid.',
  invalid_name: 'The name of the metric is not valid.',
  unsupported_metric_type: 'The type of the metric is not gauge or delta.',
  invalid_value: 'The value of the metric is not a number that can be stored.',
  invalid_unit: 'The unit of the metric is not valid.',
  invalid_version: 'The version of the deployment is not valid.',
  invalid_status: 'The status of the deployment is not valid.',
  invalid_description: 'The description of the deployment is not valid.',
  too_many_series: 'The service sends too many different metrics in one day.',
}

export function explainReason(reason: string): string {
  return (REASONS as Record<string, string>)[reason] ?? `Rejected for the reason “${reason}”.`
}

/**
 * Every `#[contractevent]` name the inowo-Contract emits. Keep this in step
 * with the contract: test/indexer/coverage.test.ts fails if a name here has
 * no decoder, or a decoder exists for a name missing from this list.
 */
export const CONTRACT_EVENT_NAMES = [
  "event_created",
  "sponsored",
  "ticket_purchased",
  "ticket_transferred",
  "ticket_redeemed",
  "event_ended",
  "event_cancelled",
  "ticket_refunded",
  "sponsorship_refunded",
  "funds_released",
  "event_expired",
  "budget_line_added",
  "receipt_attached",
  "budget_line_removed",
  "tier_updated",
  "tier_added",
  "event_details_updated",
] as const;

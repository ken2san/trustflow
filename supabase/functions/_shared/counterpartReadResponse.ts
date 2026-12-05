// supabase/functions/_shared/counterpartReadResponse.ts
//
// The delegated counterpart read's 200 envelope (Row 12, slice R12-1;
// docs/plans/row12-counterpart-delegated.md), shaped from ONE authorized
// read_delegated_counterpart_deal result. Pure: no database, no clock.
//
// Uses the strict v2/receipt boundary from day one (never v1's trust_model):
//   - canonical_inputs_complete (from SQL) is kept distinct from stored_format
//     (classified here via classifyStoredEvent) and from the offline verifier's
//     verdict;
//   - carriesIdempotencyKey is false (delegated read never carries idempotency
//     keys, matching delegated-owner-read);
//   - enforces the same 2 MiB UTF-8 application budget (MAX_RESPONSE_BYTES).

import { classifyStoredEvent } from './eventVerifyV5.ts'
import { MAX_RESPONSE_BYTES, acceptanceOverride, encodeOwnerRead } from './ownerReadResponse.ts'
import { buildReceiptV2 } from './receiptV2.ts'

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>

export const COUNTERPART_READ_SOURCE = {
  api: 'delegated-counterpart-read',
  issued_for_role: 'counterpart',
  authority: 'entry_agent_grant',
} as const

export async function shapeCounterpartRead(result: Row): Promise<Row> {
  const boundary = result.read_boundary as Row
  const events = (result.events as Row[]).map(e => ({ ...e, stored_format: classifyStoredEvent(e).kind }))
  const receipt = events.length === 0 ? null : await buildReceiptV2({
    contract: result.contract,
    rows: result.events,
    read: { start: 'first_event', tail_complete: boundary.truncated === false, pages: 1, row_cap: boundary.cap_events },
    source: COUNTERPART_READ_SOURCE,
    issuedAt: result.authorized_at,
    carriesIdempotencyKey: false,
    ...(acceptanceOverride(boundary) ? { accepted: acceptanceOverride(boundary) as { status: string } } : {}),
  })
  return { contract: result.contract, events, read_boundary: boundary, receipt }
}

export { MAX_RESPONSE_BYTES }

export function encodeCounterpartRead(envelope: unknown): { text: string, bytes: number, over: boolean } {
  return encodeOwnerRead(envelope)
}

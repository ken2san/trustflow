// supabase/functions/delegated-counterpart-read/index.ts
//
// Row 12, slice R12-3 (docs/plans/row12-counterpart-delegated.md, Decisions.md
// 2026-12-05 OD-1..OD-6): a post-accept `counterpart_account` `read` grant
// retrieves one deal's authorized projection and a portable receipt.
//
// POST RPC ONLY: calls `read_delegated_counterpart_deal` via `admin.rpc(...)`.
// Never executes any PostgREST GET table query, never reads a user session,
// and never falls back to owner or guest credentials.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.99.1'
import { handleDelegatedCounterpartRead } from '../_shared/delegatedCounterpartReadHandler.ts'

Deno.serve(async (req: Request) => {
  return await handleDelegatedCounterpartRead(req, {
    getEnv: (key: string) => Deno.env.get(key),
    callRpc: async (params) => {
      const admin = createClient(
        Deno.env.get('SUPABASE_URL') ?? '',
        Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      )
      return await admin.rpc('read_delegated_counterpart_deal', params)
    },
  })
})

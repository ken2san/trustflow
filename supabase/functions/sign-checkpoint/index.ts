// sign-checkpoint Edge Function (tamper evidence, Lean v1; design §3).
// Deployed with verify_jwt true. Called by a scheduled workflow with the
// trigger secret; refuses with 503 and writes nothing while either secret is
// missing.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.99.1'
import { handle } from './handler.ts'

Deno.serve((req: Request) => handle(req, {
  env: name => Deno.env.get(name),
  makeRpc: (url, serviceKey) => {
    const admin = createClient(url, serviceKey, { auth: { persistSession: false } })
    return async (name, args, signal) => {
      const call = admin.rpc(name, args)
      const { data, error } = await (signal ? call.abortSignal(signal) : call)
      return { data, error }
    }
  },
  fetch,
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  randomBytes: n => crypto.getRandomValues(new Uint8Array(n)),
}))

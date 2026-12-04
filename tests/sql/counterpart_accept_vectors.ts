// TS side of the R11-2 TS<->SQL parity suite (tests/sql/counterpart_accept_canonical.sh).
//
//   deno run --no-lock --quiet tests/sql/counterpart_accept_vectors.ts sql <expect.json>   -> SQL on stdout
//   deno run --no-lock --quiet tests/sql/counterpart_accept_vectors.ts check <expect.json> <results.txt>
//
// `sql` writes every expectation the TypeScript side computes and prints the
// SQL that asks PostgreSQL the same questions; `check` compares, line by line,
// and exits 1 on the first difference. No vector is hand-written as bytes: the
// expected output is always what the TS twin produces.

import { stableStringify, sha256Hex, buildAgreementSnapshot, deriveAgreementHash } from '../../supabase/functions/_shared/eventCanonical.ts'
import { shownTerms, shownTermsDigest } from '../../supabase/functions/_shared/shownTerms.ts'
import {
  counterpartAcceptancePayload, inDelegatedDomain, normalizedAccountEmail, validCounterpartyName,
} from '../../supabase/functions/_shared/delegatedEvent.ts'

const MAX = 9007199254740991
const C0 = Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).filter(c => c !== '\u0000').join('')

// Generic JSON vectors. `json` is the exact text sent to SQL as jsonb input.
// kind: 'shared' (TS domain and SQL agree on bytes), 'refuse' (both refuse:
// TS outside the delegated domain, SQL TF940), 'sql_only_refuse' (a spelling or
// key TS never produces for an acceptance, refused by SQL only).
const generic: { name: string, json: string, kind: 'shared' | 'refuse' | 'sql_only_refuse' }[] = [
  { name: 'empty object', json: '{}', kind: 'shared' },
  { name: 'empty array', json: '[]', kind: 'shared' },
  { name: 'null', json: 'null', kind: 'shared' },
  { name: 'booleans', json: '[true,false]', kind: 'shared' },
  { name: 'nested key order', json: JSON.stringify({ b: { z: 1, a: [3, 2, 1] }, a: null, '': 'empty key', B: 'upper' }), kind: 'shared' },
  { name: 'quotes and backslash', json: JSON.stringify({ s: 'a "q" \\ b / c' }), kind: 'shared' },
  { name: 'every C0 control except NUL', json: JSON.stringify({ s: C0 }), kind: 'shared' },
  { name: 'DEL, U+2028, U+2029', json: JSON.stringify({ s: '\u007f  ' }), kind: 'shared' },
  { name: 'non-ASCII and non-BMP', json: JSON.stringify({ s: 'Zoë 日本 😀 İ' }), kind: 'shared' },
  { name: 'integer endpoints', json: JSON.stringify([MAX, -MAX, 0, -1, 1]), kind: 'shared' },
  { name: '1e3 spelling', json: '[1e3]', kind: 'shared' },
  { name: '-0 spelling', json: '[-0]', kind: 'shared' },
  { name: '2^53', json: '[9007199254740992]', kind: 'refuse' },
  { name: '-2^53', json: '[-9007199254740992]', kind: 'refuse' },
  { name: '17 digits', json: '[10000000000000000]', kind: 'refuse' },
  { name: '1.5', json: '[1.5]', kind: 'refuse' },
  { name: 'raw 1.0 (SQL-only lexical)', json: '[1.0]', kind: 'sql_only_refuse' },
  { name: 'non-ASCII key (SQL-only)', json: JSON.stringify({ 'é': 1 }), kind: 'sql_only_refuse' },
]

// Contract fixtures: inserted by SQL, read back with to_jsonb, and both the
// snapshot and the shown-terms bytes compared against TS on that same row.
const OWNER = '11111111-1111-4111-8111-111111111111'
const contracts = [
  { id: 'c0000000-0000-4000-8000-000000000001', project_name: 'Zoë "logo" \\ \n 😀 İ', dod: ['Deliver', 'Two\trevisions', 'Ünïcode ✓'],
    amount_minor: 2147483647, currency: 'CAD', deadline: '2026-12-20', performed_by: 'creator', earner_display_name: null },
  { id: 'c0000000-0000-4000-8000-000000000002', project_name: 'Yen deal', dod: ['x'], amount_jpy: 5000, currency: 'JPY',
    deadline: null, performed_by: 'counterparty', earner_display_name: 'Owner "Q"' },
  { id: 'c0000000-0000-4000-8000-000000000003', project_name: 'Minimal', dod: ['only'], amount_minor: 1, currency: 'USD',
    deadline: '2027-01-01', earner_display_name: '' },
]

// Normalization vectors (Codex T283/T284).
const emails = ['\t Guest@Example.COM \r\n', '\u000bA@B.C\u000b', '\u000b\u000c', 'va@b.cv', 'V@B.CV', ' v ',
  ' a@b.c', 'İÉ@B.C', '', '   ', 'plain@x.y']
const names = ['😀'.repeat(200), '😀'.repeat(201), 'a'.repeat(200), 'a'.repeat(201), '', '  spaced  ', 'Zoë "Z" \\ \u0001\n']

const tag = () => `$v${crypto.randomUUID().replace(/-/g, '')}$`
const lit = (s: string) => { const t = tag(); return `${t}${s}${t}` }

async function expectations() {
  const out: Record<string, unknown>[] = []
  for (const v of generic) {
    const value = JSON.parse(v.json)
    if (v.kind === 'refuse') {
      if (inDelegatedDomain(value)) throw new Error(`TS domain accepts ${v.name}`)
      out.push({ id: `json:${v.name}`, refused: true })
    } else if (v.kind === 'sql_only_refuse') {
      out.push({ id: `json:${v.name}`, refused: true })
    } else {
      if (!inDelegatedDomain(value)) throw new Error(`TS domain refuses shared vector ${v.name}`)
      const bytes = stableStringify(value)
      out.push({ id: `json:${v.name}`, bytes, sha: await sha256Hex(bytes) })
    }
  }
  // Full acceptance payloads (the writer's tree), as JSON vectors.
  for (const c of contracts) {
    const payload = counterpartAcceptancePayload({
      contract: c, issuerEmail: 'guest@example.com', counterpartyName: 'Zoë "Z" \\ \u0001\n😀',
      shownTermsDigest: (await shownTermsDigest(c, 2))!,
    })
    const bytes = stableStringify(payload)
    out.push({ id: `payload:${c.id}`, json: JSON.stringify(payload), bytes, sha: await sha256Hex(bytes) })
  }
  for (const e of emails) out.push({ id: `email:${JSON.stringify(e)}`, input: e, expect: normalizedAccountEmail(e) })
  for (const n of names) out.push({ id: `name:${n.length}:${JSON.stringify(n.slice(0, 12))}`, input: n, expect: validCounterpartyName(n) })
  return out
}

function sql(exp: Record<string, unknown>[]) {
  const lines: string[] = []
  lines.push(`create function pg_temp.try_stable(p text) returns jsonb language plpgsql as $f$
begin
  return jsonb_build_object('bytes', private.stable_stringify(p::jsonb), 'sha', private.sha256_stable(p::jsonb));
exception when sqlstate 'TF940' then
  return jsonb_build_object('refused', true);
end $f$;`)
  for (const v of generic) {
    lines.push(`select jsonb_build_object('id', ${lit(`json:${v.name}`)}, 'out', pg_temp.try_stable(${lit(v.json)}))::text;`)
  }
  for (const e of exp.filter(x => String(x.id).startsWith('payload:'))) {
    lines.push(`select jsonb_build_object('id', ${lit(String(e.id))}, 'out', pg_temp.try_stable(${lit(String(e.json))}))::text;`)
  }
  lines.push(`insert into auth.users(id,email,is_anonymous,email_confirmed_at) values ('${OWNER}','owner-r11-2@example.test',false,clock_timestamp());`)
  for (const c of contracts) {
    const cols = Object.keys(c).filter(k => (c as Record<string, unknown>)[k] !== undefined)
    const vals = cols.map(k => {
      const v = (c as Record<string, unknown>)[k]
      if (v === null) return 'null'
      if (k === 'dod') return `${lit(JSON.stringify(v))}::jsonb`
      return typeof v === 'number' ? String(v) : lit(String(v))
    })
    lines.push(`insert into public.contracts(earner_user_id,invited_hirer_email,${cols.join(',')}) values ('${OWNER}','guest@example.com',${vals.join(',')});`)
  }
  lines.push(`select jsonb_build_object('id', 'row:' || c.id, 'row', to_jsonb(c),
    'snap', private.stable_stringify(private.agreement_snapshot_v1(c)), 'snap_sha', private.sha256_stable(private.agreement_snapshot_v1(c)),
    'terms', private.stable_stringify(private.shown_terms_v2(c)), 'terms_sha', private.sha256_stable(private.shown_terms_v2(c)))::text
    from public.contracts c where c.earner_user_id = '${OWNER}' order by c.id;`)
  for (const e of exp.filter(x => String(x.id).startsWith('email:'))) {
    lines.push(`select jsonb_build_object('id', ${lit(String(e.id))}, 'out', private.normalized_email(${lit(String(e.input))}))::text;`)
  }
  for (const e of exp.filter(x => String(x.id).startsWith('name:'))) {
    lines.push(`select jsonb_build_object('id', ${lit(String(e.id))}, 'out', private.valid_counterparty_name(${lit(String(e.input))}))::text;`)
  }
  return lines.join('\n') + '\n'
}

async function check(exp: Record<string, unknown>[], results: string[]) {
  const byId = new Map(exp.map(e => [String(e.id), e]))
  let checked = 0
  const fail = (msg: string) => { console.error(`FAIL ${msg}`); Deno.exit(1) }
  for (const line of results.filter(l => l.trim().startsWith('{'))) {
    const r = JSON.parse(line)
    const id = String(r.id)
    if (id.startsWith('row:')) {
      const row = r.row
      const snapBytes = stableStringify(buildAgreementSnapshot(row))
      const termsBytes = stableStringify(shownTerms(row, 2))
      if (r.snap !== snapBytes) fail(`${id} snapshot bytes\n  sql: ${r.snap}\n  ts:  ${snapBytes}`)
      if (r.snap_sha !== await deriveAgreementHash(row)) fail(`${id} agreement hash`)
      if (r.terms !== termsBytes) fail(`${id} shown-terms bytes\n  sql: ${r.terms}\n  ts:  ${termsBytes}`)
      if (r.terms_sha !== await shownTermsDigest(row, 2)) fail(`${id} shown-terms digest`)
      checked += 4
      continue
    }
    const e = byId.get(id)
    if (!e) fail(`unexpected result ${id}`)
    if (id.startsWith('email:') || id.startsWith('name:')) {
      if (r.out !== e!.expect) fail(`${id}: sql ${JSON.stringify(r.out)} ts ${JSON.stringify(e!.expect)}`)
    } else if (e!.refused) {
      if (r.out?.refused !== true) fail(`${id}: SQL did not refuse (got ${JSON.stringify(r.out)})`)
    } else {
      if (r.out?.bytes !== e!.bytes) fail(`${id} bytes\n  sql: ${r.out?.bytes}\n  ts:  ${e!.bytes}`)
      if (r.out?.sha !== e!.sha) fail(`${id} sha`)
    }
    byId.delete(id)
    checked += 1
  }
  if (byId.size > 0) fail(`no SQL result for: ${[...byId.keys()].join(', ')}`)
  console.log(`PASS ${checked} TS<->SQL parity checks (${generic.length} JSON, ${contracts.length} payloads, ${contracts.length} rows x 4, ${emails.length} emails, ${names.length} names)`)
}

const [mode, expFile, resFile] = Deno.args
if (mode === 'sql') {
  const exp = await expectations()
  Deno.writeTextFileSync(expFile, JSON.stringify(exp))
  console.log(sql(exp))
} else if (mode === 'check') {
  await check(JSON.parse(Deno.readTextFileSync(expFile)), Deno.readTextFileSync(resFile).split('\n'))
} else {
  console.error('usage: sql <expect.json> | check <expect.json> <results.txt>')
  Deno.exit(2)
}

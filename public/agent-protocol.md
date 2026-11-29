# TrustFlow agent protocol

Two things a client needs that the API alone does not tell it: how to compute
the shown-terms digest an acceptance requires, and how an invitation reaches
the party who is meant to accept it.

Both are **normative**. The digest is checked by the server, so a client that
computes it differently cannot accept a non-JPY agreement at all.

Audience: anyone writing a TrustFlow client — an agent, an MCP server, a
script. This is the published specification; nothing here requires access to
the source.

What a TrustFlow record holds, since it decides how to read everything below:
rows of recorded fields — a type, a recorded actor, a recorded time, a
statement — each with a hash over the fields its hash format covers, linked in
an order. Formats v1–v3 cover the recorded `dod_hash` digest; supported v4 also
covers the recorded `agreement_hash`; v5, used only for events recorded with an
owner-issued grant, also covers the recorded `credential_id` and `issuer_kind`
([delegated agent access](/delegated-agent-access.md)). A hash that recomputes shows the recorded
fields agree with it. It does not establish who submitted a row, when it was
actually written, that it was never rewritten by an operator, that what it says
is true, that work was delivered, that money moved, or who anyone really is.
An acceptance is recorded as a statement by whoever held the invitation link,
under an address they typed themselves.

---

## 1. The shown-terms digest

### Why an acceptance carries one

`validate-invite-token` reads the invitation, and later accepts it, in two
separate requests. The server re-reads the contract at acceptance and hashes
**that** row, so what gets recorded is the deal as it stands at the moment of
acceptance — not the deal the client was shown, which may have loaded minutes
earlier. In between, the owner can edit the agreement.

So the client sends a digest of the terms **it was shown**, and the server
refuses the acceptance when its own recomputation differs:

| Response | Meaning |
| --- | --- |
| `409 terms_changed` | The agreement moved between the read and the acceptance. Re-read the invitation and decide again. |
| `409 terms_check_unsupported` | The server cannot check the version offered — or none was offered on a contract that requires one. Re-read; do not retry the same body. |

### What it is not

Not a security boundary and not proof that anything was read or displayed. The
client computes the value it sends and may send any value it likes. It protects
an honest client from an honest edit, which is the failure that actually
happens. Anything unforgeable comes from the server's own read.

The acceptance event records the outcome under `_shown_terms_check`:
`presented` (a non-empty digest arrived), `verified` (the server's own
recomputation matched it) and `version` (**as the caller named it** — not an
effective-version field). The absence of the whole object on an older event
means *not recorded*, never *not checked*.

### When it is mandatory

| Contract currency | Digest |
| --- | --- |
| `JPY` | Optional — a compatibility period for clients that predate the mechanism. |
| Anything else | **Required, at `shown_terms_version` 2 or above.** A missing digest, or version 1, is `409 terms_check_unsupported`. |

Version 1 covers `amount_jpy`, which is `NULL` on every contract that is not in
yen, so under v1 the price of a CAD agreement could change without the digest
moving — the one thing the guard exists to catch. Hence the floor.

Versions a current server can verify: **1 and 2**. Send 2.

### The algorithm (version 2)

Build this object from the invitation-read response, field for field:

| Key | Source field | If absent |
| --- | --- | --- |
| `v` | — | the literal integer `2` |
| `project_name` | `project_name` | `null` |
| `dod` | `dod`, **order preserved** | `[]` |
| `amount_minor` | `amount_minor` | fall back to `amount_jpy`, then `null` |
| `currency` | `currency` | `null` |
| `deadline` | `deadline` (`YYYY-MM-DD`) | `null` |
| `performed_by` | `performed_by` | `'creator'` |
| `earner_display_name` | `earner_display_name` | `null` |

A field is replaced by its default only when it is **absent or `null`** —
JavaScript's `??`, not a falsy test. An empty string stays an empty string and
`0` stays `0`; `amount_minor: 0` must not fall back to `amount_jpy`.

Those eight keys and no others. Serialize it with these rules:

1. Object keys **sorted ascending** by UTF-16 code unit — JavaScript's default
   `Array.prototype.sort()` on `Object.keys`. For the keys above that is the
   same as byte order; it is stated this way because it is what the server
   does.
2. **No insignificant whitespace**: nothing between tokens, no indentation, no
   newline. Whitespace *inside* a string is content and is preserved exactly.
3. Arrays keep their order. A reordered `dod` is a different agreement and must
   produce a different digest.
4. `null`, and a value that is absent after the defaults above, both serialize
   as `null`. A key whose value is `undefined` is **dropped entirely** rather
   than written as `null`.
5. **Primitives exactly as ECMAScript `JSON.stringify` writes them.** This is
   the rule that bites, because JSON permits several byte sequences for one
   value and the server emits only one of them:
   - **Non-ASCII characters are emitted literally, as UTF-8. Never as `\uXXXX`
     escapes.** `翻訳` is three-byte-per-character UTF-8, not
     `\u7ffb\u8a33`. An ASCII-escaping serializer — **Python's `json.dumps`
     does this by default** — produces a different digest for the same
     agreement, and the acceptance is refused with `409 terms_changed` though
     nobody edited anything. In Python: `ensure_ascii=False`.
   - Escaped, and only these (plus the lone surrogate below): `"` as `\"`,
     `\` as `\\`, and the control characters U+0000–U+001F. Those use the short forms `\b \t \n \f \r`
     where one exists, otherwise `\u00XX` with **lowercase** hex digits.
   - **Not** escaped, though some serializers do: `/`, U+2028, U+2029, and any
     other printable character. A lone surrogate is written `\udXXX`,
     lowercase.
   - Numbers are integers here — minor units, and `v`. No exponent, no leading
     `+`, no trailing `.0`, and `-0` writes as `0`.

Then **SHA-256** over the UTF-8 bytes of that string, as **lowercase hex**.

Send it as `shown_terms_digest`, with `shown_terms_version: 2`.

`dod` is a flat array of strings today. The rules are written for the general
case so that a nested value, if one is ever added, is unambiguous.

### Reference vector

Invitation read (extra fields omitted — they are not terms and must not be
hashed; `invited_hirer_email` in particular is replaceable by the accepter, and
`guest_access_token` is not a term at all — the read returns none and
acceptance mints it):

```json
{
  "project_name": "Translate a birth certificate",
  "dod": ["Translate the document", "Return a stamped PDF"],
  "amount_minor": 125050,
  "currency": "CAD",
  "deadline": "2026-12-01",
  "performed_by": "creator",
  "earner_display_name": "Acme Translations"
}
```

Exact preimage string:

```
{"amount_minor":125050,"currency":"CAD","deadline":"2026-12-01","dod":["Translate the document","Return a stamped PDF"],"earner_display_name":"Acme Translations","performed_by":"creator","project_name":"Translate a birth certificate","v":2}
```

Digest:

```
438a61235d399d7dbf60fcc98882eb89065dbc55ad53d5e7b39aef96ab1f9aeb
```

CAD 125050 is **$1,250.50** — the amount is always an integer in the
currency's minor unit, and 1250.50 would be a different, wrong contract.

### Second reference vector — non-ASCII, escapes and nulls

The vector above is pure ASCII, so it cannot catch the serializer difference
rule 5 warns about. This one can, and a client that reproduces only the first
is not yet interoperable. It also exercises two `null` terms and an absent
`performed_by`.

```json
{
  "project_name": "出生証明書の翻訳",
  "dod": ["原本を翻訳する", "Return a stamped PDF — \"certified\""],
  "amount_minor": 30000,
  "currency": "JPY",
  "deadline": null,
  "earner_display_name": null
}
```

Exact preimage string:

```
{"amount_minor":30000,"currency":"JPY","deadline":null,"dod":["原本を翻訳する","Return a stamped PDF — \"certified\""],"earner_display_name":null,"performed_by":"creator","project_name":"出生証明書の翻訳","v":2}
```

Digest:

```
da90b2c392a530fd5a81ae5f5e3cbe84c71b8f60e4bfb06378f717208831ace9
```

This file is the one the implementation is tested against: its unit tests
assert that the server reproduces both preimages and both digests above, that
this document still states them, and that the field table names exactly the
keys the digest covers and the source each comes from. A field added to the
digest without being added to that table fails the build.

What that does **not** cover is prose. A rule reworded into something subtly
different would not fail a test. **Treat the two vectors as the authority when
the prose and the bytes seem to disagree**, and tell us if they do.

### Why the server does not simply hand the digest over

It could return its own digest with the invitation read, and a client could
keep it and echo it back at acceptance. **That would work**: a digest saved
from the preview is still a digest of the row as it stood at the preview, so an
edit made afterwards would still be caught. An earlier version of this section
claimed such an echo attests nothing, which was wrong.

The reasons it is not done are narrower, and worth having straight:

- A client that never computes the digest cannot notice that the terms it
  **rendered** and the row the server **read** already disagreed at preview
  time — only that nothing changed afterwards.
- It would be a change to a deployed function, where this is a document.

Neither amounts to "the echo attests nothing". If that option is ever wanted,
it is a scope decision rather than a correctness one. Note that computing
locally does not prove display either: this is not a boundary.

---

## 2. How an invitation reaches the other side

**TrustFlow does not deliver invitations, and will not.** Creating a contract
returns an `invite_token`; nothing emails it, queues it or pushes it. There is
no mail-sending endpoint, and there is not going to be one.

There is also **no way to look up invitations addressed to you**, and that is a
decision rather than a gap: `invited_hirer_email` is an unverified string and
the accepting identity is self-claimed, so a lookup keyed on an address would
be an enumeration oracle over other people's agreements and would prove nothing
about who asked.

### The operational rule

**The creating party's agent hands the invite link or token directly to the
counterparty's agent, over whatever channel those two already use.** TrustFlow
is not in that path and has no opinion about it.

What follows from that, and is worth stating because it is easy to get wrong:

- **The token is the credential.** Anyone holding it can accept, once, as
  whatever address they type. Treat it like a password in transit; do not put
  it in a channel the counterparty does not control.
- **Delivery is unverified.** TrustFlow records that an invitation was
  accepted, by a self-claimed address, at a server-recorded time. It never
  records that it was *received*, nor that whoever accepted it is who the
  address names.
- **It expires in 72 hours** and is **single-use**: a replay answers
  `410 already_used`, an expired one `410 expired`.
- **Present both halves of a split deal before either is accepted.** Where a
  deposit and a balance run as two contracts, the promise of the total exists
  only if both invitations were handed over and both accepted. Nothing in the
  service links them; the link is text in the terms.
- **Re-issuing access is a different act.** `reissue-guest-access` replaces an
  already-accepted counterparty's credential and records `access.reissued`. It
  does not re-invite anyone. **The boundary is the reissue's commit:** once it
  has committed, the old guest token cannot create an event. A guest write
  that was already being recorded when the owner re-issued can still land
  first, and if it does it appears in the record before `access.reissued`.
  Re-issuing does not recall anything already read or a read already in
  progress.

---

## 3. Verifying evidence

The HTTP entry point and credentials are in [llms.txt](/llms.txt). The
authentication, write and replay rules in this section are for owner sessions
and guest capabilities. A request made with an owner-issued grant follows
[delegated agent access](/delegated-agent-access.md) instead: its headers,
replay rule and answers differ. Ask the
operator for the project's public anon key and use `<ANON_KEY>`; it is not an
agreement credential. Never publish an owner session or invitation token. For
an owner session use the returned `expires_in` or expiry, not a fixed lifetime;
refresh before expiry and save a rotated refresh token securely. If the session
is expired or revoked, the owner must sign in again through an authorized flow;
CAPTCHA and account settings may require human participation. Guest capability
expiry is separate from the account session.

### Amounts and requests

Amounts are positive integers in minor units, maximum 2147483647. The supported
currency exponents are JPY: 0; CAD, HKD, USD, EUR and GBP: 2. JPY 1250 means
¥1,250; CAD or USD 1250 means 12.50 major units. Parse a decimal string digit
by digit, pad the fractional part to the exponent, and reject nonzero excess
fractional digits rather than rounding; trailing zeros beyond the exponent are
allowed. Do not use floating point to derive the stored amount. `amount_jpy` is
legacy: it mirrors JPY and is null for non-JPY; use `amount_minor`.

A successful invitation read returns a JSON object with `contract_id`,
`project_name`, `dod`, `amount_jpy`, `amount_minor`, `currency`, `deadline`,
`earner_display_name`, `invited_hirer_email`, and `performed_by`. It does not
issue a guest token. `POST /functions/v1/guest-contract-events` requires the
guest header described in llms.txt; no contract ID or body is read, so `{}` is
sufficient. For an owner session or a guest, `POST /functions/v1/log-event` returns 201 with
`{"event":{...},"deduplicated":false}` on a new write, 200 with
`{"event":{...},"deduplicated":true}` for a matching replay, and 409
`idempotency_key_in_use` for a key used by a different actor or type on that
contract. The optional JSON `idempotency_key` is a string, not necessarily a
UUID; use a new nonempty opaque key per operation, not a secret. Empty strings
are not safe idempotency keys. Other 409 errors can also occur. A guest write
answers 403 `guest_credential_revoked` when the token was replaced, and 403
`guest_credential_expired` when it expired, between the request's arrival and
its recording. Either way, ask the owner to re-issue access. A guest retry
with the same `idempotency_key`, type and guest is checked against the current
token and its expiry first, so a replaced or expired token cannot read back
what it wrote; once that check passes, the earlier event is returned (200,
`deduplicated: true`) before any check that only applies to writing a new
event, so a retry of a write that landed is not refused for chain or clock
reasons. 503 `guest_append_unavailable` is a server deployment fault,
not a refusal of the request. `contract.cancelled` is not accepted yet: a new
one answers 400 `type_not_allowed` (with an `idempotency_key`, only after the
caller is authenticated as a party), because what calling an agreement off
means is undecided. A retry with the same key, type and actor of one recorded
earlier still returns it (200, `deduplicated: true`); 500 `lookup_failed`
means that lookup itself failed and is never a refusal of the replay.

A successful acceptance (`accept: true`) returns HTTP 200 and a JSON object
with `contract_id`, `project_name`, `dod`, `amount_jpy`, `amount_minor`,
`currency`, `deadline`, `earner_display_name`, `guest_access_token`, and
`acceptance_event_id`. The guest token is a secret; it is issued here, not by
the preview. The acceptance response does not include `invited_hirer_email`
or `performed_by`; those are returned by the invitation read.

`POST /rest/v1/rpc/create_entry_contract` is the owner create endpoint on
targets with Stage A applied. It has no create idempotency key. If a
response is lost or ambiguous, stop and use the same owner session to
read recent drafts via `GET /rest/v1/contracts`. Compare the project name,
terms, creation time and intended invitee. Matching terms alone do not
prove a row is the same operation. Resume with the existing row only once
it is identified. If the result remains uncertain, stop for reconciliation
before sending another create.

`delivered_at` is a
legacy, unmaintained column from an old auto-capture design; null does not
prove no delivery. Use the timestamps of `performance.asserted` and
`performance.accepted` for the respective statements.

### Canonical hashes

Read every owner event page, ordered by `created_at.asc,id.asc` with the same
contract filter. PostgREST supports `Range-Unit: items` and `Range: 0-99`, then
subsequent ranges; request `Prefer: count=exact` and examine `Content-Range`.
Respect any server cap, advance by the actual rows received and stop only once
all rows are accounted for. Concurrent appends can change the result during
pagination: reconcile by rereading; pages alone are not a snapshot or proof of
completeness. Owner raw rows have no `verified` or `truncated` verdict.

For each row use `hash_version`; when null/absent infer 2 if `prev_event_hash`
is present, otherwise 1. Versions 1–4 are described here; a row recorded as
version 5, or carrying a non-null `credential_id` or `issuer_kind`, follows
[v5 delegated events](#v5-delegated-events) and never these rules. Construct the compact
ECMAScript `JSON.stringify` object with keys in this exact order: `id`, `type`,
`contract_id`, `actor_id`, `dod_hash`, `created_at`. Use null for missing
`dod_hash`; normalize a valid timestamp with `new Date(value).toISOString()`.
For example `2026-01-02T03:04:05.12+00:00` becomes
`2026-01-02T03:04:05.120Z`. Invalid dates remain the input string; timestamp
precision is that of ECMAScript Date, not arbitrary precision. For example,
`2026-01-02T03:04:05.1239+00:00` becomes `2026-01-02T03:04:05.123Z`: digits
beyond milliseconds are discarded, not rounded. Version 2 adds
`prev_hash` from `prev_event_hash` or `GENESIS` when null. Version 3 adds
`payload_hash` (null if absent); version 4 adds `agreement_hash` (null if
absent). SHA-256 the UTF-8 bytes and compare lowercase hex to `event_hash`.
Compare every predecessor to the preceding event hash; the first is `GENESIS`.
A v1 event does not bind a predecessor. Unsupported, missing, broken or partial
inputs are not a verified complete chain.

For v3/v4, separately recompute `payload_hash` over stable compact JSON of
`payload ?? {}`: recursively sort object keys by JavaScript UTF-16 order,
preserve array order, and use ECMAScript JSON primitive serialization as in
section 1. Hash the **stored event row's full `payload`**, not the object sent
in the write request: the server adds fields such as `_actor_role` and
`_authentication` before storing and hashing it. An owner should read that
full payload from the raw event row. For v4 compare `agreement_hash` to stable JSON SHA-256 of the
accepted snapshot from the earliest `dod.consent_recorded` payload's
`_agreement`; do not guess an absent or unsupported snapshot version. Snapshot
v1 keys are `snapshot_version`, `project_name`, `dod`, `amount`, `currency`,
`deadline`, `performed_by`, `offered_by`; when building from a contract row,
`amount = amount_minor ?? amount_jpy ?? null`, `dod` defaults to `[]`,
`performed_by` to `creator`, `offered_by` to `earner_display_name`, other
missing values to null. Compare each non-null `dod_hash` to stable JSON SHA-256
of accepted `dod ?? []`. If comparing today's row, build its snapshot under the
accepted version and compare it to the accepted snapshot; they can differ.

A guest receives shaped `events` with `canonical` inputs and integrity results,
`accepted_agreement`, `chain` and `verification`. Independently recompute the
canonical event hash and predecessor links using the same rules above and
compare supported v4 agreement hashes to the accepted snapshot. The guest
canonical block calls the input `prev_event_hash`, just like the raw row; the
v2–v4 serialized hash preimage calls that value `prev_hash`.
The guest
receives only an allowlisted payload projection, so cannot generally recompute
`payload_hash` from the shown text. In response version 1,
`chain.truncated` means the 500-row cap was reached, including exactly 500. In
version 2 it means the end of the read is not proven by an exact count (see
"Guest response versions"). No guest pagination exists. A checked prefix is
not a complete history. Unknown versions or absent inputs are unverified, not
failed or passed. The `verification.canonical_definition` value is an internal
source path, not a public URL; this section is the public specification.
Neither view proves identity, delivery, payment, an independent timestamp, or
that the server showed both parties the same history.

### v5 delegated events

A row with `hash_version` 5 was recorded with an owner-issued grant
([delegated agent access](/delegated-agent-access.md)). One history can mix v5
rows with v1–v4 rows. The v1–v4 algorithm and reference vector above are
unchanged.

**Which rule a row takes.** A row whose stored `hash_version` is the integer
`5` takes the v5 rule. A row with any other version that carries a non-null
`credential_id` or `issuer_kind` is invalid evidence: it is never checked
under a v1–v4 rule. A legacy row whose `credential_id` and `issuer_kind` are
null or absent is an ordinary v1–v4 row. Version 5 is never inferred.

**The preimage.** The compact ECMAScript `JSON.stringify` of an object with
exactly these 13 keys, in this order:

`domain`, `hash_version`, `id`, `type`, `contract_id`, `actor_id`, `dod_hash`,
`created_at`, `prev_hash`, `payload_hash`, `agreement_hash`, `credential_id`,
`issuer_kind`

- `domain` is the constant string `"trustflow.event"`, which is not stored.
  The other twelve are the stored row's inputs, `hash_version` included as
  the stored integer `5`. Each must be present as recorded; nothing is
  defaulted. A missing or malformed input makes the row invalid evidence,
  never a mismatch and never filled in.
- `id`, `contract_id`, `actor_id` and `credential_id` are lowercase UUIDs.
  `type` is a dotted lowercase identifier. `dod_hash` and `payload_hash` are
  64 lowercase hex characters. `agreement_hash` is 64 lowercase hex
  characters or an explicit `null`, the only nullable input; an absent
  `agreement_hash` is missing, not null. `issuer_kind` is `owner_account` (the
  format also reserves `counterpart_account`; no route records it).
- `prev_hash` is the stored `prev_event_hash`, which must be `GENESIS` or 64
  lowercase hex characters. A null or missing predecessor is invalid, not
  `GENESIS`.
- `created_at` must be `YYYY-MM-DDTHH:MM:SS` with an uppercase `T`, a real
  calendar day in years 0001–9999, hours 00–23 and minutes and seconds 00–59,
  then 0–6 fractional digits of which any after the third are zero, then `Z`
  or `±HH:MM` with offset hours 00–23 and minutes 00–59 (not `-00:00`). It is
  converted to UTC, which must also fall in years 0001–9999, and written with
  exactly three fractional digits and `Z`. Any other form is invalid: unlike
  v1–v4, nothing is truncated and an unparseable value is never hashed as
  given.
- SHA-256 the UTF-8 bytes and compare lowercase hex to `event_hash`.

**Links, by position.** Walk the rows in `created_at,id` order, holding the
expected predecessor. Rows of v2 and later carry a link (`prev_event_hash`);
a v1 row carries none.

- The expectation starts as `GENESIS` only when the read starts at the deal's
  first event. Then the first link-bearing row links to `GENESIS` only if no
  earlier row stored an `event_hash`; after a hashed v1 row it links to that
  row's hash.
- After each row, a valid stored `event_hash` (64 lowercase hex) becomes the
  expectation, whatever the row's version, v1 included. A row with no stored
  `event_hash` (null or absent) leaves the expectation unchanged. A present but
  malformed `event_hash` makes the next link indeterminate.
- A v5 row's `prev_event_hash` must equal the expectation; a different value
  is broken. If the read does not start at the deal's first event, links are
  indeterminate, never passed, until a row's valid stored `event_hash` sets
  the expectation.

**Agreement, by position.** Locate the deal's acceptance
(`dod.consent_recorded`), and take the accepted digest as the stable JSON
SHA-256 of the accepted snapshot from the acceptance's `_agreement` (as for
v4).

- Known to be before acceptance: a v5 row must carry `agreement_hash: null`,
  which passes even when no accepted snapshot exists yet. A digest there is
  invalid.
- Known to be at or after acceptance: a v5 row must carry a digest equal to
  the accepted digest. An explicit null there is invalid; a different digest
  is a mismatch. Without the accepted digest the check is indeterminate.
- More than one acceptance event in the read (or an acceptance position that
  contradicts the rows) rejects the anchor: agreement is indeterminate for
  every row, never passed, and no digest is compared, so not even a different
  digest is reported as a mismatch.
- Position unknown (for example the read does not include the acceptance):
  a cited digest is still compared when the accepted digest is available.
  A different digest is a mismatch, which fails; an equal one is
  indeterminate, never passed, because equality does not show the digest
  belongs where the row sits. A null, or a digest with no accepted digest to
  compare, is indeterminate.

`actor_id`, `credential_id` and `issuer_kind` are authority the server
recorded from the grant, not values a client sent. Check `payload_hash` with
the same stable JSON rule as v3/v4 over the **full stored payload**, which
includes the server's `_actor_role`, `_role_in_agreement`, `_auth_method` and
`_authentication`. Check a non-null `dod_hash` as for v4.

What each view lets you check:

- **Owner raw rows** (`GET /rest/v1/events` with the owner's session): the
  full stored rows, so every check above, the payload digest included. Raw
  rows carry no completeness verdict; paginate as described above.
- **Delegated read** (`delegated-owner-read`): projected rows. The canonical
  inputs are given, but a payload is an allowlisted projection, so its digest
  can be recomputed only when nothing was withheld from it, and a legacy
  guest actor id is withheld. The `receipt` is what the offline verifier
  checks; it can be absent (`null`), and its verdict can be indeterminate. A
  `read_boundary` that says the read is complete is the issuing server's
  claim about its own read, not independent proof.
- **Guest version 2**: a `canonical` block per event (see "Guest response
  versions"). A guest can recompute the event hash and links, not the payload
  digest; `strict_verification` is the server's own check with full payloads.

### Guest response versions

**Status: versions 1 and 2 are both served.** A request without the
`response_version` query parameter gets version 1, the default. Exactly one
`?response_version=2` gets version 2. The later refusal of requests without
the parameter has not shipped; see the end of this section.

**Read version 1 with care.** Its `events[].integrity.trust_model`
says `"server_attested"` for every event with `canonical_version` ≥ 2 and
`"client_asserted"` below, and `chain.server_attested` / `chain.client_asserted`
count the same thing. Those values name the hash format only. They do not
identify who wrote an event: before 2026-09-24 any client could write that
format, actor and time included. Version 1's `actor.role` and `actor.label`
are derived from the recorded actor id and recorded payload fields, and are not
verified either.

Shape: a client asks for version 2 with the query parameter
`?response_version=2`; a version 2 body carries the integer
`"response_version": 2`, and a body without the field is version 1. A client
must refuse any other `response_version` value, or a body it cannot validate,
as an unsupported or invalid response — never read it as the nearest shape.
Response versions are separate from the version strings of downloaded
documents.

Version 2 changes, against version 1:

- `events[].integrity.trust_model` is **removed**. It was set from the hash
  format alone (`server_attested` for `canonical_version` ≥ 2,
  `client_asserted` below) and never identified who wrote an event. Read
  `integrity.canonical_version` and `canonical_version_supported` instead.
- `chain.server_attested` / `chain.client_asserted` are renamed
  `chain.events_format_v2_or_later` / `chain.events_format_below_v2`. Same
  counts, by `canonical_version >= 2`, including versions this build does not
  recognise.
- `events[].actor` is `{id, attribution: "as_recorded_not_verified",
  recorded_id_class}`, where `recorded_id_class` is one of
  `matches_contract_earner_id`, `guest_prefixed`, `other`, `missing`: a fact
  about the recorded string, not a role. `role` and `label` are removed.
- `events[].provenance` is new: `{writer: "unknown", basis: "none_recorded"}`
  on every event. No event carries per-event evidence of who wrote it.
- `events[].recorded_credential` is new. On a v5 row it copies the stored
  `payload._authentication.credential` when that is a nonblank string, and is
  null otherwise; on every other row it is null. A delegated write records
  `entry_agent_grant` there. The field repeats what the record states: the
  response does not validate the label, and it does not prove that a grant
  was used or who acted. `provenance` is unchanged beside it.
- `verification` notes no longer say authorship, timing or binding are
  "unaltered"; they say what a recomputation shows and what it does not.
- `chain.verified` **changes meaning**. In version 1 it checks only events in
  format 2 or later, and ignores payload checks, malformed events and agreement
  failures. In version 2 it is true only when the server's strict check passed
  every dimension (hash, link, payload, agreement, completeness) **and** the
  read is established: it began at the deal's first event and is proven to
  have reached its last. It equals
  `strict_verification.server.overall == "verified"`; a client must refuse a
  body where the two disagree. A trail version 1 calls verified can therefore
  be `false` in version 2.
- `chain.truncated` is true whenever the end of the read is not proven, not
  only at the 500-row cap. A page shorter than the cap is not taken as proof
  of the end; the server proves it with an exact count taken in the same
  statement as the read.
- For an ordinary event in formats 1 to 4 (null or absent `credential_id`
  and `issuer_kind`), the per-event `hash_valid`, `chain_linked` and
  `substance_valid`, and the `canonical` block, are unchanged.
- Every other event gets a `canonical` block that is an exact copy of the
  recorded values of the twelve format 5 inputs (the format 4 inputs plus
  `credential_id` and `issuer_kind`), except that `contract_id` comes from the
  deal the guest token resolves to when the row lacks it. That covers a row recorded as format 5,
  a row in an unsupported format, and a malformed row carrying a non-null
  credential id or issuer kind under another version. An input that is not
  recorded is absent, never synthesized as null; an input recorded as null
  stays null (a valid v5 row before acceptance has `agreement_hash: null`).
  A malformed authority-bearing row is reported unchecked, with
  `hash_valid`, `chain_linked` and `substance_valid` all `null`, and keeps its
  recorded authority values.
- Every event carries `integrity.strict`: the server's strict check of that
  event as `{kind, hash, link, payload, agreement}`, plus `reason` for an
  invalid event. Required in version 2.
- Every version 2 body carries `strict_verification`:
  `{server: {overall, dimensions, acceptance, read_boundary}, server_agreement,
  local_note}`. `overall` is `verified`, `failed` or `incomplete`, so a false
  `chain.verified` can be read as a proven failure or as a check that could
  not complete. `read_boundary` is `{start: "first_event", tail, recorded_count}`
  with `tail` one of `complete`, `truncated` or `unknown`. Required in version
  2; a version 1 body never carries it.
- These are the server's checks over the stored rows with their full
  payloads. From the response, a guest can recompute supported hashes, links
  and the agreement digest, but not the payload digest, so a guest's own
  result is incomplete at best. Identity, delivery, payment and an
  independent timestamp stay outside the proof.

Errors are JSON `{"error": ...}`. Credential refusals (`missing_guest_token`,
`invalid_guest_token`, `guest_token_expired`) come first and are unchanged.
After them, a single `response_version` value that is an unsigned integer
other than `2` (no leading zeros) is `400 unsupported_response_version`; a
duplicate, empty or otherwise malformed value is
`400 invalid_response_version`. A request without the parameter keeps
receiving version 1 until a later release, announced here at least seven days
ahead, after which it will be refused with `400 response_version_required`. That is a deliberate
interruption: a client reading version 1 field names from a version 2 body
could misreport a record.

Documents downloaded from TrustFlow before guest record 2.0 and owner export
2.0 contain the old labels: `trust_model` `"server_attested"` and the
`server_attested` count meant hash format v2 or later; `"client_asserted"` and
`client_asserted` meant below v2. Neither identified who wrote an event.
Downloaded files are unchanged, and this note cannot reach everyone who holds
one. The counterparty document 2.0 reports `NO_EVENTS_FORMAT_V2_OR_LATER` where
1.0 reported `NOT_SERVER_ATTESTED`; it is distinct from `NOT_VERIFIED`.

### Synthetic v4 reference vector

All strings below are exact UTF-8 preimages without a newline. These values are
fictional. Payload preimage: `{"note":"Done"}`; payload SHA-256:
`f18ebe1e0d7a693111ab8cfd8b4194740565c7abffaa8b26b1fe6fd21e565488`.
Agreement snapshot preimage:
`{"amount":1250,"currency":"CAD","deadline":null,"dod":["Translate"],"offered_by":"Example","performed_by":"creator","project_name":"Example","snapshot_version":1}`
Agreement SHA-256: `2e29fa574bd127507bdd992241d409062c4c1d254664934ad1326c9366b71f66`.
DoD preimage: `["Translate"]`; SHA-256: `1914672d421d9572fcfcda820a143c09908678597e48318cacdb9ea64b9a31cb`.
Event v4 preimage:
`{"id":"11111111-1111-4111-8111-111111111111","type":"performance.asserted","contract_id":"22222222-2222-4222-8222-222222222222","actor_id":"example","dod_hash":"1914672d421d9572fcfcda820a143c09908678597e48318cacdb9ea64b9a31cb","created_at":"2026-01-02T03:04:05.120Z","prev_hash":"GENESIS","payload_hash":"f18ebe1e0d7a693111ab8cfd8b4194740565c7abffaa8b26b1fe6fd21e565488","agreement_hash":"2e29fa574bd127507bdd992241d409062c4c1d254664934ad1326c9366b71f66"}`
Event SHA-256: `64f2596df8167c2aaee5bebc196e41e7d2beff164bd919c967fcdcd12771f776`.

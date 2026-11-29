# Delegated agent access

The owner of a deal can let an agent act on **that one deal** with an
owner-issued grant, instead of handing over their account session. The agent
never signs in. This guide covers that grant only; owner sessions and guest
capabilities are described in [llms.txt](/llms.txt).

> **Status: enabled in production since 2026-11-28.** The full grant
> lifecycle (issue, read, record, same-key replay, expiry, revoke) has been
> exercised end to end on the test environment. In production, the delegated
> routes have been checked only with requests they refuse: no production grant
> has yet been issued, used or revoked as a verification step.

## What a grant is

- **Issued by the deal's owner**, for one deal, with issuer kind
  `owner_account`. Both routes below accept only owner-issued grants.
- **Scopes:** any non-empty set of `read` and these event types:
  - `performance.asserted`
  - `performance.accepted`
  - `performance.rejected`
  - `payment.reported`
  - `payment.acknowledged`
  - `payment.disputed`

  Each event type is further limited by the owner's role on the deal and by
  the deal's state at the time of the write.
- **Not covered:** accepting an agreement, creating a deal, and issuing,
  listing or revoking grants. Those keep their existing credentials (the
  invitation and guest capability, or the owner's account session).
- **Expiry:** chosen by the owner, at most 30 days after issue.

## Getting a grant

The owner issues the grant while signed in to a verified, non-anonymous
account. The web app shows it **once**, as a single value:

```
<grant-id>.<secret>
```

- `<grant-id>` is a lowercase UUID.
- `<secret>` is 64 lowercase hex characters.
- The whole value is 101 characters.

(The issuing API itself returns the grant's metadata and the secret as two
separate fields; the web app joins them into this value.)

Keep it secret and don't log it. If it is lost, the owner revokes it and
issues a new one. While signed in, the owner can list and revoke the grants
they issued on that deal; nobody else can.

## Calling with a grant

HTTPS, JSON bodies, `Content-Type: application/json`. Send exactly these two
credentials, and **no `Authorization` header and no `x-guest-access-token`**:

| Header | Value |
|---|---|
| `apikey` | one of the project's active publishable keys (`sb_publishable_…`). Ask the service operator for it. It is a public project identifier, not an authority. |
| `x-trustflow-grant` | the grant value, exactly as shown |

The legacy anon key (a JWT) is not a publishable key and is refused here. A
bearer token of any kind (including the session bearer an SDK adds on its
own), a guest token, or a second grant makes the request mixed, and it is
refused. Once `x-trustflow-grant` is present, the request is a grant request:
it never falls back to owner or guest access, even when it is refused for its
body before the grant is checked.

A request the platform gateway rejects (for example, a missing or unknown
`apikey`) gets the gateway's own answer, not one of those below.

### Where a grant reads and writes

| Operation | Route | Scope needed |
|---|---|---|
| Read the deal | `POST /functions/v1/delegated-owner-read` | `read` |
| Record an event | `POST /functions/v1/log-event` | that event type |

### Read the deal

Body: exactly `{"contract_id": "<deal id>"}`, the deal id as a lowercase
UUID. Nothing else may be in the body.

The answer is a **bounded projection**, not the raw rows:

- `contract`, and `events` from the deal's first event in `created_at,id`
  order: at most 500 events, and at most 1 MiB of projected event array.
  There is no pagination.
- `read_boundary` says what was returned against the deal's total:
  `total_count`, `returned_count`, `truncated`, the caps, the `tail` event,
  and where the first acceptance sits (`acceptance_anchor`).
- `receipt` is a portable receipt for the offline verifier. It is `null`
  when no event was returned, and does not claim a complete history when the
  read was truncated.
- Each payload is an allowlisted projection of the stored payload, not
  always all of it. A legacy guest actor id is withheld, which leaves that
  event's hash impossible to recompute from the receipt (the verifier
  reports it as unavailable, so the receipt is incomplete).

### Record an event

Body:

```
{"type": "<event type>", "contract_id": "<deal id>", "payload": {…}, "idempotency_key": "<your key>"}
```

- **`contract_id`** is a lowercase UUID; any other form is refused as
  `delegation_refused`.
- **`payload`** is optional. If present it is `null` or a JSON object whose
  values are strings, safe integers, booleans, null, arrays and objects of
  these: no floats, no `\u0000`, no lone surrogates. Top-level keys starting
  with `_` are dropped; the server adds its own. Don't send `credential_id` or `issuer_kind`: the server
  derives authority from the grant.
- **`idempotency_key`** is optional, but send a nonempty string, one per
  intended event. Without one, a lost response cannot be retried safely
  (see below).

**Replays.** A request with a key already used on this deal returns the
original event (`200`, `"deduplicated": true`) only when the type is the
same, the same grant is still admitted, and the owner's role still permits
the type. The request must still pass the body checks above first, but the
payload is not compared with the stored one: a different valid payload under
the same key gets the original event back, not a new one. The same key under
a different type, grant or writer is `409 idempotency_key_in_use`; it never
records a second event.

**Retries.** A lost response does not mean nothing was recorded: the event
may have been committed before the connection failed.

- **If the original request carried a nonempty key:** after a network error
  or a `503`, resend the original request with that same key and the same
  grant, a bounded number of times. A committed event comes back as a replay.
- **If it carried no key:** do not resend it. The server has nothing to match
  a retry against, so a resend can record a second event. Absence alone never
  clears an ambiguous write: a read may be capped, and the original request
  may still be between its authorization and its insert, so even a complete
  read without the event cannot show that it will not commit. Resend only
  once you have established, independently of a read, that the first request
  ended without a commit. Otherwise stop and ask the owner to reconcile.
- Never add a key, change it, or switch to another grant to settle an
  ambiguous write.
- `409 chain_contention` can be transient. On `409 clock_skew` or
  `409 context_changed`, check the deal before trying again.

## Answers

Errors are JSON `{"error": "<word>"}`. These tables are not exhaustive: they
list the answers these routes give to a grant request.

### Read answers

| Route | Status | `error` | Meaning |
|---|---|---|---|
| read | 200 | — | the projection, `read_boundary` and `receipt` |
| read | 400 | `invalid_body` | the body is not exactly `{"contract_id": "<lowercase UUID>"}` |
| read | 403 | `delegation_refused` | refused, and deliberately uniform: no grant, an unknown, wrong, expired or revoked grant, the wrong deal, no `read` scope, a refused `apikey`, or mixed credentials |
| read | 405 | `method_not_allowed` | not a `POST` |
| read | 503 | `delegated_read_unavailable` | reading through grants is switched off, or the server is not fully deployed |
| read | 500 | `response_too_large` / `internal_error` | the whole answer would exceed 2 MiB, or a server fault; no deal data is returned |

### Record answers

| Route | Status | `error` | Meaning |
|---|---|---|---|
| record | 201 | — | recorded; `event` is the stored row, `"deduplicated": false` |
| record | 200 | — | a replay; `event` is the original row, `"deduplicated": true` |
| record | 400 | `invalid_body` / `missing_contract_id` | the body is not a JSON object, or has no deal id |
| record | 400 | `type_not_allowed` / `type_retired` / `type_is_server_recorded` | not a type any party may record |
| record | 400 | `dod_hash_is_server_derived` / `authority_is_server_derived` | the body carried `dod_hash`, `credential_id` or `issuer_kind` |
| record | 400 | `invalid_payload` / `invalid_idempotency_key` | the payload is outside the domain above, or the key is not a nonempty string |
| record | 413 | `payload_too_large` | the payload is over 16,384 characters as JSON text |
| record | 403 | `delegation_refused` | refused, and deliberately uniform: an unknown, wrong, expired or revoked grant, the wrong deal, a type outside the grant or outside the six above, a refused `apikey`, or mixed credentials |
| record | 403 | `wrong_party_for_event_type` | the owner's role on this deal may not record this type |
| record | 409 | `wrong_state_for_event_type` | the deal's state does not allow this type now |
| record | 409 | `idempotency_key_in_use` | the key is taken on this deal by another type, grant or writer |
| record | 409 | `accepted_version_missing` / `accepted_version_unreadable` / `accepted_version_unsupported` | the deal's accepted terms cannot be found, read, or built on by this route |
| record | 409 | `chain_contention` / `clock_skew` / `context_changed` | the deal changed or was busy while the event was being built |
| record | 503 | `delegated_append_unavailable` | recording through grants is switched off, closed for new writes, or the server is not fully deployed; an eligible replay can still succeed while only new writes are closed |
| record | 500 | `insert_failed` / `lookup_failed` / `internal_error` | a server fault |

A refusal for the owner's role or the deal's state is not a grant refusal:
the grant was admitted.

## What a delegated record shows

The service records the event when the request carried a live owner-issued
grant for that deal. The event hash (`hash_version` 5) binds the recorded
owner account id (as `actor_id`), the grant's id (`credential_id`) and its
issuer kind (`owner_account`), together with the event's other inputs. The
v5 recomputation rules are in
[the agent protocol](/agent-protocol.md#v5-delegated-events).

Recomputing the hash offline shows that those recorded inputs agree with the
digest. It does not independently show that anyone held the grant, that the
server authorized the request correctly, which agent or human sent it, what
they intended, or that a delivery or payment statement is true.

After a revocation commits, the grant authorizes nothing further, replays and
reads included. A request already authorized before then can still complete.

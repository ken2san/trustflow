#!/usr/bin/env node
// Builds the positive log audit's privacy input (Row 11, R11-6) from the run's
// own private fixture input, so nobody types the counterpart address.
//
//   env -i PATH="$PATH" HOME="$HOME" TF_CHANNEL_DIR=<private dir> \
//     node scripts/agents/accept-log-privacy.mjs
//
// Reads <dir>/fixture-input.json (0600, owned, no symlink, ≤64 KiB) and takes
// `invited_hirer_email`, the address the counterpart accepted with. If
// `counterpart_lookup.normalized_email` is present it must equal that address
// lower-cased and trimmed, or nothing is written. guest_tokens is empty: an
// ordinary delegated acceptance issues no guest access (both guest-access
// columns are NULL for the normal-02 run, per HANDOFF).
//
// Writes <dir>/privacy.json (0600, staged then linked, never overwritten). An
// existing privacy.json passes only if it holds exactly the same address
// (case-insensitively) and no guest tokens; otherwise the step fails
// (`existing_mismatch` / `existing_unreadable`) and stops the chain.
// Output: `privacy: READY` or a fixed label, never the address.

import path from 'node:path'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { ClientError, assertPrivateDir } from '../lib/delegatedClient.mjs'
import { publishAtomically } from './accept-log-intake.mjs'

export const PRIVACY_FILE = 'privacy.json'
const EMAIL_RE = /^[^\s@]{1,128}@[^\s@]{1,253}\.[^\s@]{2,63}$/

/** A 0600 regular file owned by this user, no symlink, no blocking, at most maxBytes; parsed as JSON. */
function readPrivateJson(file, label, maxBytes) {
  let fd
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch {
    throw new ClientError(`missing:${label}`)
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o600) throw new ClientError(`unsafe_file:${label}`)
    const buf = Buffer.alloc(maxBytes + 1)
    let n = 0
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null)
      if (got === 0) break
      n += got
      if (n > maxBytes) throw new ClientError(`oversized:${label}`)
    }
    return JSON.parse(buf.subarray(0, n).toString('utf8'))
  } catch (e) {
    throw e instanceof ClientError ? e : new ClientError(`malformed:${label}`)
  } finally {
    closeSync(fd)
  }
}

/** Build and publish privacy.json. Returns a label: 'published' or a refusal. */
export function writePrivacy({ dir: given }) {
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  const input = readPrivateJson(path.join(dir, 'fixture-input.json'), 'fixture-input.json', 65_536)
  const address = typeof input?.invited_hirer_email === 'string' ? input.invited_hirer_email.trim() : ''
  if (!EMAIL_RE.test(address)) return 'malformed:fixture-input.json'
  const normalized = input?.counterpart_lookup?.normalized_email
  if (normalized !== undefined && normalized !== address.toLowerCase()) return 'address_mismatch'
  const published = publishAtomically(dir, PRIVACY_FILE, JSON.stringify({ counterpart_address: address, guest_tokens: [] }))
  if (published !== 'bundle_exists') return published
  // An existing file is accepted only if it says exactly what would be written.
  let existing
  try { existing = readPrivateJson(path.join(dir, PRIVACY_FILE), PRIVACY_FILE, 65_536) } catch { return 'existing_unreadable' }
  const keys = existing && typeof existing === 'object' && !Array.isArray(existing) ? Object.keys(existing).sort() : []
  const same = keys.join(',') === 'counterpart_address,guest_tokens'
    && typeof existing.counterpart_address === 'string'
    && existing.counterpart_address.trim().toLowerCase() === address.toLowerCase()
    && Array.isArray(existing.guest_tokens) && existing.guest_tokens.length === 0
  return same ? 'exists_verified' : 'existing_mismatch'
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.umask(0o077)
    if (process.argv.length !== 2) throw new ClientError('usage: accept-log-privacy.mjs (no arguments)')
    const label = writePrivacy({ dir: process.env.TF_CHANNEL_DIR })
    if (label === 'published') console.log('privacy: READY')
    else if (label === 'exists_verified') console.log('privacy: EXISTS (verified to match)')
    else { console.log(`privacy: FAIL (${label})`); process.exit(1) }
  } catch (e) {
    console.error(e instanceof ClientError ? e.message : 'privacy input failed (unexpected error; nothing printed from it)')
    process.exit(1)
  }
}

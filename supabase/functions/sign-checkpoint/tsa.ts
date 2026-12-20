// RFC 3161 client for sign-checkpoint (design §4). The request is built by
// hand and the response is checked structurally (status, imprint, nonce,
// genTime); the TSA signature itself is verified offline by every verifier.
// No dependency.

import { verifyTimeStampToken, parseTimeStampResponse } from '../_shared/tsaVerify.ts'
import { TSA_PROFILES, type TsaProfile } from '../_shared/tsaProfiles.ts'
import { fromHex, toHex } from '../_shared/checkpointCanonical.ts'

/**
 * Kenji decision 4: FreeTSA primary; HTTPS fallback Sectigo (2026-12-08 10:40 AM
 * ET); DigiCert dropped (no working https endpoint). HTTPS only, redirects
 * refused. Each provider is a pinned profile in _shared/tsaProfiles.ts, shared
 * with the offline verifier (T469).
 */
export type Tsa = TsaProfile
export const TSAS: Tsa[] = TSA_PROFILES
/** A TSA response is a few KB; anything above this is refused while reading (retryable). */
export const MAX_RESPONSE_BYTES = 64 * 1024
const BACKOFF_MS = [2_000, 8_000]
const TIMEOUT_MS = 15_000

export interface Anchor { tsaUrl: string, tokenDerB64: string, genTime: string, chainPem: string }
export interface TsaDeps { fetch: typeof fetch, sleep: (ms: number) => Promise<void>, randomBytes: (n: number) => Uint8Array }
/** A wall-clock deadline (epoch ms on `now`): no attempt or backoff starts past it, and no request outlives it. */
export interface Deadline { until: number, now: () => number }

/** TimeStampReq v1, SHA-256 imprint, 8-byte positive nonce, certReq TRUE. */
export function timeStampRequest(digestHex: string, nonce: Uint8Array): Uint8Array<ArrayBuffer> {
  if (nonce.length !== 8 || nonce[0] < 0x01 || nonce[0] > 0x7f) throw new Error('nonce must be 8 bytes, first in 0x01–0x7f')
  return new Uint8Array([
    0x30, 0x43, 0x02, 0x01, 0x01,
    0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01, 0x05, 0x00,
    0x04, 0x20, ...fromHex(digestHex),
    0x02, 0x08, ...nonce,
    0x01, 0x01, 0xff,
  ])
}

/** TimeStampResp → the granted token's DER, or an error naming why not (schema-decoded, strict DER). */
export function tokenOfResponse(resp: Uint8Array): { token?: Uint8Array, error?: string } {
  return parseTimeStampResponse(resp)
}

function base64(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

/** The body, read in chunks and abandoned as soon as it exceeds `max` (null then). */
async function readBounded(res: Response, max: number): Promise<Uint8Array | null> {
  if (!res.body) return new Uint8Array(0)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > max) { await reader.cancel(); return null }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) { out.set(c, at); at += c.length }
  return out
}

/**
 * One fully verified timestamp for `digestHex`, trying each TSA up to three
 * times. A token is returned only after verifyTimeStampToken accepts it
 * (signature, imprint, chain to the pinned root at genTime); anything less is
 * an error and the checkpoint stays pending. Null if no TSA gave one, or
 * if `deadline` was reached first (T474).
 */
export async function anchorDigest(digestHex: string, deps: TsaDeps, tsas: Tsa[] = TSAS, deadline?: Deadline): Promise<{ anchor: Anchor | null, errors: string[] }> {
  const errors: string[] = []
  const left = () => (deadline ? deadline.until - deadline.now() : Infinity)
  for (const profile of tsas) {
    const { url } = profile
    if (!url.startsWith('https://')) { errors.push(`${url}: cleartext TSA refused`); continue }
    for (let attempt = 0; attempt < 3; attempt++) {
      const wait = attempt > 0 ? BACKOFF_MS[attempt - 1] : 0
      if (left() <= wait) { errors.push(`${url}: deadline reached`); return { anchor: null, errors } }
      if (wait) await deps.sleep(wait)
      const nonce = deps.randomBytes(8)
      nonce[0] = (nonce[0] % 0x7f) + 1
      try {
        const res = await deps.fetch(url, {
          method: 'POST', headers: { 'Content-Type': 'application/timestamp-query' },
          body: timeStampRequest(digestHex, nonce), signal: AbortSignal.timeout(Math.max(1, Math.min(TIMEOUT_MS, left()))), redirect: 'manual',
        })
        // A redirect could move the exchange off HTTPS or to another host: never follow it.
        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) { errors.push(`${url}: redirect refused (HTTP ${res.status})`); continue }
        if (!res.ok) { errors.push(`${url}: HTTP ${res.status}`); continue }
        const body = await readBounded(res, MAX_RESPONSE_BYTES)
        if (!body) { errors.push(`${url}: response larger than ${MAX_RESPONSE_BYTES} bytes refused`); continue }
        const { token, error } = tokenOfResponse(body)
        if (!token) { errors.push(`${url}: ${error}`); continue }
        const verdict = await verifyTimeStampToken(token, digestHex, profile)
        if (!verdict.ok) { errors.push(`${url}: token not verified: ${verdict.reason}`); continue }
        if (verdict.nonce !== toHex(nonce).replace(/^(00)+(?=.)/, '')) { errors.push(`${url}: nonce mismatch`); continue }
        return { anchor: { tsaUrl: url, tokenDerB64: base64(token), genTime: verdict.genTime, chainPem: verdict.certificatesPem }, errors }
      } catch (e) {
        errors.push(`${url}: ${(e as Error).message}`)
      }
    }
  }
  return { anchor: null, errors }
}

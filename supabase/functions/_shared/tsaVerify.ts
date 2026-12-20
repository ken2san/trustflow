// supabase/functions/_shared/tsaVerify.ts
//
// RFC 3161 TimeStampToken verification under a narrowly pinned TSA profile
// (_shared/tsaProfiles.ts). sign-checkpoint (before recording an anchor) and
// the offline verifier (scripts/verify-receipt.mjs) both call this module with
// the same profile and the same input (the token alone).
//
// Parsing (T471): every structure is decoded by the @peculiar/asn1-* schema
// classes (pinned 3.1.0, one maintained family, Deno and Node), never by hand.
// DER strictness is enforced by re-serialising each decoded structure and
// requiring the exact input bytes back: BER, non-minimal lengths or integers,
// trailing bytes, duplicate or reordered fields, non-canonical times and
// explicitly encoded DEFAULT values (the serializer omits a value equal to its
// DEFAULT) all fail that comparison. The serializer keeps SET OF elements in
// the order given, so canonical SET OF order (X.690 11.6) is checked
// separately (T473): every universal SET OF, and the signed attributes. The one
// exception is SignedData.certificates: an unsigned bag whose order carries no
// meaning here (the path is chosen by pinned SPKI), which a real approved TSA
// (Sectigo) emits unsorted. Opaque payloads the policy interprets (TSTInfo,
// signed-attribute values, certificate extensions, ECDSA signatures, the
// response envelope) get their own schema parse and the same round trip.
//
// Policy on top (unchanged from T469): the signer certificate → the profile's
// intermediates (by SPKI SHA-256, in order) → the profile's root; a fixed set
// of extensions (each once; only basicConstraints/keyUsage/extKeyUsage may be
// critical); signer EKU exactly id-kp-timeStamping and critical; issuer CA,
// keyCertSign, pathLen and timeStamping EKU rules; validity at genTime; unique
// single-valued CMS attributes; digest/signature algorithm agreement; ESS
// certificate identifier fully checked. Revocation is not checked (v1).

import { AsnParser, AsnSerializer, AsnProp, OctetString } from '@peculiar/asn1-schema'
import { ContentInfo, SignedData, id_signedData } from '@peculiar/asn1-cms'
import { TSTInfo, TimeStampResp, id_ct_tstInfo } from '@peculiar/asn1-tsp'
import {
  Certificate, BasicConstraints, KeyUsage, KeyUsageFlags, ExtendedKeyUsage, SubjectKeyIdentifier, AuthorityKeyIdentifier,
  CRLDistributionPoints, AuthorityInfoAccessSyntax, CertificatePolicies, Name, AlgorithmIdentifier, PolicyInformation,
  id_ce_basicConstraints, id_ce_keyUsage, id_ce_extKeyUsage, id_ce_subjectKeyIdentifier, id_ce_authorityKeyIdentifier,
  id_ce_cRLDistributionPoints, id_ce_certificatePolicies, id_pe_authorityInfoAccess,
} from '@peculiar/asn1-x509'
import { SigningCertificate, IssuerSerial, id_aa_signingCertificate, id_aa_signingCertificateV2 } from '@peculiar/asn1-ess'
import { ECDSASigValue, ECParameters } from '@peculiar/asn1-ecc'
import { toHex } from './checkpointCanonical.ts'
import type { TsaProfile } from './tsaProfiles.ts'

const OID = {
  sha1: '1.3.14.3.2.26', sha256: '2.16.840.1.101.3.4.2.1', sha384: '2.16.840.1.101.3.4.2.2', sha512: '2.16.840.1.101.3.4.2.3',
  rsaEncryption: '1.2.840.113549.1.1.1', sha256Rsa: '1.2.840.113549.1.1.11', sha384Rsa: '1.2.840.113549.1.1.12', sha512Rsa: '1.2.840.113549.1.1.13',
  ecdsaSha256: '1.2.840.10045.4.3.2', ecdsaSha384: '1.2.840.10045.4.3.3', ecdsaSha512: '1.2.840.10045.4.3.4',
  ecPublicKey: '1.2.840.10045.2.1', p256: '1.2.840.10045.3.1.7', p384: '1.3.132.0.34',
  contentType: '1.2.840.113549.1.9.3', messageDigest: '1.2.840.113549.1.9.4',
  timeStamping: '1.3.6.1.5.5.7.3.8', anyExtendedKeyUsage: '2.5.29.37.0',
}
/** Each allowed extension and the schema its value must round-trip through. */
const EXTENSION_SCHEMA: Record<string, new () => object> = {
  [id_ce_basicConstraints]: BasicConstraints, [id_ce_keyUsage]: KeyUsage, [id_ce_extKeyUsage]: ExtendedKeyUsage,
  [id_ce_subjectKeyIdentifier]: SubjectKeyIdentifier, [id_ce_authorityKeyIdentifier]: AuthorityKeyIdentifier,
  [id_ce_cRLDistributionPoints]: CRLDistributionPoints, [id_ce_certificatePolicies]: CertificatePolicies,
  [id_pe_authorityInfoAccess]: AuthorityInfoAccessSyntax,
}
const CRITICAL_OK = new Set([id_ce_basicConstraints, id_ce_keyUsage, id_ce_extKeyUsage])
const HASH: Record<string, string> = { [OID.sha256]: 'SHA-256', [OID.sha384]: 'SHA-384', [OID.sha512]: 'SHA-512' }
const SIG: Record<string, { kind: 'rsa' | 'ecdsa', hash: string }> = {
  [OID.sha256Rsa]: { kind: 'rsa', hash: 'SHA-256' }, [OID.sha384Rsa]: { kind: 'rsa', hash: 'SHA-384' }, [OID.sha512Rsa]: { kind: 'rsa', hash: 'SHA-512' },
  [OID.ecdsaSha256]: { kind: 'ecdsa', hash: 'SHA-256' }, [OID.ecdsaSha384]: { kind: 'ecdsa', hash: 'SHA-384' }, [OID.ecdsaSha512]: { kind: 'ecdsa', hash: 'SHA-512' },
}
const SINGLE_VALUED = [OID.contentType, OID.messageDigest, id_aa_signingCertificate, id_aa_signingCertificateV2]
const DER_NULL = new Uint8Array([0x05, 0x00])
/** DER of OBJECT IDENTIFIER id-ct-TSTInfo (1.2.840.113549.1.9.16.1.4). */
const DER_TSTINFO_OID = new Uint8Array([0x06, 0x0b, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x10, 0x01, 0x04])

/**
 * ESSCertIDv2 / SigningCertificateV2 (RFC 5035). @peculiar/asn1-ess 3.1.0 marks
 * hashAlgorithm with a DEFAULT but not optional, so it rejects tokens that omit
 * it (as OpenSSL does). Same structure, declared here with hashAlgorithm
 * optional (absent = SHA-256), via AsnProp without decorator syntax.
 */
class EssCertIdV2 {
  hashAlgorithm?: AlgorithmIdentifier
  certHash = new OctetString()
  issuerSerial?: IssuerSerial
}
AsnProp({ type: AlgorithmIdentifier, optional: true })(EssCertIdV2.prototype, 'hashAlgorithm')
AsnProp({ type: OctetString })(EssCertIdV2.prototype, 'certHash')
AsnProp({ type: IssuerSerial, optional: true })(EssCertIdV2.prototype, 'issuerSerial')
class SigningCertificateV2 {
  certs: EssCertIdV2[] = []
  policies?: PolicyInformation[]
}
AsnProp({ type: EssCertIdV2, repeated: 'sequence' })(SigningCertificateV2.prototype, 'certs')
AsnProp({ type: PolicyInformation, repeated: 'sequence', optional: true })(SigningCertificateV2.prototype, 'policies')

type Bytes = Uint8Array<ArrayBuffer>
class Refused extends Error {}
const refuse = (reason: string): never => { throw new Refused(reason) }
const u8 = (b: ArrayBuffer | ArrayBufferView): Bytes =>
  b instanceof ArrayBuffer ? new Uint8Array(b.slice(0)) : new Uint8Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)) as Bytes
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])
const digest = async (alg: string, data: Bytes) => new Uint8Array(await crypto.subtle.digest(alg, data))

/** X.690 11.6: DER SET OF elements ascend as octet strings, the shorter padded with trailing zeros. */
function setOfOrdered(elements: Uint8Array[], what: string): void {
  for (let i = 1; i < elements.length; i++) {
    const [a, b] = [elements[i - 1], elements[i]]
    for (let j = 0; j < Math.max(a.length, b.length); j++) {
      const d = (a[j] ?? 0) - (b[j] ?? 0)
      if (d < 0) break
      if (d > 0) refuse(`${what} is not in DER SET OF order`)
    }
  }
}

/** Every universal SET (tag 0x31) in an already round-tripped DER value must be in SET OF order. */
function canonicalSets(b: Bytes, what: string): void {
  const walk = (at: number, end: number): void => {
    while (at < end) {
      const tag = b[at]
      if ((tag & 0x1f) === 0x1f) refuse(`${what} uses a multi-byte tag`)
      let len = b[at + 1]
      let start = at + 2
      if (len & 0x80) {
        const n = len & 0x7f
        len = 0
        for (let i = 0; i < n; i++) len = len * 256 + b[start + i]
        start += n
      }
      const stop = start + len
      if (stop > end) refuse(`${what} is not valid ASN.1 (length overrun)`)
      if (tag & 0x20) {
        if (tag === 0x31) {
          const elements: Uint8Array[] = []
          walkChildren(start, stop, elements)
          setOfOrdered(elements, `${what} SET`)
        }
        walk(start, stop)
      }
      at = stop
    }
  }
  const walkChildren = (at: number, end: number, into: Uint8Array[]): void => {
    while (at < end) {
      let len = b[at + 1]
      let start = at + 2
      if (len & 0x80) {
        const n = len & 0x7f
        len = 0
        for (let i = 0; i < n; i++) len = len * 256 + b[start + i]
        start += n
      }
      into.push(b.subarray(at, start + len))
      at = start + len
    }
  }
  walk(0, b.length)
}

/** Decode with a schema, then require the exact bytes back: strict DER, no trailing data, canonical SET OF order. */
function strict<T>(bytes: ArrayBuffer | ArrayBufferView, type: new () => T, what: string): T {
  let value: T
  try {
    value = AsnParser.parse(u8(bytes), type)
  } catch (e) {
    return refuse(`${what} is not valid ASN.1 (${(e as Error).message})`)
  }
  if (!eq(u8(AsnSerializer.serialize(value)), u8(bytes))) refuse(`${what} is not strict DER`)
  canonicalSets(u8(bytes), what)
  return value
}

/** DER SET wrapping already-encoded elements (encoding only, used for the CMS signed-attributes input). */
function derSet(parts: Bytes[]): Bytes {
  const n = parts.reduce((t, p) => t + p.length, 0)
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : n < 0x10000 ? [0x82, n >> 8, n & 0xff] : [0x83, n >> 16, (n >> 8) & 0xff, n & 0xff]
  const out = new Uint8Array(1 + len.length + n)
  out.set([0x31, ...len], 0)
  let at = 1 + len.length
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

/**
 * DER INTEGER contents must be minimal (no redundant leading 0x00/0xFF). asn1js
 * keeps INTEGER bytes as given, so the schema round trip does not catch this.
 */
function minimalInt(n: Uint8Array, what: string): void {
  if (n.length === 0) refuse(`${what} is empty`)
  if (n.length > 1 && ((n[0] === 0x00 && !(n[1] & 0x80)) || (n[0] === 0xff && (n[1] & 0x80)))) refuse(`${what} is not minimally encoded`)
}

/** An INTEGER the library hands back as a number, a decimal string (4+ bytes) or raw bytes, as a non-negative BigInt. */
function intValue(v: number | string | ArrayBuffer): bigint {
  if (typeof v === 'number' || typeof v === 'string') {
    const n = BigInt(v)
    if (n < 0n) refuse('negative INTEGER')
    return n
  }
  const b = u8(v)
  minimalInt(b, 'INTEGER')
  if (b[0] & 0x80) refuse('negative INTEGER')
  return BigInt(`0x${toHex(b) || '0'}`)
}

/** AlgorithmIdentifier parameters must be absent or DER NULL. */
function paramsAbsentOrNull(a: AlgorithmIdentifier, what: string): void {
  if (a.parameters !== null && a.parameters !== undefined && !eq(u8(a.parameters), DER_NULL)) refuse(`${what} has unexpected parameters`)
}

interface Cert {
  der: Bytes, tbs: Bytes, serial: string, issuer: string, subject: string, notBefore: number, notAfter: number,
  spki: Bytes, spkiSha256: string, spkiAlg: string, curve: string | null, sigAlg: string, signature: Bytes,
  ekus: string[] | null, ekuCritical: boolean, isCA: boolean, pathLen: number | null, keyUsage: number | null,
  ski: string | null, extensionProblem: string | null, selfIssued: boolean,
}

const nameHex = (n: Name) => toHex(u8(AsnSerializer.serialize(n)))

async function parseCert(der: Bytes): Promise<Cert> {
  const c = strict(der, Certificate, 'certificate')
  const tbs = c.tbsCertificate
  const spkiInfo = tbs.subjectPublicKeyInfo
  const spki = u8(AsnSerializer.serialize(spkiInfo))
  let curve: string | null = null
  if (spkiInfo.algorithm.algorithm === OID.ecPublicKey) {
    const params = spkiInfo.algorithm.parameters ?? refuse('EC key without curve parameters')
    curve = strict(params, ECParameters, 'EC parameters').namedCurve ?? refuse('EC key without a named curve')
  }
  const out: Cert = {
    der, tbs: u8(c.tbsCertificateRaw ?? AsnSerializer.serialize(tbs)), serial: (minimalInt(u8(tbs.serialNumber), 'certificate serial'), toHex(u8(tbs.serialNumber))),
    issuer: nameHex(tbs.issuer), subject: nameHex(tbs.subject),
    notBefore: tbs.validity.notBefore.getTime().getTime(), notAfter: tbs.validity.notAfter.getTime().getTime(),
    spki, spkiSha256: toHex(await digest('SHA-256', spki)), spkiAlg: spkiInfo.algorithm.algorithm, curve,
    sigAlg: c.signatureAlgorithm.algorithm, signature: u8(c.signatureValue),
    ekus: null, ekuCritical: false, isCA: false, pathLen: null, keyUsage: null, ski: null, extensionProblem: null, selfIssued: false,
  }
  out.selfIssued = out.issuer === out.subject
  if (!eq(u8(AsnSerializer.serialize(c.signatureAlgorithm)), u8(AsnSerializer.serialize(tbs.signature)))) {
    out.extensionProblem = 'certificate signature algorithm differs from the TBS signature field'
  }
  const seen = new Set<string>()
  for (const ext of tbs.extensions ?? []) {
    const oid = ext.extnID
    if (seen.has(oid)) { out.extensionProblem ??= `duplicate extension ${oid}`; continue }
    seen.add(oid)
    const schema = EXTENSION_SCHEMA[oid]
    if (!schema) { out.extensionProblem ??= `extension ${oid} is outside the TSA profile`; continue }
    if (ext.critical && !CRITICAL_OK.has(oid)) { out.extensionProblem ??= `critical extension ${oid} is not processed`; continue }
    const value = strict(ext.extnValue.buffer, schema, `extension ${oid}`)
    if (oid === id_ce_extKeyUsage) { out.ekus = [...(value as ExtendedKeyUsage)]; out.ekuCritical = ext.critical }
    if (oid === id_ce_basicConstraints) {
      const bc = value as BasicConstraints
      out.isCA = bc.cA
      out.pathLen = bc.pathLenConstraint ?? null
    }
    if (oid === id_ce_keyUsage) out.keyUsage = (value as KeyUsage).toNumber()
    if (oid === id_ce_subjectKeyIdentifier) out.ski = toHex(u8((value as SubjectKeyIdentifier).buffer))
  }
  return out
}

/** ECDSA-Sig-Value → raw r‖s: strict DER, two positive integers within the curve size. */
function ecdsaRaw(sig: Bytes, size: number): Bytes {
  const v = strict(sig, ECDSASigValue, 'ECDSA signature')
  const out = new Uint8Array(size * 2)
  for (const [i, n] of [u8(v.r), u8(v.s)].entries()) {
    minimalInt(n, 'ECDSA integer')
    if (n[0] & 0x80) refuse('ECDSA integer is not positive')
    const y = n[0] === 0 ? n.subarray(1) : n
    if (y.length === 0 || y.length > size || y.every(b => b === 0)) refuse('ECDSA integer out of range')
    out.set(y, i * size + size - y.length)
  }
  return out
}

async function verifySignature(key: Cert, alg: { kind: 'rsa' | 'ecdsa', hash: string }, signature: Bytes, data: Bytes): Promise<boolean> {
  try {
    if (alg.kind === 'rsa') {
      if (key.spkiAlg !== OID.rsaEncryption) return false
      const k = await crypto.subtle.importKey('spki', key.spki, { name: 'RSASSA-PKCS1-v1_5', hash: alg.hash }, false, ['verify'])
      return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', k, signature, data)
    }
    if (key.spkiAlg !== OID.ecPublicKey) return false
    const curve = key.curve === OID.p256 ? 'P-256' : key.curve === OID.p384 ? 'P-384' : null
    if (!curve) return false
    const raw = ecdsaRaw(signature, curve === 'P-256' ? 32 : 48)
    const k = await crypto.subtle.importKey('spki', key.spki, { name: 'ECDSA', namedCurve: curve }, false, ['verify'])
    return await crypto.subtle.verify({ name: 'ECDSA', hash: alg.hash }, k, raw, data)
  } catch (e) {
    if (e instanceof Refused) throw e
    return false
  }
}

export function pemToDer(pem: string): Bytes[] {
  return [...pem.matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)]
    .map(m => Uint8Array.from(atob(m[1].replace(/\s+/g, '')), c => c.charCodeAt(0)))
}

function pem(der: Uint8Array): string {
  let bin = ''
  for (const b of der) bin += String.fromCharCode(b)
  return `-----BEGIN CERTIFICATE-----\n${btoa(bin).replace(/(.{64})/g, '$1\n').replace(/\n$/, '')}\n-----END CERTIFICATE-----\n`
}

/** SPKI SHA-256 of each certificate in a PEM (to pin, and to match a user-supplied root). */
export async function spkiSha256sOfPem(pemText: string): Promise<string[]> {
  return Promise.all(pemToDer(pemText).map(async der => (await parseCert(der)).spkiSha256))
}

// ── Path under the pinned profile ───────────────────────────────────────────

function checkSigner(c: Cert): void {
  if (!c.ekus || c.ekus.length !== 1 || c.ekus[0] !== OID.timeStamping) refuse('signer EKU is not exactly id-kp-timeStamping')
  if (!c.ekuCritical) refuse('signer EKU is not critical')
  if (c.isCA) refuse('signer is a CA certificate')
  const allowed = KeyUsageFlags.digitalSignature | KeyUsageFlags.nonRepudiation
  if (c.keyUsage !== null && (c.keyUsage === 0 || (c.keyUsage & ~allowed) !== 0)) refuse('signer keyUsage is not digitalSignature/nonRepudiation')
}

/** `below`: non-self-issued CA certificates between this issuer and the signer. */
function checkIssuer(c: Cert, below: number): void {
  if (!c.isCA) refuse('issuer is not a CA')
  if (c.keyUsage !== null && !(c.keyUsage & KeyUsageFlags.keyCertSign)) refuse('issuer keyUsage lacks keyCertSign')
  if (c.pathLen !== null && below > c.pathLen) refuse('issuer pathLenConstraint exceeded')
  if (c.ekus && !c.ekus.includes(OID.timeStamping) && !c.ekus.includes(OID.anyExtendedKeyUsage)) refuse('issuer EKU does not allow timeStamping')
}

function checkCommon(c: Cert, atMs: number): void {
  if (c.extensionProblem) refuse(c.extensionProblem)
  if (!(c.notBefore <= atMs && atMs <= c.notAfter)) refuse(`certificate not valid at ${new Date(atMs).toISOString()}`)
}

/** Pinned steps from the signer up; at each step only certificates with the pinned SPKI are candidates. */
async function walkPinned(current: Cert, step: number, below: number, pins: string[], certs: Cert[], root: Cert, atMs: number): Promise<void> {
  const alg = SIG[current.sigAlg] ?? refuse('unsupported certificate signature algorithm')
  if (step === pins.length) {
    if (root.subject !== current.issuer || !await verifySignature(root, alg, current.signature, current.tbs)) refuse('path does not end at the pinned root')
    checkCommon(root, atMs)
    checkIssuer(root, below)
    return
  }
  const candidates = certs.filter(c => c.spkiSha256 === pins[step] && c.subject === current.issuer)
  let last = `no certificate with the pinned SPKI for step ${step + 1}`
  for (const c of candidates) {
    try {
      if (!await verifySignature(c, alg, current.signature, current.tbs)) refuse('pinned intermediate does not verify the certificate below it')
      checkCommon(c, atMs)
      checkIssuer(c, below)
      await walkPinned(c, step + 1, below + (c.selfIssued ? 0 : 1), pins, certs, root, atMs)
      return
    } catch (e) {
      if (!(e instanceof Refused)) throw e
      last = e.message
    }
  }
  refuse(last)
}

// ── ESS signing-certificate attribute ───────────────────────────────────────

/** The first ESSCertID(v2) must name the signer: hash, and issuer/serial when present. */
async function checkEss(oid: string, value: ArrayBuffer, signer: Cert, signerCert: Certificate): Promise<void> {
  const v2 = oid === id_aa_signingCertificateV2
  const parsed = v2 ? strict(value, SigningCertificateV2, 'ESS signingCertificateV2') : strict(value, SigningCertificate, 'ESS signingCertificate')
  const first = parsed.certs[0] ?? refuse('ESS attribute names no certificate')
  /**
   * hashAlgorithm DEFAULT sha256 (RFC 5035): absent means SHA-256, and DER
   * forbids encoding the DEFAULT (with or without NULL parameters) explicitly.
   * The local schema has no DEFAULT, so the round trip cannot catch it: checked
   * here on EVERY ESSCertIDv2 (T475), not only the one that names the signer.
   */
  const hashOf = (id: EssCertIdV2, i: number): string => {
    const alg = id.hashAlgorithm
    if (!alg) return 'SHA-256'
    const what = i === 0 ? 'ESS hash algorithm' : `ESS hash algorithm (entry ${i + 1})`
    if (alg.algorithm === OID.sha256) refuse(`${what} explicitly encodes its DEFAULT (SHA-256)`)
    const name = HASH[alg.algorithm] ?? refuse(`${what} unsupported`)
    paramsAbsentOrNull(alg, what)
    return name
  }
  let hashName = 'SHA-1'
  if (v2) {
    const ids = parsed.certs as EssCertIdV2[]
    hashName = hashOf(ids[0], 0)
    ids.slice(1).forEach((id, i) => hashOf(id, i + 1))
  }
  if (!eq(u8(first.certHash.buffer), await digest(hashName, signer.der))) refuse('ESS certificate hash does not name the signer')
  const is = first.issuerSerial
  if (is) {
    if (intValue(is.serialNumber as number | string | ArrayBuffer) !== intValue(u8(signerCert.tbsCertificate.serialNumber).buffer)) {
      refuse('ESS issuerSerial serial does not match the signer')
    }
    const names = is.issuer.filter(g => g.directoryName)
    if (names.length !== is.issuer.length || !names.some(g => nameHex(g.directoryName as Name) === nameHex(signerCert.tbsCertificate.issuer))) {
      refuse('ESS issuerSerial issuer does not match the signer')
    }
  }
}

// ── Token ───────────────────────────────────────────────────────────────────

export type TokenVerdict =
  | { ok: true, genTime: string, nonce: string | null, certificatesPem: string }
  | { ok: false, reason: string }
export interface VerifyTokenOptions {
  /** Validation time in epoch ms; defaults to the token's genTime. */
  at?: number
}

/** Verify a TimeStampToken for `digestHex` under one pinned TSA profile. */
export async function verifyTimeStampToken(token: Uint8Array, digestHex: string, profile: TsaProfile, opts: VerifyTokenOptions = {}): Promise<TokenVerdict> {
  try {
    const ci = strict(token, ContentInfo, 'ContentInfo')
    if (ci.contentType !== id_signedData) refuse('not CMS SignedData')
    const sd = strict(ci.content, SignedData, 'SignedData')
    if (sd.encapContentInfo.eContentType !== id_ct_tstInfo) refuse('content is not TSTInfo')
    const eContent = sd.encapContentInfo.eContent?.single ?? refuse('no TSTInfo')
    const tstBytes = u8(eContent.buffer)
    const tst = strict(tstBytes, TSTInfo, 'TSTInfo')
    if (tst.messageImprint.hashAlgorithm.algorithm !== OID.sha256) refuse('imprint is not SHA-256')
    paramsAbsentOrNull(tst.messageImprint.hashAlgorithm, 'imprint hash algorithm')
    if (toHex(u8(tst.messageImprint.hashedMessage.buffer)) !== digestHex) refuse('imprint is another digest')
    const genTime = tst.genTime.toISOString()
    const atMs = opts.at ?? tst.genTime.getTime()
    const nonce = tst.nonce ? toHex(u8(tst.nonce)).replace(/^(00)+(?=.)/, '') : null

    if (sd.crls && sd.crls.length) refuse('CRLs in the token are outside the TSA profile')
    const parsedCerts: Certificate[] = []
    for (const choice of sd.certificates ?? []) parsedCerts.push(choice.certificate ?? refuse('non-X.509 certificate choice'))
    const certDers = parsedCerts.map(c => u8(AsnSerializer.serialize(c)))
    const certs = await Promise.all(certDers.map(parseCert))

    if (sd.signerInfos.length !== 1) refuse('expected exactly one SignerInfo')
    const si = sd.signerInfos[0]
    const digestOid = si.digestAlgorithm.algorithm
    const hashName = HASH[digestOid] ?? refuse('unsupported digest algorithm')
    paramsAbsentOrNull(si.digestAlgorithm, 'digest algorithm')
    if (!sd.digestAlgorithms.some(a => a.algorithm === digestOid)) refuse('digest algorithm not listed in SignedData.digestAlgorithms')
    const sigOid = si.signatureAlgorithm.algorithm
    const sigAlg = sigOid === OID.rsaEncryption ? { kind: 'rsa' as const, hash: hashName } : SIG[sigOid] ?? refuse('unsupported signature algorithm')
    if (sigAlg.hash !== hashName) refuse('signature algorithm hash disagrees with the digest algorithm')
    if (sigAlg.kind === 'rsa') paramsAbsentOrNull(si.signatureAlgorithm, 'signature algorithm')
    else if (si.signatureAlgorithm.parameters) refuse('ECDSA signature algorithm has parameters')

    let index = -1
    if (si.sid.issuerAndSerialNumber) {
      const want = si.sid.issuerAndSerialNumber
      index = certs.findIndex(c => c.issuer === nameHex(want.issuer) && c.serial === toHex(u8(want.serialNumber)))
    } else if (si.sid.subjectKeyIdentifier) {
      const ski = toHex(u8(si.sid.subjectKeyIdentifier.buffer))
      index = certs.findIndex(c => c.ski === ski)
    }
    if (index < 0) refuse('signer certificate not in the token')
    const signer = certs[index]

    // Signed attributes: unique OIDs; the four that matter single-valued and fully parsed.
    const attrs = si.signedAttrs ?? refuse('no signed attributes')
    const seen = new Set<string>()
    let contentTypeOk = false, digestOk = false, essOk = false
    for (const a of attrs) {
      if (seen.has(a.attrType)) refuse(`duplicate signed attribute ${a.attrType}`)
      seen.add(a.attrType)
      if (SINGLE_VALUED.includes(a.attrType) && a.attrValues.length !== 1) refuse(`signed attribute ${a.attrType} must have exactly one value`)
      const value = a.attrValues[0]
      if (a.attrType === OID.contentType) contentTypeOk = eq(u8(value), DER_TSTINFO_OID)
      if (a.attrType === OID.messageDigest) {
        digestOk = eq(u8(strict(value, OctetString, 'messageDigest').buffer), await digest(hashName, tstBytes))
      }
      if (a.attrType === id_aa_signingCertificate || a.attrType === id_aa_signingCertificateV2) {
        await checkEss(a.attrType, value, signer, parsedCerts[index])
        essOk = true
      }
    }
    const attrDers = attrs.map(a => u8(AsnSerializer.serialize(a)))
    setOfOrdered(attrDers, 'signed attribute SET')
    if (!contentTypeOk) refuse('contentType is not TSTInfo')
    if (!digestOk) refuse('messageDigest does not match TSTInfo')
    if (!essOk) refuse('signing-certificate attribute missing')

    // Signature over DER(SET OF signed attributes). The SignedData round trip above
    // proved the re-serialised attributes are the original bytes, in order.
    const signedAttrs = derSet(attrDers)
    if (!await verifySignature(signer, sigAlg, u8(si.signature.buffer), signedAttrs)) refuse('CMS signature invalid')

    checkSigner(signer)
    checkCommon(signer, atMs)
    const [rootDer] = pemToDer(profile.rootPem)
    await walkPinned(signer, 0, 0, profile.intermediateSpkiSha256, certs, await parseCert(rootDer ?? refuse('profile has no root')), atMs)
    return { ok: true, genTime, nonce, certificatesPem: certDers.map(pem).join('') }
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.message }
    return { ok: false, reason: `malformed token: ${(e as Error).message}` }
  }
}

/** A TimeStampResp envelope, strictly decoded: the granted token's DER, or why not. */
export function parseTimeStampResponse(resp: Uint8Array): { token?: Uint8Array, error?: string } {
  try {
    const r = strict(resp, TimeStampResp, 'TimeStampResp')
    const status = r.status.status
    if (status !== 0 && status !== 1) return { error: `TSA status ${status}` }
    if (!r.timeStampToken) return { error: 'granted but no token' }
    return { token: u8(AsnSerializer.serialize(r.timeStampToken)) }
  } catch (e) {
    return { error: e instanceof Refused ? e.message : `malformed response: ${(e as Error).message}` }
  }
}

/**
 * The offline verifier's anchor check (scripts/verify-receipt.mjs): the same
 * verifyTimeStampToken, with the one profile the anchor's declared endpoint
 * names, and only if the user's own, independently obtained root matches that
 * profile's root. The input is the token alone, as in the signer.
 */
export async function checkAnchorAgainstProfile(token: Uint8Array, digestHex: string, profile: TsaProfile, userRootsPem: string,
  nowMs: number): Promise<{ result: 'ok' | 'invalid' | 'not_checked', detail?: string, invalidNow?: boolean }> {
  let userRoots: Set<string>
  try { userRoots = new Set(await spkiSha256sOfPem(userRootsPem)) } catch { return { result: 'not_checked', detail: '--tsa-root is not a certificate PEM' } }
  const [rootSpki] = await spkiSha256sOfPem(profile.rootPem)
  if (!userRoots.has(rootSpki)) return { result: 'not_checked', detail: `--tsa-root does not match the pinned root for ${profile.name}` }
  const atGenTime = await verifyTimeStampToken(token, digestHex, profile)
  if (!atGenTime.ok) return { result: 'invalid', detail: `${profile.name}: ${atGenTime.reason}` }
  const now = await verifyTimeStampToken(token, digestHex, profile, { at: nowMs })
  return { result: 'ok', invalidNow: !now.ok }
}

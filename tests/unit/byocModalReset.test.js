import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'

// T306: the New contract modal's send/verify state lives in App. Closing the
// modal left a stuck 'busy' Send Invite in place until a reload. Closing now
// resets it and bumps a run id; a send or verify from a closed modal drops its
// results. Source checks (App has no DOM test harness here).

const app = readFileSync('src/App.jsx', 'utf8')
const block = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)))

describe('New contract modal starts clean after close', () => {
  it('closeByocForm bumps the run id and resets every piece of send/verify state', () => {
    const close = block('const closeByocForm = useCallback', '}, []);')
    expect(close).toMatch(/byocRunRef\.current \+= 1;/)
    for (const reset of ["setShowBYOCForm(false)", "setInviteLink(null)", "setInviteLinkCopied(false)", "setOtpStage('idle')", "setOtpCode('')", "setOtpError(null)"]) {
      expect(close, reset).toContain(reset)
    }
  })

  it('both close paths (backdrop and X) use it; nothing else hides the modal', () => {
    expect(app).toMatch(/onClick=\{e => \{ if \(e\.target === e\.currentTarget\) closeByocForm\(\); \}\}/)
    expect(app).toMatch(/<button onClick=\{closeByocForm\} className=[^>]*aria-label="Close"/)
    expect(app.match(/setShowBYOCForm\(false\)/g)).toHaveLength(1)
  })

  it('send and verify check the run id after every await, before any side effect or display', () => {
    const send = block('const handleSendInvite = useCallback', '}, [byocForm, persistContractAndLink, takeCaptchaToken]);')
    const verify = block('const handleVerifyEarnerCode = useCallback', '}, [byocForm, otpCode, persistContractAndLink]);')
    for (const h of [send, verify]) {
      expect(h).toMatch(/const run = byocRunRef\.current;\s+const stale = \(\) => run !== byocRunRef\.current;/)
    }
    // Both branches after isEarnerVerified(): verified, and (Codex T231) not.
    expect(send).toMatch(/if \(await isEarnerVerified\(\)\) \{\s+if \(stale\(\)\) return;\s+await persistContractAndLink\(current\);\s+if \(stale\(\)\) return;[\s\S]*?return;\s+\}\s+if \(stale\(\)\) return;/)
    // The anonymous sign-up is told when the modal has gone, and takes the token itself.
    expect(send).toMatch(/await ensureActorIdentity\(takeCaptchaToken, \{ isCurrent: current \}\);\s+if \(stale\(\)\) return;/)
    expect(send).toMatch(/await requestEarnerVerification\([^\n]*\n\s+if \(stale\(\)\) return;/)
    expect(send).toMatch(/\} catch \(err\) \{\s+if \(stale\(\)\) return;/)
    expect(verify).toMatch(/await verifyEarnerOtp\([^\n]*\n\s+if \(stale\(\)\) return;/)
    expect(verify).toMatch(/const ok = await persistContractAndLink\(\(\) => !stale\(\)\);\s+if \(stale\(\)\) return;/)
  })

  it('persistence checks before the write and before the link, toast or error is shown', () => {
    const persist = block('const persistContractAndLink = useCallback(async (isCurrent = () => true) => {', '}, [byocForm, addToast]);')
    expect(persist).toMatch(/const dodHash = await sha256\(canonical\);\s+if \(!isCurrent\(\)\) return false;/)
    expect(persist).toMatch(/\}, \{ isCurrent \}\);\s+if \(cancelled \|\| !isCurrent\(\)\) return false;\s+if \(error \|\| !contract\) \{\s+setOtpError/)
    // Nothing shows before that check.
    const check = persist.indexOf('if (cancelled || !isCurrent()) return false;')
    for (const effect of ['setOtpError(', 'setInviteLink(', 'addToast(']) {
      expect(persist.indexOf(effect), effect).toBeGreaterThan(check)
    }
  })
})

describe('createContract does not start a write for a caller that has gone', () => {
  it('checks isCurrent after reading the user, before the RPC', async () => {
    vi.resetModules()
    const rpc = vi.fn(async () => ({ data: { status: 'created', contract: { id: 'c1' } }, error: null }))
    const getUser = vi.fn(async () => ({ data: { user: { id: 'u1' } }, error: null }))
    vi.doMock('../../src/lib/supabase.js', () => ({ supabase: { auth: { getUser }, rpc } }))
    const { createContract } = await import('../../src/lib/contracts.js')
    const args = { earnerDisplayName: 'E', projectName: 'P', dod: ['x'], amountMinor: 100, currency: 'JPY', invitedHirerEmail: 'c@example.com' }

    let live = true
    getUser.mockImplementationOnce(async () => { live = false; return { data: { user: { id: 'u1' } }, error: null } })
    expect(await createContract(args, { isCurrent: () => live })).toEqual({ contract: null, error: null, cancelled: true })
    expect(rpc).not.toHaveBeenCalled()

    expect((await createContract(args, { isCurrent: () => true })).contract).toEqual({ id: 'c1' })
    expect(rpc).toHaveBeenCalledTimes(1)
    vi.doUnmock('../../src/lib/supabase.js')
  })
})

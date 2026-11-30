import { describe, it, expect } from 'vitest'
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

  it('send and verify drop results once the modal they ran in was closed', () => {
    const send = block('const handleSendInvite = useCallback', '}, [byocForm, persistContractAndLink, takeCaptchaToken]);')
    const verify = block('const handleVerifyEarnerCode = useCallback', '}, [byocForm, otpCode, persistContractAndLink]);')
    for (const h of [send, verify]) {
      expect(h).toMatch(/const run = byocRunRef\.current;\s+const stale = \(\) => run !== byocRunRef\.current;/)
    }
    // Every await in send is followed by the check before any otp state write.
    for (const awaited of ['await isEarnerVerified()) {', 'await persistContractAndLink();', 'await ensureActorIdentity(sentToken);', "await requestEarnerVerification((byocForm.earnerEmail || '').trim());"]) {
      expect(send.slice(send.indexOf(awaited)), awaited).toMatch(/^[^\n]*\n\s+if \(stale\(\)\) return;/)
    }
    expect(send).toMatch(/\} catch \(err\) \{\s+if \(stale\(\)\) return;/)
    expect(verify).toMatch(/await verifyEarnerOtp\([^\n]*\n\s+if \(stale\(\)\) return;/)
    expect(verify).toMatch(/const ok = await persistContractAndLink\(\);\s+if \(stale\(\)\) return;/)
  })
})

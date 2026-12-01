import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { authAdvice, classifyRefusal, pricingUrlOf, tokenRefusal } from '../errors.js';
import { credentialFor } from '../credential.js';

describe('refusal classification', () => {
  it('reads a pricing link as a spend question, not a verdict', () => {
    // The same text arrives for a spent account and for a model the plan excludes,
    // so the classifier stops at 'spend' and the credit read settles it.
    const message = 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com.cn/pricing?client=qoder"}';
    assert.equal(classifyRefusal(message), 'spend');
    assert.equal(pricingUrlOf(message), 'https://qoder.com.cn/pricing?client=qoder');
  });

  it('reads the delivered error codes', () => {
    assert.equal(classifyRefusal('remoteChat failed (403): {"code":"auth.plan.not.supported"}'), 'entitlement');
    assert.equal(classifyRefusal('stream failed: quota.exceeded'), 'quota');
  });

  it('reads a dead login even when it arrives on a 403', () => {
    // The signing failure is a credential problem, not a plan question, and it
    // shares the 403 status with the entitlement refusal.
    assert.equal(classifyRefusal('remoteChat failed (403): {"code":"auth.signature.mismatch"}'), 'login');
    assert.equal(classifyRefusal('inference failed (401): auth.token.invalid'), 'login');
    assert.equal(classifyRefusal('user_not_login_error'), 'login');
  });

  it('leaves a transport failure alone', () => {
    // An unmapped failure stays an upstream 502: the breaker should cool the
    // model, because the model may serve again.
    assert.equal(classifyRefusal('ECONNREFUSED 127.0.0.1:44178'), undefined);
    assert.equal(classifyRefusal('daemon handshake timed out after 30000ms'), undefined);
    assert.equal(pricingUrlOf('daemon handshake timed out after 30000ms'), undefined);
  });

  it('separates a refused token from a broken terminal login', () => {
    // The daemon answers both with its own wording, and only one of them is fixed
    // by running `login` in a terminal.
    assert.equal(tokenRefusal('The provided access token was rejected by the API'), true);
    assert.equal(tokenRefusal('DaemonRpcError: access_token_invalid'), true);
    assert.equal(tokenRefusal('inference failed (401): {"code":"auth.token.invalid"}'), false);
    assert.equal(tokenRefusal('qodercli is not logged in on this machine'), false);
  });

  it('names the right door in the advice', () => {
    const token = authAdvice('cn', credentialFor('cn', 'QODERCN_live_token'));
    assert.match(token, /refused the personal access token added in the console/);
    assert.match(token, /falls back to this machine's `qoderclicn login`/);
    assert.doesNotMatch(token, /is not logged in on this machine/, 'a console credential is not a terminal login');

    const machine = authAdvice('cn', credentialFor('cn'));
    assert.match(machine, /qoderclicn is not logged in on this machine. Run `qoderclicn login`/);
    assert.match(machine, /QODERCN_PERSONAL_ACCESS_TOKEN/, 'the token door is offered as the alternative');
    assert.match(authAdvice('intl', credentialFor('intl')), /QODER_PERSONAL_ACCESS_TOKEN/);
  });
});

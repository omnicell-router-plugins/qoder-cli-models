// Which credential a daemon starts on, and what that door is called. Four doors
// feed one CLI: a personal access token in the region's environment variable, a
// key added in the console, a browser authorization added in the console, and —
// when none of those exist — this machine's own `login`.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MACHINE_DOOR,
  PAT_ENV,
  credentialFor,
  describeDoor,
  doorKey,
  patEnvVar,
  watchesMachineLogin,
} from '../credential.js';
import { BridgeAuthError, authAdvice, patHint, switchHint } from '../errors.js';

const CN = 'QODERCN_PERSONAL_ACCESS_TOKEN';
const INTL = 'QODER_PERSONAL_ACCESS_TOKEN';

/** Run one case with the region variables set to `value`, then restore them. */
function withEnv<T>(name: string, value: string | undefined, fn: () => T): T {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

describe('credential doors', () => {
  it('borrows the machine login when nothing else is offered', () => {
    withEnv(CN, undefined, () => withEnv(INTL, undefined, () => {
      assert.equal(patEnvVar('cn'), undefined);
      const credential = credentialFor('cn');
      assert.equal(credential.door, 'machine');
      assert.equal(credential.id, MACHINE_DOOR);
      assert.equal((credential.auth as { type: string }).type, 'qodercli');
      assert.equal(watchesMachineLogin(credential), true, 'only this door is moved by a terminal login');
    }));
  });

  it('hands the CLI a token reference when the region env var names one', () => {
    withEnv(CN, 'QODERCN_test_value', () => {
      assert.equal(patEnvVar('cn'), CN);
      assert.equal(patEnvVar('intl'), undefined, 'a token belongs to its own region');
      const credential = credentialFor('cn');
      assert.equal(credential.door, 'env');
      assert.equal(credential.id, `env:${CN}`);
      assert.equal((credential.auth as { type: string }).type, 'accessToken');
      // Whether the SDK resolves the variable or passes its name through, the
      // payload identifies this region's credential and no other.
      assert.match(JSON.stringify(credential.auth), /QODERCN_(PERSONAL_ACCESS_TOKEN|test_value)/);
      assert.doesNotMatch(JSON.stringify(credential.auth), /QODER_PERSONAL_ACCESS_TOKEN/);
      assert.equal(watchesMachineLogin(credential), false);
    });
  });

  it('treats a blank token as no token', () => {
    withEnv(INTL, '   ', () => {
      assert.equal(patEnvVar('intl'), undefined);
      assert.equal(credentialFor('intl').door, 'machine');
    });
  });

  it('names a console key by its digest, never by the secret', () => {
    const a = credentialFor('cn', 'QODERCN_live_token');
    const b = credentialFor('cn', 'QODERCN_live_token');
    const c = credentialFor('cn', 'QODERCN_other_token');
    assert.equal(a.door, 'token');
    assert.equal(a.id, b.id, 'the same key is the same door, so it reuses one daemon');
    assert.notEqual(a.id, c.id, 'two stored keys are two doors and two accounts');
    assert.doesNotMatch(JSON.stringify([a.id, doorKey('cn', a)]), /live_token/, 'the secret never becomes a map key');
    assert.match(a.id, /^key:[0-9a-f]{12}$/);
  });

  it('serves a browser (device) token through the host callback the CLI asks for', () => {
    const credential = credentialFor('cn', 'dt-example-bearer');
    assert.equal(credential.door, 'device');
    assert.equal((credential.auth as { type: string }).type, 'jobToken');
    assert.match(describeDoor(credential, 'cn'), /browser authorization added in the console/);
  });

  it('keeps one door across a saved path change', () => {
    // The cache key carries the binary; the door key does not, so a listener bound
    // before an edit still fires after it.
    const credential = credentialFor('intl', 'pt-example');
    assert.equal(doorKey('intl', credential), 'intl:key:' + credential.id.slice(4));
    assert.equal(doorKey('cn', credentialFor('cn')), `cn:${MACHINE_DOOR}`);
  });

  it('describes each door the way the operator meets it', () => {
    withEnv(CN, undefined, () => {
      assert.match(describeDoor(credentialFor('cn'), 'cn'), /this machine's CLI login/);
      assert.match(describeDoor(credentialFor('cn', 'QODERCN_x'), 'cn'), /personal access token added in the console/);
      assert.match(describeDoor(credentialFor('cn', 'dt-x'), 'cn'), /browser authorization/);
      assert.equal(PAT_ENV.cn, CN);
      assert.equal(PAT_ENV.intl, INTL);
      assert.match(patHint('cn'), new RegExp(CN));
      assert.doesNotMatch(patHint('cn'), /QODER_PERSONAL_ACCESS_TOKEN/);
      assert.match(patHint('intl'), new RegExp(INTL));
    });
  });

  it('points the advice and the switch at the door that is at fault', () => {
    const consoleKey = credentialFor('cn', 'QODERCN_x');
    assert.match(authAdvice('cn', consoleKey), /refused the personal access token added in the console/);
    assert.match(authAdvice('cn', consoleKey), /falls back to this machine's `qoderclicn login`/);
    assert.match(switchHint('cn', consoleKey), /Activate another credential for this provider in the console/);
    assert.match(switchHint('cn', credentialFor('cn', 'dt-x')), /console/);

    withEnv(CN, 'QODERCN_x', () => {
      const env = credentialFor('cn');
      assert.match(authAdvice('cn', env), /the access token in QODERCN_PERSONAL_ACCESS_TOKEN/);
      // An environment variable belongs to the gateway process: the copy has to
      // say so, or an operator waits for a hot reload that will never come.
      assert.match(switchHint('cn', env), /needs a restart/);
      assert.match(switchHint('cn', env), /add a credential for this provider in the console/);
    });

    withEnv(CN, undefined, () => {
      assert.match(authAdvice('cn', credentialFor('cn')), /qoderclicn is not logged in on this machine/);
      assert.match(switchHint('cn', credentialFor('cn')), /Log the CLI into an account/);
      assert.match(switchHint('cn'), /Log the CLI into an account/, 'no credential means the machine door');
    });
  });

  it('keeps the no-region default copy on the terminal path', () => {
    assert.match(new BridgeAuthError().message, /qodercli login/);
  });
});

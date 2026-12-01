// The marker's spelling lives in TWO places because a plugin is a self-contained
// package (ADR-0017: it never imports a sibling or core module at runtime). That makes
// the pair a drift risk: if core renames the marker, the plugin keeps looking for the
// old one, stops recognizing the row, and hands `ocr:machine` to the vendor as if it
// were an access token — a guaranteed 401 with no hint why.
//
// This test pins the CONTRACT rather than the string: whatever core stores must land
// on the machine door. Renaming either side fails here, in one obvious place.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MACHINE_LOGIN_VALUE as CORE_MARKER } from '../../../backend/src/opencode/credentials/types.js';
import { MACHINE_LOGIN_VALUE as PLUGIN_MARKER, credentialFor } from '../credential.js';

describe('the machine-login marker is one value across the package boundary', () => {
  it('core and the plugin agree on the spelling', () => {
    assert.equal(PLUGIN_MARKER, CORE_MARKER);
  });

  it('the value core stores lands on the machine door, not a token door', () => {
    // The behavioural half of the contract: even if both constants were renamed in
    // lockstep, the plugin must still read that value as "borrow the machine login".
    assert.equal(credentialFor('cn', CORE_MARKER).door, 'machine');
    assert.equal(credentialFor('intl', CORE_MARKER).door, 'machine');
  });

  it('a real key still takes a credential door', () => {
    // Guards the fix itself: the marker must not have swallowed every value.
    assert.equal(credentialFor('cn', 'QODERCN_live_token').door, 'token');
  });
});

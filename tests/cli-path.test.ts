import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { defaultCliCandidate, regionOfProvider, resolveCliPath } from '../cli-path.js';

describe('region and CLI path', () => {
  it('treats a -cn provider id as the China CLI and every other id as international', () => {
    assert.equal(regionOfProvider('qoder-cli-cn'), 'cn');
    assert.equal(regionOfProvider('qoder-cli'), 'intl');
    assert.equal(regionOfProvider(undefined), 'intl');
  });

  it('points each region at its own install directory and binary name', () => {
    const file = (command: string) => process.platform === 'win32' ? `${command}.exe` : command;
    assert.equal(
      defaultCliCandidate('intl', join('home')),
      join('home', '.qoder', 'bin', 'qodercli', file('qodercli')),
    );
    assert.equal(
      defaultCliCandidate('cn', join('home')),
      join('home', '.qoder-cn', 'bin', 'qoderclicn', file('qoderclicn')),
    );
  });

  it('lets an explicit path override the region default', () => {
    assert.equal(resolveCliPath('cn', '  D:\\cli\\qoderclicn.exe  '), 'D:\\cli\\qoderclicn.exe');
    assert.equal(resolveCliPath('intl', '/opt/qodercli'), '/opt/qodercli');
  });
});

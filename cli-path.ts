import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** International `qodercli` and China `qoderclicn` are different binaries and different logins. */
export type BridgeRegion = 'intl' | 'cn';

const INSTALL: Record<BridgeRegion, { command: string; home: string; bin: string; env: string }> = {
  intl: { command: 'qodercli', home: '.qoder', bin: 'qodercli', env: 'QODERCLI_PATH' },
  cn: { command: 'qoderclicn', home: '.qoder-cn', bin: 'qoderclicn', env: 'QODERCLICN_PATH' },
};

/** Provider id `qoder-cli-cn` is the China preset. Every other id on this wire is international. */
export function regionOfProvider(providerId: string | undefined): BridgeRegion {
  return providerId?.endsWith('-cn') ? 'cn' : 'intl';
}

/**
 * Directory the region's CLI keeps its own login in (`~/.qoder`, `~/.qoder-cn`).
 * The two homes are what make the two presets different accounts; nothing in
 * this plugin reads the files inside, it only watches them for change.
 */
export function credentialHome(region: BridgeRegion, home: string = homedir()): string {
  return join(home, INSTALL[region].home);
}

/** Default install path for one region. `home` is the user profile, not the Qoder config dir. */
export function defaultCliCandidate(region: BridgeRegion, home: string = homedir()): string {
  const spec = INSTALL[region];
  const file = process.platform === 'win32' ? `${spec.command}.exe` : spec.command;
  return join(home, spec.home, 'bin', spec.bin, file);
}

/**
 * CLI the daemon should launch for this region.
 * Explicit config wins, then the region's env var, then the official per-user install.
 * `undefined` means "not found". International may then fall through to the SDK's
 * bundled binary; China must not, because that binary is the other product.
 */
export function resolveCliPath(region: BridgeRegion, explicit?: string): string | undefined {
  const fromArg = explicit?.trim();
  if (fromArg) return fromArg;
  const fromEnv = process.env[INSTALL[region].env]?.trim();
  if (fromEnv) return fromEnv;
  const candidate = defaultCliCandidate(region);
  return existsSync(candidate) ? candidate : undefined;
}

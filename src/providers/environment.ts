/**
 * The environment every provider's child starts from: the daemon's inherited environment
 * without tidelock's and Claude's own variables, plus the delegate markers and a working SSH
 * agent socket. Each provider adds the credentials it drops and its own marker.
 *
 * The caller probes SSH and supplies the launchd socket; nothing here performs I/O.
 */

import type { Platform } from "../platform";

/** What the caller learned about the SSH agent. */
export interface SshProbe {
  readonly alive: boolean;
  readonly launchdSocket: string | undefined;
}

/**
 * Filters the inherited environment for a provider child.
 * @param drop Exact variable names this provider must not see (its API keys, for example).
 * @param markers Variables to set, such as `AGY_DELEGATE=1`.
 */
export function providerEnvironment(
  inherited: Readonly<Record<string, string | undefined>>,
  ssh: SshProbe,
  drop: ReadonlySet<string>,
  markers: Readonly<Record<string, string>>,
  platform: Platform,
): Record<string, string> {
  const overrides = { ...markers, STACKS_DELEGATE: "1" };
  const omitted = new Set([...drop, "LOG_LEVEL", ...Object.keys(overrides)].map(platform.envKey));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(inherited)) {
    const name = platform.envKey(key);
    if (
      value === undefined ||
      name.startsWith("CLAUDE_") ||
      name.startsWith("TIDELOCK_") ||
      omitted.has(name)
    )
      continue;
    env[key] = value;
  }
  Object.assign(env, overrides);
  if ((!env.SSH_AUTH_SOCK || !ssh.alive) && ssh.launchdSocket !== undefined) {
    env.SSH_AUTH_SOCK = ssh.launchdSocket;
  }
  return env;
}

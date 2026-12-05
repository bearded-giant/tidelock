/**
 * How each provider's child process and diagnostic logs are named in messages about a lost or
 * unavailable connection. Pure.
 */
import type { ProviderId } from "../schemas/provider";

/** The words a message uses for one provider. */
export interface ProviderWording {
  /** What the supervisor talks to. */
  readonly server: string;
  /** The log files under foreman's home that explain a failure, as a phrase. */
  readonly logs: string;
}

const WORDING: Readonly<Record<ProviderId, ProviderWording>> = {
  agy: { server: "agy", logs: "logs/agy-acp.log and logs/agy-stderr.log" },
};

/**
 * The wording for a provider.
 * @throws Never; pure.
 */
export const wordingFor = (provider: ProviderId): ProviderWording => WORDING[provider];

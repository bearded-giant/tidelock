/**
 * How the provider's child process and diagnostic logs are named in messages about a lost or
 * unavailable connection.
 */
export const providerWording = {
  /** What the supervisor talks to. */
  server: "agy",
  /** The log files under tidelock's home that explain a failure, as a phrase. */
  logs: "logs/agy-acp.log and logs/agy-stderr.log",
} as const;

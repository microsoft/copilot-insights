// Forwarder builds the companion may download. The release workflow rewrites this file with the published release
// tag and the SHA-256 of each platform binary; an empty table means no verified download is available.
export const FORWARDER_BUILD: { release: string; collectorVersion: string; sha256: Partial<Record<string, string>> } = {
  release: '0.0.0',
  collectorVersion: '0.164.0',
  sha256: {},
};

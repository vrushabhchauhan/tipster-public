// Node.js version gate for the bundle entry (ADR-001).
//
// This module has no imports. The entry stub (main.ts) runs it before it loads the
// server, so an old Node.js prints one clear line instead of a stack trace from a
// dependency.

type Version = readonly [major: number, minor: number, patch: number];

/** Lowest supported Node.js version. undici 8.12.4 sets this floor. */
const MIN: Version = [22, 19, 0];
export const MIN_NODE_VERSION = MIN.join(".");

function parseVersion(version: string): Version | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** True when `version` (for example `process.versions.node`) is at or above the floor. */
export function isSupportedNode(version: string): boolean {
  const parsed = parseVersion(version);
  if (!parsed) {
    return false;
  }
  const [major, minor, patch] = parsed;
  const [minMajor, minMinor, minPatch] = MIN;
  if (major !== minMajor) {
    return major > minMajor;
  }
  if (minor !== minMinor) {
    return minor > minMinor;
  }
  return patch >= minPatch;
}

/** One-line message for an unsupported Node.js version. */
export function unsupportedNodeMessage(version: string): string {
  return `tipster-core needs Node.js ${MIN_NODE_VERSION} or later, but this is Node.js ${version}. Install a newer Node.js from https://nodejs.org and restart Claude Code.`;
}

// An error message can hold an env value (for example a key in a failed config parse),
// so start() prints only the error name, and only when it is a plain identifier.
const PLAIN_NAME = /^[A-Za-z]{1,40}$/;

function errorName(error: unknown): string {
  if (!(error instanceof Error)) {
    return "unknown error";
  }
  return PLAIN_NAME.test(error.name) ? error.name : "Error";
}

/**
 * Checks the Node.js version, then loads the server.
 * Returns the process exit code: 0 when the server started, 1 when it did not.
 * A load failure prints a fixed line with the error name only: no message, no stack (SEC-2).
 */
export async function start(
  version: string,
  loadServer: () => Promise<unknown>,
  writeError: (line: string) => void,
): Promise<number> {
  if (!isSupportedNode(version)) {
    writeError(unsupportedNodeMessage(version));
    return 1;
  }
  try {
    await loadServer();
    return 0;
  } catch (error: unknown) {
    writeError(`tipster-core could not start (${errorName(error)}).`);
    return 1;
  }
}

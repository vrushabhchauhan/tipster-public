// Fixture loader and replayer. Fixtures live in core/fixtures/<provider>/<capability>/<name>.json.
// See core/fixtures/README.md for the file format and how to record, scrub and tag one.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { testNetGuard } from "./net.js";

export const FIXTURES_DIR = fileURLToPath(new URL("../../fixtures/", import.meta.url));

export const PROVIDERS = ["firecrawl", "google-places", "serpapi"] as const;
export type Provider = (typeof PROVIDERS)[number];

/** recorded: a scrubbed real response. example: from provider docs. synthetic: written by hand. */
export const FIXTURE_KINDS = ["recorded", "example", "synthetic"] as const;

// Lower-case path segments only, so a name can never leave core/fixtures/.
const SEGMENT = /^[a-z0-9][a-z0-9-]*$/;
const NAME = /^[a-z0-9][a-z0-9._-]*$/;

const headersSchema = z.record(z.string(), z.string());

export const fixtureHeaderSchema = z.strictObject({
  provider: z.enum(PROVIDERS),
  capability: z.string().regex(SEGMENT),
  /** The day of the recording, or the day the example or synthetic data was written. */
  date: z.iso.date(),
  kind: z.enum(FIXTURE_KINDS),
  note: z.string().optional(),
});

export const fixtureSchema = z.strictObject({
  header: fixtureHeaderSchema,
  request: z.strictObject({
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
    url: z.url({ protocol: /^https?$/ }),
    headers: headersSchema.optional(),
    body: z.unknown().optional(),
  }),
  response: z.strictObject({
    status: z.number().int().min(100).max(599),
    headers: headersSchema.optional(),
    body: z.unknown(),
  }),
});

export type FixtureHeader = z.infer<typeof fixtureHeaderSchema>;
export type Fixture = z.infer<typeof fixtureSchema>;

export class FixtureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FixtureError";
  }
}

/**
 * Loads and validates core/fixtures/<provider>/<capability>/<name>.json.
 * The header must name the same provider and capability as the folder.
 */
export function loadFixture(provider: Provider, capability: string, name: string, root = FIXTURES_DIR): Fixture {
  if (!(PROVIDERS as readonly string[]).includes(provider)) {
    throw new FixtureError(`Unknown fixture provider "${provider}".`);
  }
  if (!SEGMENT.test(capability)) {
    throw new FixtureError(`Bad fixture capability "${capability}".`);
  }
  if (!NAME.test(name)) {
    throw new FixtureError(`Bad fixture name "${name}".`);
  }
  const file = join(root, provider, capability, `${name}.json`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error: unknown) {
    throw new FixtureError(`Cannot read fixture ${provider}/${capability}/${name}: ${(error as Error).message}`);
  }
  const parsed = fixtureSchema.safeParse(raw);
  if (!parsed.success) {
    throw new FixtureError(
      `Fixture ${provider}/${capability}/${name} is not valid: ${z.prettifyError(parsed.error)}`,
    );
  }
  const { header } = parsed.data;
  if (header.provider !== provider || header.capability !== capability) {
    throw new FixtureError(
      `Fixture ${provider}/${capability}/${name} has header ${header.provider}/${header.capability}.`,
    );
  }
  return parsed.data;
}

/**
 * Registers the fixture's response on the test network guard, for one matching request.
 * The match uses the method, the origin and the full path with its query string.
 */
export function replayFixture(fixture: Fixture, agent = testNetGuard()): void {
  const url = new URL(fixture.request.url);
  const { body, status, headers } = fixture.response;
  const text = typeof body === "string" ? body : JSON.stringify(body);
  agent
    .get(url.origin)
    .intercept({ path: `${url.pathname}${url.search}`, method: fixture.request.method })
    .reply(status, text, headers ? { headers } : {});
}

/**
 * A trvl fixture (TIP-211). trvl is a local binary, not an HTTP API, so the request is the
 * argument list after the `trvl` command, and the response is the exit code and the stdout JSON.
 * Tests hand the response to an injected process runner. No test starts trvl.
 */
export const trvlFixtureSchema = z.strictObject({
  header: fixtureHeaderSchema.extend({ provider: z.literal("trvl"), capability: z.enum(["flights", "hotels"]) }),
  request: z.strictObject({
    command: z.literal("trvl"),
    args: z.array(z.string()).min(1),
  }),
  response: z.strictObject({
    exit_code: z.number().int().min(0).max(255),
    stdout: z.unknown(),
  }),
});

export type TrvlFixture = z.infer<typeof trvlFixtureSchema>;

/** Loads and validates core/fixtures/trvl/<capability>/<name>.json. */
export function loadTrvlFixture(capability: "flights" | "hotels", name: string, root = FIXTURES_DIR): TrvlFixture {
  if (!NAME.test(name)) {
    throw new FixtureError(`Bad fixture name "${name}".`);
  }
  const raw: unknown = JSON.parse(readFileSync(join(root, "trvl", capability, `${name}.json`), "utf8"));
  const fixture = trvlFixtureSchema.parse(raw);
  if (fixture.header.capability !== capability) {
    throw new FixtureError(`Fixture trvl/${capability}/${name} has header trvl/${fixture.header.capability}.`);
  }
  return fixture;
}

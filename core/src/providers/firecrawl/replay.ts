// Fixture replay for fixture mode (ADR-003 §2, TIP-204). Fixture mode never calls a provider:
// a price source asks this replay for the saved response of its call.
import { z } from "zod";
import { normalizeOptions } from "../../net/cache/key.js";
import type { FixtureReplay, ReplayRequest, ReplayResponse } from "../../prices/source.js";

/**
 * The parts of a fixture file (core/fixtures/README.md) that replay needs: a Firecrawl request
 * body in the catalog shape `{alexandria: {provider, capability, options}}`, and the response.
 */
const replayFixtureSchema = z.looseObject({
  header: z.looseObject({ provider: z.literal("firecrawl") }),
  request: z.looseObject({
    body: z.strictObject({
      alexandria: z.strictObject({
        provider: z.string(),
        capability: z.string(),
        options: z.record(z.string(), z.unknown()),
      }),
    }),
  }),
  response: z.looseObject({ status: z.number().int().min(100).max(599), body: z.unknown() }),
});

/** A stable text for one call: provider, capability and the normalized options (TIP-203 rules). */
function callKey(call: Pick<ReplayRequest, "provider" | "capability" | "options">): string | undefined {
  try {
    return JSON.stringify([call.provider, call.capability, normalizeOptions(call.options)]);
  } catch {
    return undefined;
  }
}

/**
 * Builds a {@link FixtureReplay} from parsed fixture files. A call matches a fixture when the
 * provider, the capability and the options are equal after normalization (keys sorted, airport
 * codes in capitals). The first matching fixture wins. A call to another backend, or with no
 * matching fixture, gets undefined.
 *
 * @throws ZodError when a fixture does not have the Firecrawl request and response shape.
 */
export function createFixtureReplay(fixtures: readonly unknown[]): FixtureReplay {
  const entries = new Map<string, ReplayResponse>();
  for (const fixture of fixtures) {
    const parsed = replayFixtureSchema.parse(fixture);
    const key = callKey(parsed.request.body.alexandria);
    if (key !== undefined && !entries.has(key)) {
      entries.set(key, { status: parsed.response.status, body: parsed.response.body });
    }
  }
  return (request) => {
    const key = request.backend === "firecrawl" ? callKey(request) : undefined;
    return key === undefined ? undefined : entries.get(key);
  };
}

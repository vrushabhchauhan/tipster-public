// Fixture replay of SerpApi searches for fixture mode (ADR-003 §2, TIP-213). Fixture mode never
// calls a provider: a SerpApi price source asks this replay for the saved response of its search.
import { z } from "zod";
import { normalizeOptions } from "../../net/cache/key.js";
import { SERPAPI_ENDPOINT } from "../../net/clients/serpapi.js";
import type { FixtureReplay, ReplayRequest, ReplayResponse } from "../../prices/source.js";
import { SERPAPI_CAPABILITY } from "./common.js";

/** Query parameters that the client sets itself. They are not part of a search's options. */
const CLIENT_PARAMS: ReadonlySet<string> = new Set(["engine", "output", "api_key"]);

/**
 * The parts of a fixture file (core/fixtures/README.md) that replay needs: a GET request to
 * {@link SERPAPI_ENDPOINT} with the engine and the search parameters in the query, and the response.
 */
const replayFixtureSchema = z.looseObject({
  header: z.looseObject({ provider: z.literal("serpapi") }),
  request: z.looseObject({ method: z.literal("GET"), url: z.string() }),
  response: z.looseObject({ status: z.number().int().min(100).max(599), body: z.unknown() }),
});

/**
 * A stable text for one search: the engine and the normalized options, every value as text.
 * Undefined for options that the normalization refuses (a field named like a secret).
 */
function searchKey(engine: string, options: Readonly<Record<string, unknown>>): string | undefined {
  const text = Object.fromEntries(Object.entries(options).map(([name, value]) => [name, String(value)]));
  try {
    return JSON.stringify([engine, normalizeOptions(text)]);
  } catch {
    return undefined;
  }
}

/** The search key of a fixture request URL, or undefined when it is not a SerpApi search URL. */
function fixtureKey(url: string): string | undefined {
  const parsed = URL.parse(url);
  if (parsed === null || `${parsed.origin}${parsed.pathname}` !== SERPAPI_ENDPOINT) {
    return undefined;
  }
  const engine = parsed.searchParams.get("engine");
  const options = Object.fromEntries([...parsed.searchParams].filter(([name]) => !CLIENT_PARAMS.has(name)));
  return engine === null ? undefined : searchKey(engine, options);
}

/**
 * Builds a {@link FixtureReplay} from parsed SerpApi fixture files. A search matches a fixture
 * when the engine and the search parameters are equal, each value compared as text after the
 * TIP-203 normalization. The `engine`, `output` and `api_key` parameters of the fixture URL do
 * not count. The first matching fixture wins. A request to another backend, with another
 * capability, or with no matching fixture gets undefined.
 *
 * @throws ZodError when a fixture does not have the SerpApi request and response shape.
 */
export function createSerpApiFixtureReplay(fixtures: readonly unknown[]): FixtureReplay {
  const entries = new Map<string, ReplayResponse>();
  for (const fixture of fixtures) {
    const parsed = replayFixtureSchema.parse(fixture);
    const key = fixtureKey(parsed.request.url);
    if (key !== undefined && !entries.has(key)) {
      entries.set(key, { status: parsed.response.status, body: parsed.response.body });
    }
  }
  return (request: ReplayRequest) => {
    const key = request.backend === "serpapi" && request.capability === SERPAPI_CAPABILITY ? searchKey(request.provider, request.options) : undefined;
    return key === undefined ? undefined : entries.get(key);
  };
}

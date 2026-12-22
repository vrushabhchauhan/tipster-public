// Fixture replay of Google Places calls for fixture mode (TIP-305, ADR-003 §2). Fixture mode
// never calls Google: the adapter asks this replay for the saved response of its call.
import { z } from "zod";
import { PLACES_BASE_URL } from "../../net/clients/google-places.js";
import type { ReplayResponse } from "../../prices/source.js";
import type { PlacesReplay, PlacesReplayRequest } from "./flow.js";

/**
 * The parts of a fixture file (core/fixtures/README.md) that replay needs: a Text Search POST
 * with a JSON body, or a Place Details GET, with the field mask header, and the response.
 */
const replayFixtureSchema = z.looseObject({
  header: z.looseObject({ provider: z.literal("google-places") }),
  request: z.looseObject({
    method: z.enum(["GET", "POST"]),
    url: z.string(),
    headers: z.record(z.string(), z.string()),
    body: z.unknown().optional(),
  }),
  response: z.looseObject({ status: z.number().int().min(100).max(599), body: z.unknown() }),
});

/** JSON text with the object keys sorted at every level, so key order does not matter. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([name, entry]) => `${JSON.stringify(name)}:${canonical(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The match key of a call. */
export function replayKey(request: PlacesReplayRequest): string {
  return canonical([request.operation, request.fieldMask, request.request]);
}

const SEARCH_URL = `${PLACES_BASE_URL}places:searchText`;
const DETAILS_PREFIX = `${PLACES_BASE_URL}places/`;

/** The replay request of a fixture, or undefined when the fixture is not a Places call that Tipster makes. */
function fixtureRequest(fixture: z.infer<typeof replayFixtureSchema>): PlacesReplayRequest | undefined {
  const { method, url, headers, body } = fixture.request;
  const mask = Object.entries(headers).find(([name]) => name.toLowerCase() === "x-goog-fieldmask")?.[1];
  if (mask === undefined) {
    return undefined;
  }
  if (method === "POST") {
    const isObject = typeof body === "object" && body !== null && !Array.isArray(body);
    return url === SEARCH_URL && isObject ? { operation: "text_search", fieldMask: mask, request: body as Record<string, unknown> } : undefined;
  }
  const parsed = URL.parse(url);
  if (parsed === null || !`${parsed.origin}${parsed.pathname}`.startsWith(DETAILS_PREFIX)) {
    return undefined;
  }
  const placeId = `${parsed.origin}${parsed.pathname}`.slice(DETAILS_PREFIX.length);
  return { operation: "place_details", fieldMask: mask, request: { placeId, query: Object.fromEntries(parsed.searchParams) } };
}

/**
 * Builds a {@link PlacesReplay} from parsed Google Places fixture files. A call matches a fixture
 * when the operation, the field mask and the request (Text Search body, or Place Details id and
 * query) are equal. Key order does not matter. The first matching fixture wins. A call with no
 * matching fixture gets undefined.
 *
 * @throws ZodError when a fixture does not have the Google Places request and response shape.
 */
export function createPlacesFixtureReplay(fixtures: readonly unknown[]): PlacesReplay {
  const entries = new Map<string, ReplayResponse>();
  for (const fixture of fixtures) {
    const parsed = replayFixtureSchema.parse(fixture);
    const request = fixtureRequest(parsed);
    if (request !== undefined) {
      const key = replayKey(request);
      if (!entries.has(key)) {
        entries.set(key, { status: parsed.response.status, body: parsed.response.body });
      }
    }
  }
  return (request) => entries.get(replayKey(request));
}

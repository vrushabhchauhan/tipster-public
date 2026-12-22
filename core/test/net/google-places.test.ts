// TIP-202: Google Places API (New) client and SKU table (S2-3, plan §4.6). MockAgent only, fictional key.
import { describe, expect, it } from "vitest";
import {
  PLACES_BASE_URL,
  SKU_TIERS,
  callPlaces,
  googlePlacesConfigured,
  placesSku,
  skuTier,
  type PlaceDetailsCall,
  type TextSearchCall,
} from "../../src/net/clients/google-places.js";
import { TEST_KEYS, clientError, liveEnv, replySequence, testDeps } from "./support.js";

const ORIGIN = "https://places.googleapis.com";
const SEARCH: TextSearchCall = {
  operation: "text_search",
  textQuery: "cafes in Example Town",
  fieldMask: ["places.id", "places.displayName", "formattedAddress", "location", "types", "businessStatus", "googleMapsUri"],
  options: { pageSize: 10 },
};
const DETAILS: PlaceDetailsCall = {
  operation: "place_details",
  placeId: "ChIJ_example-Place1",
  fieldMask: ["id", "rating", "userRatingCount", "regularOpeningHours"],
};

describe("placesSku (plan §4.6 SKU table)", () => {
  it("bills the plan's three calls at Pro, Enterprise and Enterprise", () => {
    expect(placesSku(SEARCH)).toBe("text_search_pro");
    expect(placesSku(DETAILS)).toBe("place_details_enterprise");
    expect(
      placesSku({
        ...DETAILS,
        fieldMask: ["id", "displayName", "nationalPhoneNumber", "internationalPhoneNumber", "regularOpeningHours", "googleMapsUri"],
      }),
    ).toBe("place_details_enterprise");
  });

  it.each([
    [SEARCH, ["places.id"], "text_search_essentials_ids"],
    [SEARCH, ["places.id", "nextPageToken"], "text_search_essentials_ids"],
    [SEARCH, ["places.location"], "text_search_pro"],
    [SEARCH, ["places.photos"], "text_search_pro"],
    [SEARCH, ["places.rating"], "text_search_enterprise"],
    [SEARCH, ["places.id", "places.reviews"], "text_search_enterprise_atmosphere"],
    [SEARCH, ["routingSummaries"], "text_search_enterprise_atmosphere"],
    [DETAILS, ["id", "photos"], "place_details_essentials_ids"],
    [DETAILS, ["id", "location"], "place_details_essentials"],
    [DETAILS, ["displayName"], "place_details_pro"],
    [DETAILS, ["websiteUri", "id"], "place_details_enterprise"],
    [DETAILS, ["takeout"], "place_details_enterprise_atmosphere"],
  ] as const)("%#: the highest tier wins", (call, fieldMask, sku) => {
    expect(placesSku({ ...call, fieldMask })).toBe(sku);
  });

  it.each([
    [SEARCH, []],
    [SEARCH, ["places.unknownField"]],
    [SEARCH, ["*"]],
    [DETAILS, ["places.id"]],
    [DETAILS, ["nextPageToken"]],
    [DETAILS, ["routingSummaries"]],
  ] as const)("%#: refuses an empty mask or an unlisted field with INVALID_INPUT", (call, fieldMask) => {
    expect(() => placesSku({ ...call, fieldMask })).toThrow(expect.objectContaining({ code: "INVALID_INPUT", sent: false }));
  });

  it("gives the tier of a SKU", () => {
    expect(SKU_TIERS).toEqual(["essentials_ids", "essentials", "pro", "enterprise", "enterprise_atmosphere"]);
    expect(skuTier("text_search_pro")).toBe("pro");
    expect(skuTier("place_details_enterprise_atmosphere")).toBe("enterprise_atmosphere");
    expect(skuTier("place_details_essentials_ids")).toBe("essentials_ids");
  });
});

describe("callPlaces", () => {
  it("posts Text Search with the key and the field mask in headers", async () => {
    expect(PLACES_BASE_URL).toBe("https://places.googleapis.com/v1/");
    const captured = replySequence(ORIGIN, [[200, { places: [] }]]);
    await expect(callPlaces(SEARCH, testDeps())).resolves.toEqual({ data: { places: [] }, sku: "text_search_pro", attempts: 1 });
    expect(captured[0]).toMatchObject({ method: "POST", path: "/v1/places:searchText" });
    expect(captured[0]?.headers["x-goog-api-key"]).toBe(TEST_KEYS.GOOGLE_PLACES_API_KEY);
    expect(captured[0]?.headers["x-goog-fieldmask"]).toBe(
      "places.id,places.displayName,places.formattedAddress,places.location,places.types,places.businessStatus,places.googleMapsUri",
    );
    expect(JSON.parse(captured[0]?.body ?? "")).toEqual({ pageSize: 10, textQuery: "cafes in Example Town" });
  });

  it("keeps nextPageToken without a prefix and sends a body without options", async () => {
    const captured = replySequence(ORIGIN, [[200, {}]]);
    await callPlaces({ operation: "text_search", textQuery: "x", fieldMask: ["id", "nextPageToken"] }, testDeps());
    expect(captured[0]?.headers["x-goog-fieldmask"]).toBe("places.id,nextPageToken");
    expect(JSON.parse(captured[0]?.body ?? "")).toEqual({ textQuery: "x" });
  });

  it("gets Place Details with the id in the path and no key in the URL", async () => {
    const captured = replySequence(ORIGIN, [
      [200, { id: "ChIJ_example-Place1" }],
      [200, { id: "ChIJ_example-Place1" }],
    ]);
    await expect(callPlaces(DETAILS, testDeps())).resolves.toMatchObject({ sku: "place_details_enterprise" });
    await callPlaces({ ...DETAILS, languageCode: "en", regionCode: "in" }, testDeps());
    expect(captured[0]).toMatchObject({ method: "GET", path: "/v1/places/ChIJ_example-Place1" });
    expect(captured[0]?.headers["x-goog-fieldmask"]).toBe("id,rating,userRatingCount,regularOpeningHours");
    expect(captured[1]?.path).toBe("/v1/places/ChIJ_example-Place1?languageCode=en&regionCode=in");
    expect(captured.map((request) => request.path).join(" ")).not.toContain(TEST_KEYS.GOOGLE_PLACES_API_KEY);
  });

  it("is configured only with a key, and refuses AUTH_MISSING before any request", async () => {
    expect(googlePlacesConfigured(liveEnv())).toBe(true);
    expect(googlePlacesConfigured(liveEnv({ GOOGLE_PLACES_API_KEY: "" }))).toBe(false);
    const error = await clientError(callPlaces(DETAILS, testDeps(liveEnv({ GOOGLE_PLACES_API_KEY: "" }))));
    expect(error).toMatchObject({ code: "AUTH_MISSING", sent: false, source: "google_places:place_details" });
  });

  it.each([
    ["a blank query", { ...SEARCH, textQuery: "  " }],
    ["a long query", { ...SEARCH, textQuery: "x".repeat(513) }],
    ["options that are not JSON", { ...SEARCH, options: { n: 1n } }],
    ["a place id with a slash", { ...DETAILS, placeId: "../places/x" }],
    ["a place id with a query", { ...DETAILS, placeId: "abc?key=1" }],
  ] as const)("refuses %s with INVALID_INPUT", async (_label, call) => {
    const error = await clientError(callPlaces(call, testDeps()));
    expect(error).toMatchObject({ code: "INVALID_INPUT", sent: false });
  });

  const keyInvalid = { error: { code: 400, status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } };
  it.each([
    [400, keyInvalid, "AUTH_FAILED"],
    // TIP-226 RT-6: every other 400 is INVALID_INPUT, which is not retryable.
    [400, { error: { code: 400, status: "INVALID_ARGUMENT" } }, "INVALID_INPUT"],
    [400, { error: { code: 400, details: ["x", { reason: "OTHER" }] } }, "INVALID_INPUT"],
    [400, { error: { code: 400 } }, "INVALID_INPUT"],
    [400, { error: "x" }, "INVALID_INPUT"],
    [400, "", "INVALID_INPUT"],
    [403, { error: { status: "PERMISSION_DENIED" } }, "AUTH_FAILED"],
    [404, { error: { status: "NOT_FOUND" } }, "NOT_FOUND"],
  ] as const)("maps HTTP %i %j to %s", async (status, body, code) => {
    replySequence(ORIGIN, [[status, body]]);
    const error = await clientError(callPlaces(DETAILS, testDeps()));
    expect(error).toMatchObject({ code, sent: true, httpStatus: status });
    expect(error.retryable).toBe(false);
  });

  it("maps 429 and 5xx after retries, and a non-object 200 body to SCHEMA_DRIFT", async () => {
    const deps = testDeps(liveEnv(), { retryDelaysMs: [] });
    replySequence(ORIGIN, [
      [429, {}],
      [503, {}],
      [200, []],
    ]);
    expect((await clientError(callPlaces(SEARCH, deps))).code).toBe("RATE_LIMITED");
    expect((await clientError(callPlaces(SEARCH, deps))).code).toBe("UPSTREAM_ERROR");
    expect((await clientError(callPlaces(SEARCH, deps))).code).toBe("SCHEMA_DRIFT");
  });

  it("never puts the key or the query into an error", async () => {
    replySequence(ORIGIN, [[403, { error: { message: `key ${TEST_KEYS.GOOGLE_PLACES_API_KEY} Example Town` } }]]);
    const error = await clientError(callPlaces(SEARCH, testDeps()));
    const text = `${error.message} ${JSON.stringify(error)}`;
    expect(text).not.toContain(TEST_KEYS.GOOGLE_PLACES_API_KEY);
    expect(text).not.toContain("Example");
  });
});

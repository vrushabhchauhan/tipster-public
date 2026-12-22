// TIP-303, TIP-304: the social sources refuse to run when the cost table has no row for a capability.
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../src/providers/firecrawl/costs.js", () => ({ firecrawlCost: () => undefined }));

const { socialCredits } = await import("../../../src/providers/firecrawl/social.js");

describe("cost table row", () => {
  it("throws when the row is missing, so the guard never runs a call without an estimate", () => {
    expect(() => socialCredits("reddit/subreddit-search")).toThrow("no row for anyapi reddit/subreddit-search");
  });
});

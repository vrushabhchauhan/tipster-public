import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // TIP-223: timing tests run in `npm run test:timing` (vitest.timing.config.ts), outside the
    // coverage run, because coverage instrumentation slows the timed code about 2.5 times.
    exclude: [...configDefaults.exclude, "test/**/*.timing.test.ts"],
    // Builds plugin/dist/tipster-core.mjs once, so the bundle tests run the current source.
    globalSetup: ["test/global-setup.ts"],
    // Runs in each worker before each test file: an undici MockAgent blocks every
    // network call that no interceptor matches (LIVE_CALL_BLOCKED). See test/support/net.ts.
    setupFiles: ["test/support/setup-net.ts"],
    testTimeout: 20_000,
    coverage: {
      provider: "v8",
      // TIP-209: the price recording tool is in scripts/, and its tests are offline too.
      include: ["src/**/*.ts", "scripts/record-prices.ts", "scripts/record-prices/**/*.ts", "scripts/record-trends.ts", "scripts/record-trends/**/*.ts", "scripts/check-place-ids.ts"],
      reporter: ["text", "text-summary"],
      thresholds: {
        lines: 85,
        // TIP-102: the contracts need 100% branch coverage.
        "src/contracts/**/*.ts": {
          branches: 100,
        },
        // TIP-104 and TIP-105: the ledger operations, splits and balances need 100% branch coverage.
        "src/ledger/ops/**/*.ts": {
          branches: 100,
        },
        "src/ledger/money/**/*.ts": {
          branches: 100,
        },
        // TIP-107: the itinerary, checklist and balance views need 100% branch coverage.
        "src/ledger/views/**/*.ts": {
          branches: 100,
        },
        // TIP-108: the ledger MCP tools need 100% branch coverage.
        "src/tools/ledger/**/*.ts": {
          branches: 100,
        },
        // TIP-202: the HTTP clients, the budget guard, the usage log and the cost table need 100% branch coverage.
        "src/net/clients/**/*.ts": {
          branches: 100,
        },
        "src/net/budget/**/*.ts": {
          branches: 100,
        },
        // TIP-204: the provider adapters also need 100% line coverage.
        "src/providers/**/*.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-213: the SerpApi price sources and their fixture replay need 100% line and branch coverage.
        "src/providers/serpapi/**/*.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-305: the Google Places adapter and its fixture replay need 100% line and branch coverage.
        "src/providers/google-places/**/*.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-211: the trvl price sources and their process runner need 100% line and branch coverage.
        "src/providers/trvl/**/*.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-205: the stay sources and their shared module need 100% line and branch coverage.
        "src/providers/firecrawl/booking-com.ts": {
          lines: 100,
          branches: 100,
        },
        "src/providers/firecrawl/agoda-com.ts": {
          lines: 100,
          branches: 100,
        },
        "src/providers/firecrawl/stays.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-303 and TIP-304: the Instagram and Reddit trend sources and their shared module need
        // 100% line and branch coverage.
        "src/providers/firecrawl/anyapi-*.ts": {
          lines: 100,
          branches: 100,
        },
        "src/providers/firecrawl/social.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-204: the Offer contract and the price modules need 100% line and branch coverage.
        "src/contracts/offer.ts": {
          lines: 100,
          branches: 100,
        },
        "src/prices/**/*.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-207: the price_search tool and the keep operation need 100% line and branch coverage.
        // The source runner and the source catalog are under src/prices/ above.
        "src/tools/prices/**/*.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-309: the trend_scout and region_info tools and the trend run need 100% line and
        // branch coverage.
        "src/tools/trends/**/*.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-402: the place_lookup tool needs 100% line and branch coverage.
        "src/tools/places/**/*.ts": {
          lines: 100,
          branches: 100,
        },
        "src/ledger/ops/shortlist.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-220: the settings check, the live gate and the health tool need 100% line and branch coverage.
        "src/settings.ts": {
          lines: 100,
          branches: 100,
        },
        "src/net/live-gate.ts": {
          lines: 100,
          branches: 100,
        },
        "src/tools/health.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-209: the price recording tool. cliMain() runs only in a child process, so lines stay under 100%.
        "scripts/record-prices.ts": {
          lines: 90,
          branches: 85,
        },
        "scripts/record-prices/**/*.ts": {
          lines: 90,
          branches: 75,
        },
        // TIP-309: the trend recording tool, as the price recorder. cliMain() runs only in a child
        // process, so lines stay under 100%.
        "scripts/record-trends.ts": {
          lines: 90,
          branches: 80,
        },
        "scripts/record-trends/**/*.ts": {
          lines: 100,
          branches: 90,
        },
        // TIP-318: the place-ID check tool, as the trend recorder. cliMain() runs only in a child
        // process, so lines stay under 100%.
        "scripts/check-place-ids.ts": {
          lines: 90,
          branches: 80,
        },
        // TIP-308: the trend contracts, weights and scoring need 100% line and branch coverage.
        // TIP-307: entity resolution and event dates (extract, names, dates, lexicon, resolve) are
        // in the same folder, so this entry gates them too.
        "src/trends/**/*.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-203: the price cache needs 100% line and branch coverage.
        "src/net/cache/**/*.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-504: the usage_report tool needs 100% line and branch coverage.
        "src/tools/usage/**/*.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-403: the call_script tool needs 100% line and branch coverage.
        "src/tools/call-script/**/*.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-320: the trip lock decides whether payment records survive. It needs 100% line and branch coverage.
        "src/ledger/store/lock.ts": {
          lines: 100,
          branches: 100,
        },
        // TIP-501: the plan_begin and plan_lint tools need 100% line and branch coverage.
        "src/tools/plan/**/*.ts": {
          lines: 100,
          branches: 100,
        },
      },
    },
  },
});

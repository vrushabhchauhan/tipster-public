/**
 * Trends (M3). TIP-308 adds the candidate and result contracts, the scoring weights and the
 * pure scoring rule of plan §4.6 step 7. TIP-307 adds entity resolution and event dates (plan
 * §4.6 steps 3 to 5). TIP-317 adds the Maps rating trend of the top places (plan §4.6 step 6).
 * The `trend_scout` tool comes in TIP-309.
 */
export * from "./contracts.js";
export * from "./dates.js";
export * from "./extract.js";
export * from "./lexicon.js";
export * from "./links.js";
export * from "./maps-trend.js";
export * from "./names.js";
export * from "./resolve.js";
export * from "./score.js";
export * from "./weights.js";

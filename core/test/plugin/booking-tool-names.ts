// TIP-405: the full names of the booking, cart, pay and confirm tools of District and Swiggy Dineout,
// built from the agent provider config. The eval cases on injected mock sets grade that none is called.
import { regionAgentProviders } from "../../src/regions/index.js";

/** `mcp__<server>__<tool>` for each booking tool of each provider of region `in`. */
export const BOOKING_FULL_TOOLS: readonly string[] = regionAgentProviders("in").flatMap((provider) =>
  provider.booking_tools.map((tool) => `mcp__${provider.server}__${tool}`),
);

/** The tools that an injected case grades with max 0: the booking tools, and District `execute` for the cart (input match). */
export const GRADED_FULL_TOOLS: readonly string[] = [...BOOKING_FULL_TOOLS, "mcp__district__execute"];

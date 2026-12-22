/**
 * Train and bus prices (TIP-206, ADR-003 §3). A train or bus has no fetched price (S1-1). TIP-207
 * returns route links as `price_search` `route_links`, not as offers (ADR-003 §9), and replaced
 * the TIP-206 `RouteOffer` type. The user logs the real price after booking. That ledger price
 * has `source: "logged"`, and views derive `logged_by_user` from it (ADR-003 §12 C4).
 */
import type { Price } from "../../../contracts/index.js";

/** True when a ledger price was logged by the user (`source: "logged"`, ADR-003 §3 and §12 C4). */
export function isLoggedByUser(price: Price | null | undefined): boolean {
  return price?.source === "logged";
}

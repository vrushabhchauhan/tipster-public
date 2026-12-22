/**
 * The route link allowlist of region `in` (ADR-003 §3 and §8 rule 5). Every route link must be
 * an https `Url` (ADR-002 §1) on one of these hosts, with a path that the host allows. Core
 * never fetches a route link.
 */
import { urlSchema, type Url } from "../../../contracts/index.js";
import { RouteLinkError } from "./errors.js";

/** Allowed hosts and the paths that a link on each host may have. */
export const ROUTE_LINK_HOSTS: Readonly<Record<string, RegExp>> = Object.freeze({
  "www.irctc.co.in": /^\/nget\/train-search$/,
  "www.redbus.in": /^\/(?:bus-tickets\/[a-z0-9]+(?:-[a-z0-9]+)*-to-[a-z0-9]+(?:-[a-z0-9]+)*)?$/,
  "www.google.com": /^\/maps\/dir\/$/,
});

/**
 * Returns `url` when it is a valid https `Url` on an allowed host and path. Throws
 * `INVALID_LINK` for a link that is not a valid `Url` and `HOST_NOT_ALLOWED` for a host, port
 * or path that the allowlist does not allow.
 */
export function checkRouteLink(url: string): Url {
  const parsed = urlSchema.safeParse(url);
  if (!parsed.success) {
    throw new RouteLinkError("INVALID_LINK", "A route link must be an https URL with no credentials.");
  }
  const { host, pathname } = new URL(parsed.data);
  const paths = Object.hasOwn(ROUTE_LINK_HOSTS, host) ? ROUTE_LINK_HOSTS[host] : undefined;
  if (paths?.test(pathname) !== true) {
    throw new RouteLinkError("HOST_NOT_ALLOWED", `The host ${host} or its path is not on the route link allowlist.`);
  }
  return parsed.data;
}

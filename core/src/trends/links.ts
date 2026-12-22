/**
 * Link canonicalization for trend evidence (TIP-308, M3-CEO-1 rule 5). Two forms of one post
 * link must count as one evidence link. The function is pure and needs no network.
 */

/** Query keys that only track a click. Keys that start with `utm_` are removed too. */
export const TRACKING_KEYS: ReadonlySet<string> = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "yclid",
  "igsh",
  "igshid",
  "mc_cid",
  "mc_eid",
  "ref",
  "ref_src",
  "ref_url",
  "si",
  "share_id",
  "_ga",
]);

/** Returns true when `key` is a tracking query key. Case does not matter. */
export function isTrackingKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.startsWith("utm_") || TRACKING_KEYS.has(lower);
}

/**
 * The canonical form of an https link: lower-case host (the URL parser does this), no fragment,
 * no trailing slash on the path, and no tracking query keys. The other query keys keep their
 * order. `url` must be a valid absolute URL (the `Url` contract).
 */
export function canonicalUrl(url: string): string {
  const parsed = new URL(url);
  const kept = [...parsed.searchParams].filter(([key]) => !isTrackingKey(key));
  const query = new URLSearchParams(kept).toString();
  const path = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.protocol}//${parsed.host}${path}${query === "" ? "" : `?${query}`}`;
}

// Removes secrets and private contact data from fixture files (TIP-004, SEC-2, T3).
//
// Usage:
//   node scripts/scrub-fixture.ts <file.json>...          scrub each file in place
//   node scripts/scrub-fixture.ts --check <file.json>...  exit 1 if a file needs scrubbing
//
// What it removes:
// - Values of every property, query parameter and header whose name contains key,
//   token, secret, password, auth, cookie, session, credential or csrf (any case).
// - Bearer, Basic and Token credentials, JWTs, and keys with a known format:
//   Firecrawl "fc-", Google "AIza", OpenAI-style "sk-", GitHub "ghp_" and AWS "AKIA".
// - Secrets that are only visible after URL decoding.
// - Every email address, except addresses at reserved example domains (RFC 2606).
// - Every string that looks like a phone number, and every number under a property
//   named like phone, tel, mobile or contact. Over-redaction is the safe failure.
// - SerpApi search ids (search_metadata.id, search_id) and every serpapi.com/searches/
//   URL, such as json_endpoint and raw_html_file (TIP-209, M2-CEO-19).
// - IPv4 and IPv6 addresses, as "[IP]".
// - Every UUID, as "OPAQUE-REMOVED-" and 10 digits from a hash (the same UUID, the same token), the segment after
//   "/app/t/" in a link, and the value of a property named feedbackRef (TIP-510).
// - WhatsApp links (wa.me/<digits>, whatsapp.com/send?phone=<digits>), tel: links and
//   a 10 to 15 digit phone-shaped run in a URL path, as "[PHONE]" (TIP-510). These links
//   and "/app/t/" links also match when their separators are escaped ("\/", "\u002f") (TIP-515).
// - The text of every property whose name has the word reviewer, author, user or host
//   (for example user_name, hostName). Numbers and true or false values stay.
// It scrubs property names as well as values.
//
// The result is idempotent: scrubbing a scrubbed fixture changes nothing. If a value
// does not settle within MAX_PASSES, the CLI exits with code 1.
//
// --check also fails on any high-entropy token of 32 or more characters that is left.
// See findSuspectTokens() for the rule and the allow-list. --check is a gate, not
// proof: a human reviews every recorded fixture before it is committed.
//
// Runs on Node.js 22.19 or later with built-in type stripping. No dependencies.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const REDACTED = "[REDACTED]";
export const EMAIL = "[EMAIL]";
export const PHONE = "[PHONE]";
export const IP = "[IP]";

/** A property, query or header name that contains one of these words holds a secret. */
const SECRET_WORDS = "key|token|secret|password|passwd|auth|cookie|session|credential|csrf";
const SECRET_NAME = new RegExp(SECRET_WORDS, "i");

// "name: value" or "name": "value" in free text, for a secret name.
const HEADER_LINE = new RegExp(
  `(^|[\\s"'{,;])([\\w.-]*(?:${SECRET_WORDS})[\\w.-]*)(["']?\\s*:\\s*)("[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s"'][^\\r\\n"]*)`,
  "gi",
);
// name=value, for a secret name, at the start or after ? & ; , white space or a quote.
const QUERY_VALUE = new RegExp(
  `(^|[?&;,\\s'"])([\\w.\\[\\]-]*(?:${SECRET_WORDS})[\\w.\\[\\]-]*=)[^&#\\s"',;]+`,
  "gi",
);
const CREDENTIAL = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/g;
const FORMATS: [RegExp, string][] = [
  [/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g, REDACTED], // JWT
  [/\bfc-[A-Za-z0-9_-]{6,}/g, `fc-${REDACTED}`], // Firecrawl
  [/AIza[0-9A-Za-z_-]{30,}/g, REDACTED], // Google
  [/\bsk-[A-Za-z0-9_-]{20,}/g, REDACTED], // OpenAI-style
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, REDACTED], // GitHub
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, REDACTED], // AWS access key id
];
// Every SerpApi search archive URL: json_endpoint, raw_html_file, prettify_html_file.
const SERPAPI_SEARCH_URL = /https?:\/\/serpapi\.com\/searches\/[^\s"'<>]*/gi;
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
// An IPv4 address that is not part of a longer dotted number or a word.
const IPV4 = new RegExp(`(?<![\\w.])(?:${OCTET}\\.){3}${OCTET}(?!\\w|\\.\\d)`, "g");
// An IPv6 address: 8 groups, or a compressed form with "::". Clock times (06:10:00) never match.
const IPV6 =
  /(?<![\w:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{0,4}::(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{0,4})(?![\w:])/gi;
// The look-behind starts a match only at the start of a run, so a long run with no "@" is read once.
const EMAIL_ADDRESS = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;
const RESERVED_EMAIL_DOMAIN = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/i;
// +91 98765 43210, 0091 98765 43210, 00 44 20 7946 0958
const INTERNATIONAL_PHONE = /(?:\+|(?<![\w+]|\d[.-])00\s?)\d[\d\s().-]{6,}\d/g;
// A phone number must not touch a letter, a digit or "+", and must not be part of a
// decimal or a dashed number (12.9716, 2026-12-01). A sentence-final "." is fine.
const PHONE_PATTERNS = [
  // North American style: (555) 123-4567, 555-123-4567, 555.123.4567
  /(?<![\w+]|\d[.-])\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?!\w|[.-]\d)/g,
  // Indian mobile: any 10 digits that start with 6 to 9, also 98765 43210, optional leading 0
  /(?<![\w+]|\d[.-])0?[6-9]\d{4}[\s-]?\d{5}(?!\w|[.-]\d)/g,
  // Indian landline with an STD code: 080-2345 6789, 022 2345 6789
  /(?<![\w+]|\d[.-])0\d{2,4}[\s-]\d{3,4}[\s-]?\d{4}(?!\w|[.-]\d)/g,
];

// TIP-510. A UUID (8-4-4-4-12 hex digits) names an account, a run or a request at a provider.
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
// The segment after "/app/t/" is a team id in a provider's dashboard link. The slash can be
// doubled, or escaped as "\/" in JSON text inside a string, and the letters can be in any case.
const TEAM_PATH = /((?:\\?\/){1,3}app(?:\\?\/){1,3}t(?:\\?\/){1,3})[^/\\\s"'<>?#]+/gi;
// The value of "feedbackRef" in JSON text inside a string, also with escaped quotes.
const FEEDBACK_REF_TEXT = /(feedbackRef\\?"\s*:\s*\\?")[^"\\]+/gi;
// A number in a link that opens a chat, a call or a text: wa.me/919000000000,
// whatsapp.com/send?phone=919000000000, tel:+91 90000 00000, callto:, sms:.
const WHATSAPP_ME = /(\bwa\.me\/)\+?\d+/gi;
const WHATSAPP_SEND = /(\bwhatsapp(?:\.com\/send|:\/\/send)\/?\?(?:[^\s"'<>#]*&)?phone=)\+?\d+/gi;
// A phone query value of 10 to 15 digits on any host.
const PHONE_QUERY = /((?<=[?&;])phone=)\+?\d{10,15}(?!\d)/gi;
// The start of a call or text link. The number after it is cut in telLinkNumber().
const TEL_LINK = /(?<![A-Za-z0-9])((?:tel|callto|sms|smsto):)(\+?\d[\d\s().-]{4,40})/gi;
// A whole URL path segment of 11 to 15 digits. See isPhoneShapedRun() for what stays. (A 10-digit
// segment that starts with 6 to 9 is already an Indian mobile number: see PHONE_PATTERNS.)
const URL_TEXT = /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>]+/gi;
const PATH_DIGITS = /(?<=\/)\d{11,15}(?!\w|[.-]\d)/g;

// TIP-515. The rules of pass 2: the same links with escaped separators. See scrubEscapedLinks().
/**
 * The one pattern for a link separator, given as the characters it can be. It also matches the
 * separator in JSON text inside a string, escaped any number of times: "\/", "\\/", "\u002f".
 * Put a literal or a look-behind before it, so a long run of backslashes is read once.
 */
function separator(chars: string): string {
  const codes = Array.from(chars, (char) => char.charCodeAt(0).toString(16).padStart(4, "0"));
  return `(?:\\\\*[${chars}]|\\\\+u(?:${codes.join("|")}))`;
}
const SLASH = separator("/");
const COLON = separator(":");
const PLUS = separator("+");
// The start of a link word. An escape just before the word ("\n", "\u002f") can end in a letter or a digit.
const LINK_START = "(?:(?<![A-Za-z0-9])|(?<=\\\\(?:[bfnrt]|u[0-9a-f]{4})))";
// Pass 1 can replace a part of a number, so a placeholder of pass 1 is also a part of a number.
const PART = "\\[(?:PHONE|IP)\\]";
const DIGIT = `(?:\\d|${PART})`;
const GAP = "(?:[\\s().+-]|%[0-9a-f]{2})*";
// The number of a WhatsApp link goes in full, also with separators or URL-encoded ones: "44 20 7946 0000",
// "+44%2020...". A run of 10 or more digits with no "+" is a whole number. After a placeholder, one more digit is
// a count and stays ("[PHONE] 2 adults"). Two or more can be the rest of the number, so they go.
const LINK_NUMBER = `(?:\\d{10,}(?![().-]*\\d)|(?:${PLUS}?\\(?\\d|(?:${PLUS}\\(?|\\()${PART}|${PART}${GAP}(?:${PART}|\\d${GAP}${DIGIT}))(?:${GAP}${DIGIT})*)`;
const ESCAPED_WHATSAPP_ME = new RegExp(`(${LINK_START}wa\\.me${SLASH})${LINK_NUMBER}`, "gi");
// The whole send link is read once, then ESCAPED_PHONE_VALUE finds its number. One pattern for both is
// slow on a long run of backslashes. White space ends the link, but not before more of a number.
const ESCAPED_WHATSAPP_SEND = new RegExp(
  `${LINK_START}whatsapp(?:\\.com${SLASH}|${COLON}${SLASH}{2})send${SLASH}?${separator("?")}(?:[^\\s"'<>#]|\\s+(?=[\\d().+[-]))*`,
  "gi",
);
const ESCAPED_PHONE_VALUE = new RegExp(`((?<=${separator("?&")})phone${separator("=")})${LINK_NUMBER}`, "gi");
const ESCAPED_TEAM_PATH = new RegExp(`((?<=${SLASH})app${SLASH}{1,3}t${SLASH}{1,3})[^/\\\\\\s"'<>?#]+`, "gi");
const ESCAPED_PHONE_QUERY = new RegExp(`((?<=${separator("?&;")})phone${separator("=")})${PLUS}?\\d{10,15}(?!\\d)`, "gi");
// At least 5 characters, or a placeholder after some digits. A space ends the number once it has 10 digits.
const ESCAPED_TEL_LINK = new RegExp(
  `(${LINK_START}(?:tel|callto|sms|smsto)${COLON})${PLUS}?(?=\\d(?:[\\d\\s().-]{4}|[\\d\\s().-]{0,3}${PART}))` +
    `\\d(?:[\\s().-]*${DIGIT}){0,9}(?:[().-]*${DIGIT})*`,
  "gi",
);
const ESCAPED_URL_TEXT = new RegExp(`\\b[a-z][a-z0-9+.-]{0,30}${COLON}${SLASH}{2}[^\\s"'<>]+`, "gi");
// Also 10 digits that start with 6 to 9: PHONE_PATTERNS does not see an Indian mobile number after "\u002f".
const ESCAPED_PATH_DIGITS = new RegExp(`(?<=${SLASH})(?:\\d{11,15}|[6-9]\\d{9})(?!\\w|[.-]\\d)`, "gi");

// A placeholder can create a new match: "+91 000000Authorization: x" has no word
// boundary before "Authorization" until the phone becomes "[PHONE]". A URL-encoded
// secret needs one pass per encoding layer. So scrubString repeats the pass until
// nothing changes, up to MAX_PASSES.
const MAX_PASSES = 10;
const MAX_DECODE_LAYERS = 20;

/**
 * The opaque token for a UUID: "OPAQUE-REMOVED-" and 10 digits that come from a hash of the UUID.
 * The same UUID gives the same token in every fixture and every run. The 10 digits never meet the
 * small counter numbers that the price recorder gives to its own tokens (scripts/record-prices).
 */
function opaqueUuid(uuid: string): string {
  const hash = createHash("sha256").update(uuid.toLowerCase()).digest().readUInt32BE(0);
  return `OPAQUE-REMOVED-${String(1_000_000_000 + hash)}`;
}

/** True for a digit run in a URL path that can be a phone number. A 13-digit run that starts with 1 is a Unix time in milliseconds. */
function isPhoneShapedRun(digits: string): boolean {
  return !(digits.length === 13 && digits.startsWith("1"));
}

/**
 * Replaces the number of a `tel:`, `callto:` or `sms:` link with "[PHONE]" and keeps the text after it.
 * A space ends the number once it has 10 digits, so "tel:9000000000 2 adults" keeps "2 adults".
 * The number never has more than 15 digits.
 */
function telLinkNumber(_match: string, scheme: string, run: string): string {
  let digits = 0;
  let end = 0;
  for (let index = 0; index < run.length; index++) {
    const char = run.charAt(index);
    if (/\d/.test(char)) {
      digits += 1;
      end = index + 1;
      if (digits === 15) {
        break;
      }
    } else if (/\s/.test(char) && digits >= 10) {
      break;
    }
  }
  return `${scheme}${PHONE}${run.slice(end)}`;
}

function countDigits(text: string): number {
  return text.replace(/\D/g, "").length;
}

function scrubPatterns(text: string): string {
  let out = text
    .replace(HEADER_LINE, (_match, before: string, name: string, separator: string, value: string) => {
      // Keep the quotes of a quoted value, so JSON text stays JSON.
      const quote = value.startsWith('"') || value.startsWith("'") ? value.charAt(0) : "";
      return `${before}${name}${separator}${quote}${REDACTED}${quote}`;
    })
    .replace(QUERY_VALUE, `$1$2${REDACTED}`)
    .replace(CREDENTIAL, `$1 ${REDACTED}`)
    .replace(TEAM_PATH, `$1${REDACTED}`)
    .replace(FEEDBACK_REF_TEXT, `$1${REDACTED}`)
    .replace(UUID, opaqueUuid);
  for (const [pattern, replacement] of FORMATS) {
    out = out.replace(pattern, replacement);
  }
  out = out
    .replace(SERPAPI_SEARCH_URL, `https://serpapi.com/searches/${REDACTED}`)
    .replace(IPV4, IP)
    // A bare "::" or a run with less than 2 hex digits is not an address.
    .replace(IPV6, (match) => (match.replace(/[^0-9a-f]/gi, "").length >= 2 ? IP : match))
    .replace(EMAIL_ADDRESS, (match: string, domain: string) => (RESERVED_EMAIL_DOMAIN.test(domain) ? match : EMAIL))
    .replace(WHATSAPP_ME, `$1${PHONE}`)
    .replace(WHATSAPP_SEND, `$1${PHONE}`)
    .replace(PHONE_QUERY, `$1${PHONE}`)
    .replace(TEL_LINK, telLinkNumber)
    .replace(URL_TEXT, (url) => url.replace(PATH_DIGITS, (digits) => (isPhoneShapedRun(digits) ? PHONE : digits)))
    .replace(INTERNATIONAL_PHONE, (match) => {
      const digits = countDigits(match);
      return digits >= 8 && digits <= 17 ? PHONE : match;
    });
  for (const pattern of PHONE_PATTERNS) {
    out = out.replace(pattern, PHONE);
  }
  return out;
}

/** The rules of pass 2. Each one only replaces text with a placeholder. */
function scrubEscapedLinks(text: string): string {
  return text
    .replace(ESCAPED_TEAM_PATH, `$1${REDACTED}`)
    .replace(ESCAPED_WHATSAPP_ME, `$1${PHONE}`)
    .replace(ESCAPED_WHATSAPP_SEND, (link) => link.replace(ESCAPED_PHONE_VALUE, `$1${PHONE}`))
    .replace(ESCAPED_PHONE_QUERY, `$1${PHONE}`)
    .replace(ESCAPED_TEL_LINK, `$1${PHONE}`)
    .replace(ESCAPED_URL_TEXT, (url) => url.replace(ESCAPED_PATH_DIGITS, (digits) => (isPhoneShapedRun(digits) ? PHONE : digits)));
}

function decodeOnce(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function fullyDecoded(text: string): string {
  let current = text;
  for (let layer = 0; layer < MAX_DECODE_LAYERS; layer++) {
    const next = decodeOnce(current);
    if (next === current) {
      break;
    }
    current = next;
  }
  return current;
}

/**
 * One pass of one group of rules. When a secret is visible only after URL decoding, the pass returns the
 * text with one encoding layer removed, and a later pass scrubs it.
 */
function scrubOnce(text: string, rules: (text: string) => string): string {
  const out = rules(text);
  const decoded = decodeOnce(out);
  if (decoded !== out) {
    const deep = fullyDecoded(decoded);
    if (rules(deep) !== deep) {
      return decoded;
    }
  }
  return out;
}

interface Status {
  settled: boolean;
}

function settle(text: string, status: Status, scrub: (text: string) => string): string {
  let current = text;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const next = scrub(current);
    if (next === current) {
      return next;
    }
    current = next;
  }
  status.settled = false;
  return current;
}

function scrubPlainStatus(text: string, status: Status): string {
  return settle(text, status, (current) => scrubOnce(current, scrubPatterns));
}

/**
 * Pass 1: only the rules that do not read escaped separators, until nothing changes. scrubString()
 * runs pass 2 on this result, so pass 2 can only remove more (TIP-515). Exported for the tests.
 */
export function scrubPlainString(text: string): string {
  return scrubPlainStatus(text, { settled: true });
}

function scrubStringStatus(text: string, status: Status): string {
  // A placeholder of pass 2 can create a new match for pass 1, so pass 1 runs again after each pass 2.
  return settle(scrubPlainStatus(text, status), status, (current) => {
    const next = scrubOnce(current, scrubEscapedLinks);
    return next === current ? current : scrubPlainStatus(next, status);
  });
}

/** Scrubs one string. Idempotent when it settles. Otherwise returns the last pass. */
export function scrubString(text: string): string {
  return scrubStringStatus(text, { settled: true });
}

/** The lower-case words of a property name: `hostName` and `host_name` give host, name. */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
}

/** Words of a property name whose text names a person (M2-CEO-19). */
const PERSON_WORDS: ReadonlySet<string> = new Set(["reviewer", "reviewers", "author", "authors", "user", "users", "username", "host", "hosts", "hostname"]);

/** True when a property name says that its text names a person, for example `user_name` or `hostName`. */
function isPersonName(name: string): boolean {
  return nameWords(name).some((word) => PERSON_WORDS.has(word));
}

/** True for the property `feedbackRef` (TIP-510): a provider's handle for a request, not a value to keep. */
function isFeedbackRef(name: string): boolean {
  const words = nameWords(name);
  return words.includes("feedback") && words.includes("ref");
}

/** True for a SerpApi search id: `search_id` anywhere, or `id` inside `search_metadata`. */
function isSearchId(key: string, parent: string | null): boolean {
  return key === "search_id" || (key === "id" && parent === "search_metadata");
}

/** True when a property name says that its number value is a phone number. */
function isPhoneName(name: string): boolean {
  const words = nameWords(name);
  return words.some(
    (word) =>
      word === "tel" || word === "fax" || word.includes("phone") || word.includes("mobile") || word.includes("contact"),
  );
}

function scrubValue(value: unknown, status: Status, parent: string | null = null): unknown {
  if (typeof value === "string") {
    return scrubStringStatus(value, status);
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubValue(item, status, parent));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      let clean: unknown;
      if (SECRET_NAME.test(key) && child !== null) {
        clean = REDACTED;
      } else if (typeof child === "number" && isPhoneName(key)) {
        clean = PHONE;
      } else if (isFeedbackRef(key) && typeof child === "string") {
        clean = REDACTED;
      } else if (isSearchId(key, parent) && child !== null) {
        clean = REDACTED;
      } else if (isPersonName(key) && child !== null && (typeof child === "string" || typeof child === "object")) {
        clean = REDACTED;
      } else {
        clean = scrubValue(child, status, key);
      }
      out[scrubStringStatus(key, status)] = clean;
    }
    return out;
  }
  return value;
}

/** Returns a scrubbed deep copy and whether every string settled. Does not change the input. */
export function scrubFixtureReport(value: unknown): { value: unknown; settled: boolean } {
  const status: Status = { settled: true };
  const clean = scrubValue(value, status);
  return { value: clean, settled: status.settled };
}

/** Returns a scrubbed deep copy of a parsed JSON value. Does not change the input. */
export function scrubFixture(value: unknown): unknown {
  return scrubFixtureReport(value).value;
}

// High-entropy check. A token is a run of 32 or more of [A-Za-z0-9_+=-]. It is
// suspect when its Shannon entropy is at least 3.5 bits per character and it has
// either at least 20% digits, or upper case, lower case and digits together.
// Allow-list: Google place ids (start with "ChIJ"). Placeholders contain "[" and "]",
// so they are never one token. Add an entry here only with a review.
const TOKEN = /[A-Za-z0-9_+=-]{32,}/g;
const MIN_ENTROPY = 3.5;
const ALLOWED_TOKENS: RegExp[] = [/^ChIJ[A-Za-z0-9_-]+$/];

function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const char of text) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function isSuspectToken(token: string): boolean {
  if (ALLOWED_TOKENS.some((pattern) => pattern.test(token)) || entropy(token) < MIN_ENTROPY) {
    return false;
  }
  const digits = countDigits(token);
  const mixed = /[a-z]/.test(token) && /[A-Z]/.test(token) && digits > 0;
  return digits / token.length >= 0.2 || mixed;
}

function hasSuspectToken(text: string): boolean {
  return (text.match(TOKEN) ?? []).some(isSuspectToken);
}

/**
 * Returns a deep copy of a parsed JSON value in which every suspect token (see
 * {@link findSuspectTokens}) in a string or a property name is replaced by `replace(token)`.
 * The recorder (scripts/record-prices.ts) uses it, so a recorded fixture passes `--check`.
 */
export function replaceSuspectTokens(value: unknown, replace: (token: string) => string): unknown {
  const fix = (text: string): string => text.replace(TOKEN, (token) => (isSuspectToken(token) ? replace(token) : token));
  if (typeof value === "string") {
    return fix(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => replaceSuspectTokens(item, replace));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [fix(key), replaceSuspectTokens(child, replace)]));
  }
  return value;
}

function pathSegment(key: string): string {
  return /^[A-Za-z_$][\w$-]{0,30}$/.test(key) ? `.${key}` : "[…]";
}

/** JSON paths (never values) of strings or property names that hold a suspect token. */
export function findSuspectTokens(value: unknown, path = "$"): string[] {
  if (typeof value === "string") {
    return hasSuspectToken(value) ? [path] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findSuspectTokens(item, `${path}[${String(index)}]`));
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, child]) => [
      ...(hasSuspectToken(key) ? [`${path} (property name)`] : []),
      ...findSuspectTokens(child, `${path}${pathSegment(key)}`),
    ]);
  }
  return [];
}

/** The text that the scrubber writes: two-space JSON and a final newline. */
export function formatFixture(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

// Every message names the file and a JSON path only. It never prints a value.
function processFile(file: string, check: boolean): number {
  const text = readFileSync(file, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    process.stderr.write(`${file}: not valid JSON\n`);
    return 1;
  }
  const report = scrubFixtureReport(parsed);
  let code = 0;
  if (!report.settled) {
    process.stderr.write(`${file}: the scrubber did not settle in ${String(MAX_PASSES)} passes. Review the file by hand.\n`);
    code = 1;
  }
  for (const path of findSuspectTokens(report.value)) {
    process.stderr.write(`${file}: high-entropy token at ${path}. Remove it, or add a reviewed allow-list entry.\n`);
    if (check) {
      code = 1;
    }
  }
  if (check) {
    if (JSON.stringify(report.value) !== JSON.stringify(parsed)) {
      process.stderr.write(`${file}: needs scrubbing\n`);
      code = 1;
    }
    return code;
  }
  const output = formatFixture(report.value);
  if (output === text) {
    process.stdout.write(`${file}: unchanged\n`);
  } else {
    writeFileSync(file, output);
    process.stdout.write(`${file}: scrubbed\n`);
  }
  return code;
}

function main(args: string[]): number {
  const check = args.includes("--check");
  const files = args.filter((arg) => arg !== "--check");
  if (files.length === 0) {
    process.stderr.write("Usage: node scripts/scrub-fixture.ts [--check] <file.json>...\n");
    return 2;
  }
  let code = 0;
  for (const file of files) {
    code = Math.max(code, processFile(file, check));
  }
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}

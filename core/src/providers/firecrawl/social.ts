// The shared parts of the social trend sources through Firecrawl Alexandria (TIP-303, TIP-304).
//
// Catalog (free catalog search, docs/notes/tip-303-304.md): provider `anyapi`, capabilities
// `instagram/hashtag-recent-posts`, `instagram/location-posts` and `reddit/subreddit-search`.
// G1-2 and S2-1 approve AnyAPI through Firecrawl. Tipster's own code scrapes nothing.
//
// Every call runs the shared fetch flow (TIP-219, `prices/fetch-flow.ts`): fixture replay, the
// cache (24 h, kind `firecrawl_social`), the live gate, and the budget guard with 5 credits per
// call (`costs.ts`, unverified until the TIP-311 recording). A response that fails its schema
// gets a 5-minute negative cache entry (kind `firecrawl_social_drift`), so a retry does not pay
// again (M3-CEO-3 rule 6).
//
// All social text is untrusted (plan §9 T1, ADR-003 §8, M1-CEO-19). The catalog contracts give
// only the envelope (`items`, `output.data`, `output.found`), not the fields of one post. So the
// row readers accept the common Instagram and Reddit field names, and a row that has no usable
// id is dropped and counted. The field names are (unverified) until TIP-311 records real data.
//
// What a signal keeps, and why (M3-CEO-3):
// - The post id and a link rebuilt from it on an allow-listed host: evidence that the user can
//   open (ADR-003 §8 rule 5). The provider link never passes through.
// - The post time: the trend score counts recent posts (plan §4.6 step 7).
// - An excerpt of at most 200 characters, NFKC-folded and sanitized (TIP-215), with e-mail
//   addresses, phone numbers, Reddit user names and @handles replaced by a placeholder. The
//   signal carries it only inside `<untrusted>` (`excerpt_untrusted`). The plain copy is
//   internal: {@link socialTextOf} gives it to the TIP-307 name rules only. Text that looks like
//   an instruction is withheld (empty excerpt, flag kept).
// - The event dates of the text as `YYYY-MM-DD` strings only (TIP-225). The excerpt masks can
//   remove a date that stands next to a count, so the TIP-307 date rules read the sanitized text
//   before the masks ({@link dateTextOf}). That text and its date expressions are never kept.
// - The @handles that stand alone in the text as `mentions`: candidates for TIP-307, which keeps
//   only the handles that resolve to a place (plan §4.6 step 4). They can name people, so they
//   never reach output before that resolution.
// - The Instagram location tag (numeric id, name only inside `<untrusted>`, rebuilt link): a
//   place candidate and the input of `instagram/location-posts` (plan §4.6 step 6).
//
// What a signal drops: the author or owner (handle, name, id, picture), likes, comments, media
// URLs, every other provider field, and the whole row of a Reddit post that is or may be marked
// adult (M3-CEO-3 rule 5).
import { z } from "zod";
import { TEXT120_MAX, dateSchema, textFlagSchema, timestampSchema, urlSchema, type TextFlag, type Url } from "../../contracts/index.js";
import type { BudgetWarning } from "../../net/budget/guard.js";
import type { CacheSpec } from "../../net/cache/cache.js";
import { ClientError } from "../../net/clients/errors.js";
import { callAlexandria, firecrawlConfigured, readAlexandriaResponse } from "../../net/clients/firecrawl.js";
import type { Env } from "../../env.js";
import { isFixtureMode } from "../../net/live-gate.js";
import { fetchFlow, invalidInput, newSpend, schemaDrift, type FlowCall } from "../../prices/fetch-flow.js";
import type { Cost, SourceContext } from "../../prices/source.js";
import { DEFAULT_REGION_ID, isRegionId, regionLocale } from "../../regions/index.js";
import { EXCERPT_MAX, INPUT_MAX, looksLikeInstruction, sanitizeText, wrapUntrusted, type SanitizedText, type SanitizeFlags } from "../../text/sanitize.js";
// Direct imports: `trends/index.js` also exports modules that import this one.
import { EVENT_DATES_MAX } from "../../trends/contracts.js";
import { extractDates, regionCurrencyWords, type DateAnchor } from "../../trends/dates.js";
import { firecrawlCost } from "./costs.js";
import { OBSERVED_FUTURE_MS } from "./flow.js";

/** The catalog provider. */
export const ANYAPI_PROVIDER = "anyapi";

/** The backend id (ADR-003 §2). Errors and the `<untrusted>` wrapper name it. */
export const ANYAPI_SOURCE_ID = "firecrawl:anyapi" as const;

/** The label that the user sees. */
export const ANYAPI_LABEL = "Instagram and Reddit (AnyAPI through Firecrawl)";

/**
 * The platforms of a post. The same string union as `MentionSource` in TIP-308
 * (`core/src/trends/contracts.ts`). TIP-307 imports the shared one once TIP-308 is on `main`.
 */
export const MENTION_SOURCES = ["instagram", "reddit"] as const;

/** One platform of a post (TIP-308 `MentionSource`). */
export type MentionSource = (typeof MENTION_SOURCES)[number];

/** The catalog capabilities. */
export const SOCIAL_CAPABILITIES = {
  hashtag: "instagram/hashtag-recent-posts",
  location: "instagram/location-posts",
  subreddit: "reddit/subreddit-search",
} as const;

/** One catalog capability of the social sources. */
export type SocialCapability = (typeof SOCIAL_CAPABILITIES)[keyof typeof SOCIAL_CAPABILITIES];

/** Most rows in one response. More is `SCHEMA_DRIFT`: the call asks for {@link SOCIAL_POSTS_MAX}. */
export const SOCIAL_ROWS_RAW_MAX = 200;

/** The `max_items` of each call, and the most posts that one call keeps. */
export const SOCIAL_POSTS_MAX = 50;

/** Most @handles that one post keeps as candidates. */
export const MENTIONS_MAX = 10;

/** How long a schema drift answer stays in the negative cache (M3-CEO-3 rule 6). */
export const DRIFT_TTL_MS = 5 * 60_000;

/** The characters that the first cleaning pass keeps, before the masks and the excerpt cut. */
const CLEAN_MAX = 2_000;

/** A post time before 2010-01-01 is not a real post time. */
const POSTED_MIN_MS = Date.UTC(2010, 0, 1);

/** A number from this value up is a time in milliseconds, below it in seconds (unverified unit). */
const MILLISECONDS_FROM = 1e11;

/** What a post is a signal for: a place or an event (plan §4.6 step 2). */
export const SOCIAL_TOPICS = ["place", "event"] as const;

/** A place or an event. */
export type SocialTopic = (typeof SOCIAL_TOPICS)[number];

/** Personal data that the excerpt replaced with a placeholder. Codes only. */
export const REMOVED_KINDS = ["EMAIL", "PHONE", "USER_REF", "HANDLE"] as const;

/** One kind of removed personal data. */
export type RemovedKind = (typeof REMOVED_KINDS)[number];

/** An Instagram shortcode, as in `https://www.instagram.com/p/<shortcode>/`. */
export const IG_SHORTCODE = /^[A-Za-z0-9_-]{5,40}$/;

/** A numeric id (Instagram media and location ids). */
export const NUMERIC_ID = /^\d{1,20}$/;

/** A Reddit post id in base 36, as in `t3_<id>`. */
export const REDDIT_POST_ID = /^[a-z0-9]{1,12}$/;

/** An @handle candidate, lower case, without "@" (Instagram: letters, digits, "." and "_", 1 to 30). */
export const HANDLE_PATTERN = /^[a-z0-9._]{1,30}$/;

/** The hosts whose provider links a row reader may read an id from. Rebuilt links use `www`. */
const INSTAGRAM_HOSTS: ReadonlySet<string> = new Set(["instagram.com", "www.instagram.com"]);
const REDDIT_HOSTS: ReadonlySet<string> = new Set(["reddit.com", "www.reddit.com"]);

/** The hosts of rebuilt links. A cache read checks them again (M3-CEO-3 rule 6). */
export const SOCIAL_LINK_HOSTS: ReadonlySet<string> = new Set(["www.instagram.com", "www.reddit.com"]);

const INSTAGRAM_POST_PATH = /^\/(?:p|reel|tv)\/([A-Za-z0-9_-]{5,40})\/?$/;
const REDDIT_POST_PATH = /^\/r\/([A-Za-z0-9_]{2,21})\/comments\/([a-z0-9]{1,12})(?:\/[^/]*)?\/?$/;

// The masks run on text that the sanitizer cleaned and NFKC folded, in this order: e-mail
// addresses, phone numbers, Reddit user names, @handles (M3-CEO-3 rule 1, TIP-224). NFKC turns
// the fullwidth "＠" and the small "﹫" into "@". Each pattern runs in linear time: a bounded
// pattern has a fixed bound, and in an open-ended pattern each step can match in one way only.
//
// The part of an e-mail address before "@" has no length limit, so a long one is masked whole
// (item 24). A match starts only at the start of such a part, so the time stays linear. The part
// can hold "'" and "’" (U+2019, which NFKC keeps), as in "o'brien@example.com" (TIP-227).
const EMAIL = /(?<![\p{L}\p{M}\p{N}._%+'’-])[\p{L}\p{M}\p{N}._%+'’-]+@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){1,8}/gu;

// Phone numbers: privacy first (TIP-224 items 17 to 19). A run is digit groups that characters
// join, where a joining character is not a letter, a digit or a line break. A join has no length
// limit (TIP-227, M3-CEO-11 rule 3), so "98765 ----- 43210" is one run. Some letters
// look like a dash or a dot, and they join too (item 26): every modifier letter, U+4E00, U+01C0,
// U+A78F, and U+3161, which NFKC turns into U+1173. A run of
// 10 or more digits is masked, unless every digit group in it is part of a date or a time. The
// first capture group holds a "+" or "(" in front of the run, the second one holds the run. Each
// step of the loop ends on a digit group and no joining character is a digit.
const JOIN = String.raw`(?:[^\p{L}\p{N}\n\r\u0085\u2028\u2029]|[\p{Lm}\u4E00\u01C0\uA78F\u3161\u1173])`;
const RUN = new RegExp(String.raw`([+(]{0,3})(\p{N}+(?:${JOIN}+\p{N}+)*)`, "gu");
// The date copy keeps the TIP-224 join of 1 to 4 characters (TIP-227 item 25). With a longer
// join, a date and a short number far from it would be one run, and the date would be lost.
const DATE_RUN = new RegExp(String.raw`([+(]{0,3})(\p{N}+(?:${JOIN}{1,4}\p{N}+)*)`, "gu");

/** The fewest digits of a phone number. */
const PHONE_DIGITS_MIN = 10;

// Dates and times (item 19). `\d` is an ASCII digit only, so a digit of another script is never
// part of a date or a time. The day can have one digit (item 11), the month has two.
const DAY = String.raw`(?:0?[1-9]|[12]\d|3[01])`;
const MONTH = String.raw`(?:0[1-9]|1[0-2])`;
const YEAR = String.raw`(?:19|20)\d{2}`;
/** A day-first date with the separator `sep`, with or without a year. */
function dayFirstDate(sep: string): string {
  return String.raw`${DAY}${sep}${MONTH}(?:${sep}(?:${YEAR}|\d{2}))?`;
}
/** A date that holds "-": an ISO date, or a day-first date with "-". */
const HYPHEN_DATE = String.raw`(?:${YEAR}-${MONTH}-(?:0[1-9]|[12]\d|3[01])|${dayFirstDate("-")})`;
/** A day-first date with "/" or ".". */
const OTHER_DATE = `(?:${dayFirstDate("/")}|${dayFirstDate(String.raw`\.`)})`;
const TIME = String.raw`(?:[01]?\d|2[0-3])[.:][0-5]\d`;
/** The dashes of a range: "-", U+2010 to U+2015 and the minus sign. */
const DASH = String.raw`[-\u2010-\u2015\u2212]`;
/** The dashes of a range other than "-". */
const LONG_DASH = String.raw`[\u2010-\u2015\u2212]`;

// One word of a run (a part with no space in it) that is a date, a time, or a range of two of one
// kind. In a range the dash differs from the separator inside its dates. So "." and "-" never join
// two dates or times into one word, and a number in pairs such as "06.12.34.18.45" is no date.
const WHEN = new RegExp(
  `^(?:${HYPHEN_DATE}|${OTHER_DATE}|${TIME}(?:${DASH}${TIME})?|${OTHER_DATE}${DASH}${OTHER_DATE}|${HYPHEN_DATE}${LONG_DASH}${HYPHEN_DATE})$`,
  "u",
);

// A 12-hour clock value counts only before "am" or "pm", as the end of a run, or as the start of a
// range that ends there ("7-11pm", "7 - 11 p.m.").
const CLOCK = String.raw`(?:${TIME}|0?[1-9]|1[0-2])`;
const LAST_CLOCK = new RegExp(`^(?:${CLOCK}${DASH})?${CLOCK}$`, "u");
const FIRST_CLOCK = new RegExp(`^${CLOCK}$`, "u");
const SPACED_DASH = new RegExp(`^ ?${DASH} ?$`, "u");
const MERIDIEM = /^ ?[ap]\.?m(?![\p{L}\p{N}])/iu;
/** The characters after a run that {@link MERIDIEM} reads. */
const MERIDIEM_CHARS = 6;

// The excerpt reads dates and times more narrowly than the date copy (TIP-227 item 15, TIP-224
// RT-11): a run such as "9.45 8.12 23.10" is a phone number written as times. The exemption may
// only narrow (the TIP-224 permanent rule). A word of a run counts in the excerpt when:
// a. it is a date with a year, or one word that holds a range of two dates or two times,
// b. it is a day-month, and a dash joins it to a day-month next to it, or the next word has the
//    form of a time,
// c. it is a time, and a dash joins it to a time next to it, or the word before has the form of
//    a date,
// d. it is a 12-hour clock value before "am" or "pm" (hour 1 to 12).
// "Has the form of" means that the word matches the pattern, whether it counts or not.
const DATE_RANGE = `${OTHER_DATE}${DASH}${OTHER_DATE}|${HYPHEN_DATE}${LONG_DASH}${HYPHEN_DATE}`;
const ALONE = new RegExp(
  String.raw`^(?:${YEAR}-${MONTH}-(?:0[1-9]|[12]\d|3[01])|${DAY}([-/.])${MONTH}\1(?:${YEAR}|\d{2})|${TIME}${DASH}${TIME}|${DATE_RANGE})$`,
  "u",
);
const DAY_MONTH = new RegExp(`^${DAY}[-/.]${MONTH}$`, "u");
const TIME_ONLY = new RegExp(`^${TIME}$`, "u");
const DATE_FORM = new RegExp(`^(?:${HYPHEN_DATE}|${OTHER_DATE}|${DATE_RANGE})$`, "u");
const TIME_FORM = new RegExp(`^${TIME}(?:${DASH}${TIME})?$`, "u");
const CLOCK_12 = String.raw`(?:0?[1-9]|1[0-2])(?:[.:][0-5]\d)?`;
const LAST_CLOCK_12 = new RegExp(`^(?:${CLOCK_12}${DASH})?${CLOCK_12}$`, "u");
const FIRST_CLOCK_12 = new RegExp(`^${CLOCK_12}$`, "u");

// A Reddit user name of any length, in any case, with its combining marks (item 22), after "u/" or
// "user/" (item 30). A phone placeholder inside the name is part of it.
const USER_NAME = String.raw`u(?:ser)?\/(?:[\p{L}\p{M}\p{N}_-]|\[phone\]){3,}`;
// A chain of user names, as in "user/a/user/b", in one match (TIP-227 item 23). Before, one pass
// masked only the first name of a chain, because the look-behind saw the letter before the next
// "/". The mask loop then ran once for each name: quadratic time.
const USER_REF = new RegExp(String.raw`(?<![\p{L}\p{N}_/])\/?${USER_NAME}(?:\/${USER_NAME})*`, "giu");
/** One user name of a {@link USER_REF} chain. */
const ONE_USER = new RegExp(String.raw`\/?${USER_NAME}`, "giu");

// A profile path on a short link domain that the sanitizer keeps (item 30). The whole link becomes
// "[handle]".
const PROFILE_LINK = /(?<![\p{L}\p{N}_-])(?:instagr\.am|linktr\.ee)\/[^\s…]+/giu;

// A word that can hold an "@": the characters of an e-mail address or a UPI id, "@", and the phone
// and e-mail placeholders (items 20 and 22). The mask reads each word once. So the "a@" that stays
// when the e-mail mask takes "b@c.com" out of "a@b@c.com" is masked too. "'" and "’" are word
// characters, as in an e-mail name (TIP-227), so "o’brien@okbank" is one word.
const AT_WORD = /(?:[\p{L}\p{M}\p{N}._%+'’@-]|\[(?:phone|email)\])+/gu;
/** An "@" with a handle character or a placeholder of {@link AT_WORD} after it. */
const HAS_HANDLE = /@(?:[\p{L}\p{M}\p{N}._]|\[(?:phone|email)\])/u;
/** A text that ends in a handle character, so an "@" after it does not stand alone. */
const ENDS_IN_HANDLE = /(?:[\p{L}\p{M}\p{N}._]|\[(?:phone|email)\])$/u;
/** A character that ends an @handle, but not the local part of a UPI id: "@cafe's" is "@cafe" and "'s". */
const AFTER_HANDLE = /[%+'’-]/u;

// A placeholder with "(" right after it. The sanitizer would read the two as a markdown link, drop
// the part in parentheses and leave a bare word that a mask can match again, once for each pair.
const PLACEHOLDER_LINK = /\[(?:email|phone|handle|user)\](?=\()/gu;

// A placeholder and ":" at the start of the text. The sanitizer would read the line as a markdown
// reference definition and remove all of it (item 25).
const PLACEHOLDER_DEFINITION = /^(\[(?:email|phone|handle|user)\]):/u;

// The named entities that the sanitizer keeps and that can hide a number or a handle (item 29).
// NFKC runs first, so their fullwidth forms count too.
// The bracket entities decode too, so that the bracketed "at" and "dot" masks see them (TIP-227
// item 27).
const SOCIAL_ENTITY = /&(shy|ndash|mdash|hyphen|dash|minus|period|sol|commat|lsqb|rsqb|lbrack|rbrack|lpar|rpar|lcub|rcub);/giu;
const SOCIAL_ENTITIES: Readonly<Record<string, string>> = {
  shy: "\u00ad",
  ndash: "\u2013",
  mdash: "\u2014",
  hyphen: "\u2010",
  dash: "\u2010",
  minus: "\u2212",
  period: ".",
  sol: "/",
  commat: "@",
  lsqb: "[",
  rsqb: "]",
  lbrack: "[",
  rbrack: "]",
  lpar: "(",
  rpar: ")",
  lcub: "{",
  rcub: "}",
};

// Every other named entity that the sanitizer does not decode becomes "_", which joins both digit
// groups and handle names (TIP-227, fail closed): "98765&figdash;43210" is one run.
const OTHER_ENTITY = /&(?!(?:amp|lt|gt|quot|apos|nbsp);)[a-z][a-z0-9]{1,31};/giu;

// "[at]", "(at)" and "{at}" become "@", and the same forms of "dot" become ".", with the white space
// and format characters (such as U+200B) inside the brackets and around them (TIP-227 items 12 and
// 26, TIP-224 RT-13). The plain words stay. The match starts at the first character of a run of
// such characters, so that a long run is read once.
const BRACKET_AT = /(?<![\s\p{Cf}])[\s\p{Cf}]*[[({][\s\p{Cf}]*at[\s\p{Cf}]*[\])}][\s\p{Cf}]*/giu;
const BRACKET_DOT = /(?<![\s\p{Cf}])[\s\p{Cf}]*[[({][\s\p{Cf}]*dot[\s\p{Cf}]*[\])}][\s\p{Cf}]*/giu;

/** The ellipsis that the excerpt cut adds. */
const ELLIPSIS = "…";
/** The most times that the first pass folds and cleans a text again. */
const FOLD_ROUNDS = 4;
/** The characters that can start markup or an entity. */
const MARKUP_STARTS = /[&<>[\]()]/gu;

/** A rebuilt link: an https `Url` on one of the {@link SOCIAL_LINK_HOSTS}. */
const socialLinkSchema = urlSchema.refine((value) => SOCIAL_LINK_HOSTS.has(new URL(value).host), {
  message: "Must be a rebuilt Instagram or Reddit link.",
});

/** One Instagram location tag, as the cache stores it. The name is the cleaned plain text. */
const cachedLocationSchema = z.strictObject({
  id: z.string().regex(NUMERIC_ID),
  name: z.string().max(TEXT120_MAX * 2).nullable(),
  link: socialLinkSchema,
});

/**
 * One cleaned post, as the cache stores it (M2-CEO-9 M4). It holds no author field and no raw
 * provider text. `excerpt` can hold 200 code points, which is up to 400 UTF-16 units. A cached
 * link must be on a {@link SOCIAL_LINK_HOSTS} host, else the cache read is a miss.
 */
export const socialPostSchema = z.strictObject({
  post_id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  posted_at: timestampSchema.nullable(),
  excerpt: z.string().max(EXCERPT_MAX * 2),
  text_flags: z.array(textFlagSchema),
  removed: z.array(z.enum(REMOVED_KINDS)),
  link: socialLinkSchema.nullable(),
  location: cachedLocationSchema.nullable(),
  mentions: z.array(z.string().regex(HANDLE_PATTERN)).max(MENTIONS_MAX),
  event_dates: z.array(dateSchema).max(EVENT_DATES_MAX),
});

/** One cleaned post (internal: the cache and the flow). */
export type SocialPost = z.infer<typeof socialPostSchema>;

/** One cleaned response page: what the cache stores and the flow returns. */
export const socialPageSchema = z.strictObject({
  /** False when the provider found nothing (`output.found` false, or no rows). */
  found: z.boolean(),
  /** True when every row was dropped, or more than half of the kept posts have no time (M3-CEO-3 rule 9). */
  shape_unknown: z.boolean(),
  posts: z.array(socialPostSchema).max(SOCIAL_POSTS_MAX),
  /** Rows dropped: no usable id, a repeated id, or another reason of the row reader. */
  skipped: z.number().int().min(0),
});

/** One cleaned response page. */
export type SocialPage = z.infer<typeof socialPageSchema>;

/**
 * The top-level response of each capability (catalog contract: `items`, `output.data`,
 * `output.found`, `provider`, `source`, `hint`). `output.data` is a list of posts, or null on a
 * miss. A response that fails this schema is `SCHEMA_DRIFT` (ADR-003 §6). That a list
 * capability puts the posts straight into `output.data` is (unverified).
 */
export const socialEnvelopeSchema = z.object({
  output: z.object({
    data: z.array(z.unknown()).max(SOCIAL_ROWS_RAW_MAX).nullable(),
    found: z.boolean().nullable().optional(),
  }),
});

/** A validated envelope. */
export type SocialEnvelope = z.infer<typeof socialEnvelopeSchema>;

/** The query that started a call: a hashtag, a location id, or a subreddit and its search text. */
export interface SocialSeed {
  readonly kind: "hashtag" | "location" | "subreddit";
  /** The hashtag without "#", the location id, or the subreddit without "r/". */
  readonly value: string;
  /** The search text of a subreddit search, else null. */
  readonly query: string | null;
}

/** One Instagram location tag of a signal. */
export interface SocialLocation {
  /** The numeric Instagram location id. */
  readonly id: string;
  /** The cleaned name inside `<untrusted>`, or null when it is empty or looks like an instruction. */
  readonly name_untrusted: string | null;
  readonly link: Url;
}

/**
 * One social signal (TIP-303, TIP-304). TIP-308 defines the candidate signal contract of the
 * trend run, and TIP-307 maps these signals to it. A signal maps to a TIP-308 `TrendMention`
 * (`source`, `url`, `posted_at`) only when `link` and `posted_at` are both present
 * ({@link trendMentionOf}). No field holds plain post text: the excerpt and the location name go
 * out only inside `<untrusted>` (M3-CEO-3 rule 3).
 */
export interface SocialSignal {
  /** The backend id, `firecrawl:anyapi`. */
  readonly provider: typeof ANYAPI_SOURCE_ID;
  /** The platform of the post (TIP-308 `MentionSource`). */
  readonly source: MentionSource;
  readonly capability: SocialCapability;
  readonly topic: SocialTopic;
  readonly seed: SocialSeed;
  readonly post_id: string;
  /** The UTC post time, or null when it is missing, not valid, or more than 2 minutes ahead. */
  readonly posted_at: string | null;
  /** The cleaned excerpt inside `<untrusted source="firecrawl:anyapi">` (ADR-003 §8 rule 3). */
  readonly excerpt_untrusted: string;
  readonly text_flags: TextFlag[];
  readonly removed: RemovedKind[];
  /** The rebuilt post link, or null when the row has no usable link id. */
  readonly link: Url | null;
  readonly location: SocialLocation | null;
  /**
   * @handle candidates for TIP-307. They can name people: they never reach output before TIP-307
   * resolves them to a place (M3-CEO-3 rule 4).
   */
  readonly mentions: string[];
  /**
   * The event dates of the post as `YYYY-MM-DD`, sorted, each once, at most `EVENT_DATES_MAX`
   * (TIP-225). Empty when `posted_at` is null or the text is withheld.
   */
  readonly event_dates: string[];
  /** When the response arrived (no provider time is known). */
  readonly fetched_at: string;
}

/** The plain text of a signal: internal, for the TIP-307 rules only, never for output. */
export interface SocialText {
  readonly excerpt: string;
  readonly location_name: string | null;
}

/** The plain text of each signal. A WeakMap keeps it off the signal type (M3-CEO-3 rule 3). */
const PLAIN_TEXT = new WeakMap<SocialSignal, SocialText>();

/**
 * The plain cleaned text of a signal, for the TIP-307 name rules. Internal: never
 * output it. Undefined for an object that no social call made.
 */
export function socialTextOf(signal: SocialSignal): SocialText | undefined {
  return PLAIN_TEXT.get(signal);
}

/** A TIP-308 `TrendMention` (same shape), or undefined when the signal has no link or no time. */
export function trendMentionOf(signal: SocialSignal): { source: MentionSource; url: Url; posted_at: string } | undefined {
  if (signal.link === null || signal.posted_at === null) {
    return undefined;
  }
  return { source: signal.source, url: signal.link, posted_at: signal.posted_at };
}

/**
 * Warnings of one call, codes only:
 * - `NO_RESULTS`: the provider found no post. A valid empty answer, not an error (M2-CEO-11).
 * - `SHAPE_UNKNOWN`: every row was dropped, or more than half of the kept posts have no time.
 *   The provider fields may not be the ones that the readers expect (M3-CEO-3 rule 9).
 */
export type SocialWarning = "NO_RESULTS" | "SHAPE_UNKNOWN";

/** The result of one social call. A failed call throws a `ClientError` (ADR-003 §6). */
export interface SocialResult {
  readonly signals: SocialSignal[];
  readonly skipped: number;
  readonly warnings: SocialWarning[];
  /** The credits that the budget guard settled. 0 for a cache hit and in fixture mode. */
  readonly cost: Cost;
  readonly cache_hit: boolean;
  readonly fetched_at: string;
  readonly budget_warnings: BudgetWarning[];
}

/** The social source facts: key check and cost per call (ADR-003 §2 and §5). */
export const anyapiSocialSource = {
  id: ANYAPI_SOURCE_ID,
  backend: "firecrawl",
  label: ANYAPI_LABEL,
  /** True when Firecrawl has a key. */
  configured(env: Env): boolean {
    return firecrawlConfigured(env);
  },
  /** The cost of one call of `capability`. It ignores the cache. */
  estimate(capability: SocialCapability): Cost {
    return { firecrawl_credits: socialCredits(capability), serpapi_searches: 0 };
  },
} as const;

/**
 * The credit estimate of one call (ADR-003 §5).
 *
 * @throws Error when the cost table has no row for the call. That is a bug: the guard cannot
 *   reserve for a call without an estimate.
 */
export function socialCredits(capability: SocialCapability): number {
  const credits = firecrawlCost(ANYAPI_PROVIDER, capability);
  if (credits === undefined) {
    throw new Error(`The Firecrawl cost table has no row for ${ANYAPI_PROVIDER} ${capability}.`);
  }
  return credits;
}

/**
 * The region id of a query, the default region when it names none.
 *
 * @throws ClientError `INVALID_INPUT` for an unknown region id.
 */
export function regionOf(region: string | undefined): string {
  const regionId = region ?? DEFAULT_REGION_ID;
  if (!isRegionId(regionId)) {
    throw invalidInput(ANYAPI_SOURCE_ID);
  }
  return regionId;
}

/** What the date rules need from a region: its time zone and its currency words. */
export type DateRegion = Pick<DateAnchor, "timeZone" | "currencyWords">;

/**
 * The date facts of a region (TIP-225).
 *
 * @throws ClientError `INVALID_INPUT` for an unknown region id.
 */
export function dateRegionOf(regionId: string): DateRegion {
  const locale = regionLocale(regionId);
  if (locale === undefined) {
    throw invalidInput(ANYAPI_SOURCE_ID);
  }
  return { timeZone: locale.timeZone, currencyWords: regionCurrencyWords(regionId) };
}

/** The text flags of `flags` (ADR-003 §8 rule 2). */
function textFlagsOf(flags: SanitizeFlags): TextFlag[] {
  const pairs: readonly (readonly [boolean, TextFlag])[] = [
    [flags.looks_like_instruction, "INSTRUCTION_LIKE"],
    [flags.had_url, "URL"],
    [flags.had_markup, "MARKUP"],
    [flags.had_hidden_chars, "HIDDEN_CHARS"],
    [flags.truncated, "TRUNCATED"],
    [flags.empty_after_clean, "EMPTY"],
  ];
  return pairs.filter(([set]) => set).map(([, flag]) => flag);
}

/** Replaces every match of `pattern` with `placeholder`, and records `kind` when there was one. */
function mask(text: string, pattern: RegExp, placeholder: string, kind: RemovedKind, removed: Set<RemovedKind>): string {
  const result = text.replace(pattern, placeholder);
  if (result !== text) {
    removed.add(kind);
  }
  return result;
}

/** Replaces each Reddit user name of `text` with "u/[user]", each name of a chain on its own. */
function maskUsers(text: string): string {
  return text.replace(USER_REF, (chain) => chain.replace(ONE_USER, "u/[user]"));
}

/** Which words of a run count as a date or a time. `joins[i]` is the join after `words[i]`. */
type WordCounts = (words: readonly string[], joins: readonly string[], meridiem: boolean) => boolean[];

/** Marks the 12-hour clock values before "am" or "pm" at the end of a run (TIP-224 item 19). */
function countClock(counts: boolean[], words: readonly string[], joins: readonly string[], last: RegExp, first: RegExp): void {
  const end = words.length - 1;
  if (last.test(String(words[end]))) {
    counts[end] = true;
    if (SPACED_DASH.test(String(joins[end - 1])) && first.test(String(words[end - 1]))) {
      counts[end - 1] = true;
    }
  }
}

/** The date copy: every word that is a date or a time ({@link WHEN}) counts (TIP-224 item 19). */
function dateCopyCounts(words: readonly string[], joins: readonly string[], meridiem: boolean): boolean[] {
  const counts = words.map((word) => WHEN.test(word));
  if (meridiem) {
    countClock(counts, words, joins, LAST_CLOCK, FIRST_CLOCK);
  }
  return counts;
}

/** The excerpt: rules a to d of {@link ALONE} and the patterns after it (TIP-227 item 15). */
function excerptCounts(words: readonly string[], joins: readonly string[], meridiem: boolean): boolean[] {
  // True when a join that is a dash links the words at `index` and `other`, and `other` matches `form`.
  const dashed = (index: number, other: number, form: RegExp): boolean =>
    SPACED_DASH.test(String(joins[Math.min(index, other)])) && form.test(String(words[other]));
  const counts = words.map((word, index) => {
    const [before, after] = [index - 1, index + 1];
    const dayMonth = DAY_MONTH.test(word) && (dashed(index, before, DAY_MONTH) || dashed(index, after, DAY_MONTH) || TIME_FORM.test(String(words[after])));
    const time = TIME_ONLY.test(word) && (dashed(index, before, TIME_ONLY) || dashed(index, after, TIME_ONLY) || DATE_FORM.test(String(words[before])));
    return ALONE.test(word) || dayMonth || time;
  });
  if (meridiem) {
    countClock(counts, words, joins, LAST_CLOCK_12, FIRST_CLOCK_12);
  }
  return counts;
}

/**
 * The phone rule for one run of {@link PHONE_DIGITS_MIN} or more digits. The run is read as words,
 * which a join with a space separates. A word counts when it is a date or a time ({@link WHEN}).
 * The words between those are numbers:
 * - when each such part has {@link PHONE_DIGITS_MIN} or more digits, each part becomes "[phone]",
 *   and the dates and times stay,
 * - when one part has fewer, the whole run becomes "[phone]" (items 12 and 17),
 * - when there is no such part, the run stays (item 19).
 *
 * `meridiem` is true when "am" or "pm" comes after the run. `countsOf` tells which words count: the
 * date copy uses {@link dateCopyCounts}, the excerpt the narrower {@link excerptCounts}.
 */
function maskRun(prefix: string, run: string, meridiem: boolean, countsOf: WordCounts = dateCopyCounts): string {
  // The digit groups are at the even indexes, the joins at the odd ones.
  const pieces = run.split(/(\P{N}+)/u);
  const words = [String(pieces[0])];
  const joins: string[] = [];
  for (let index = 1; index < pieces.length; index += 2) {
    const join = String(pieces[index]);
    const group = String(pieces[index + 1]);
    // The first pass turns every white space character into a space.
    if (join.includes(" ")) {
      joins.push(join);
      words.push(group);
    } else {
      words.push(`${String(words.pop())}${join}${group}`);
    }
  }
  const counts = countsOf(words, joins, meridiem);
  const parts: { join: string; text: string; when: boolean }[] = [];
  for (const [index, text] of words.entries()) {
    const when = counts[index] === true;
    const join = index === 0 ? "" : String(joins[index - 1]);
    const previous = parts.at(-1);
    if (!when && previous?.when === false) {
      previous.text += `${join}${text}`;
    } else {
      parts.push({ join, text, when });
    }
  }
  if (parts.some((part) => !part.when && digitCount(part.text) < PHONE_DIGITS_MIN)) {
    return "[phone]";
  }
  return parts.map((part, index) => `${part.join}${part.when ? `${index === 0 ? prefix : ""}${part.text}` : "[phone]"}`).join("");
}

/** The number of digits of `text`. */
function digitCount(text: string): number {
  return text.replace(/\P{N}/gu, "").length;
}

/** Replaces each phone number of `text` with "[phone]" (M3-CEO-3 rule 2, TIP-224). */
function maskPhones(text: string, removed: Set<RemovedKind>): string {
  return text.replace(RUN, (match: string, prefix: string, run: string, offset: number) => {
    if (digitCount(run) < PHONE_DIGITS_MIN) {
      return match;
    }
    const end = offset + match.length;
    const result = maskRun(prefix, run, MERIDIEM.test(text.slice(end, end + MERIDIEM_CHARS)), excerptCounts);
    if (result !== match) {
      removed.add("PHONE");
    }
    return result;
  });
}

/** `text` without its final dots. */
function withoutFinalDots(text: string): string {
  let end = text.length;
  while (text[end - 1] === ".") {
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * "[handle]" for a word with an @handle, else the word. Final dots stay after the placeholder
 * (item 15), except when the handle is made of dots only.
 */
function handlePlaceholder(word: string): string {
  if (!HAS_HANDLE.test(word)) {
    return word;
  }
  const body = withoutFinalDots(word);
  return HAS_HANDLE.test(body) ? `[handle]${word.slice(body.length)}` : "[handle]";
}

/**
 * Masks the "@" parts of one word (item 20), and adds the @handles that stand alone to `found`.
 * When a handle character comes before the first "@", the word is a UPI id, a partial e-mail
 * address or a glued handle: the whole word is masked. Else the word is an @handle or a chain of
 * handles, and the rest of the word after "-", "%" or "+" is read on its own.
 */
function maskAtWord(word: string, found: string[]): string {
  const at = word.indexOf("@");
  if (at < 0) {
    return word;
  }
  const head = word.slice(0, at);
  if (ENDS_IN_HANDLE.test(head)) {
    return handlePlaceholder(word);
  }
  const tail = word.slice(at);
  const stop = tail.search(AFTER_HANDLE);
  const end = stop < 0 ? tail.length : stop;
  const chain = tail.slice(0, end);
  // A handle stands alone when its "@" is the first one, or comes right after another "@".
  const names = chain.split("@");
  found.push(...names.filter((_name, index) => names[index - 1] === ""));
  return `${head}${handlePlaceholder(chain)}${maskAtWord(tail.slice(end), found)}`;
}

/**
 * Replaces every @handle of `text` with a placeholder and adds the handles that stand alone to
 * `mentions`: lower case, without final dots, 1 to 30 characters of {@link HANDLE_PATTERN} with a
 * letter or digit. A handle that looks like an instruction, with "_" and "." read as spaces, is
 * not a candidate (M3-CEO-3 rule 4).
 */
function maskHandles(text: string, removed: Set<RemovedKind>, mentions: string[]): string {
  const found: string[] = [];
  const result = text.replace(AT_WORD, (word) => maskAtWord(word, found));
  if (result !== text) {
    removed.add("HANDLE");
  }
  const names = found.map((name) => withoutFinalDots(name.toLowerCase()));
  mentions.push(
    ...names.filter((name) => HANDLE_PATTERN.test(name) && /[a-z0-9]/u.test(name) && !looksLikeInstruction(name.replace(/[_.]/gu, " "))),
  );
  return result;
}

/**
 * Runs the masks over `text`, in their order. It keeps a placeholder apart from a "(" after it, and
 * removes the ":" after a placeholder that starts the text.
 */
function maskAll(text: string, removed: Set<RemovedKind>, mentions: string[]): string {
  const noEmail = mask(text, EMAIL, "[email]", "EMAIL", removed);
  const noPhone = maskPhones(noEmail, removed);
  const noUser = maskUsers(noPhone);
  if (noUser !== noPhone) {
    removed.add("USER_REF");
  }
  const noLink = mask(noUser, PROFILE_LINK, "[handle]", "HANDLE", removed);
  return maskHandles(noLink, removed, mentions).replace(PLACEHOLDER_LINK, "$& ").replace(PLACEHOLDER_DEFINITION, "$1 ");
}

/** Cleaned social text: the text, its flags, what was removed, and the @handle candidates. */
export interface CleanedText {
  readonly text: string;
  readonly flags: TextFlag[];
  readonly removed: RemovedKind[];
  readonly mentions: string[];
}

/** NFKC, except that "…" stays: the excerpt cut adds it, and NFKC would turn it into "...". */
function fold(text: string): string {
  return text
    .split(ELLIPSIS)
    .map((part) => part.normalize("NFKC"))
    .join(ELLIPSIS);
}

/**
 * {@link fold}, then the {@link SOCIAL_ENTITIES} become their characters, every other named entity
 * becomes `other` ("_" by default), and, when `brackets` is true, the bracketed "at" and "dot"
 * become "@" and ".": the text that the sanitizer reads.
 */
function foldAndDecode(text: string, other = "_", brackets = true): string {
  const decoded = fold(text)
    .replace(SOCIAL_ENTITY, (_match, name: string) => String(SOCIAL_ENTITIES[name.toLowerCase()]))
    .replace(OTHER_ENTITY, other);
  return brackets ? decoded.replace(BRACKET_AT, "@").replace(BRACKET_DOT, ".") : decoded;
}

/**
 * One round of pass 1: {@link foldAndDecode} and the sanitizer. `strip` also removes every
 * character that can start markup. The "_" of an unknown entity joins the words around it, so that
 * an instruction pattern can miss them: the instruction check also reads a copy with each such
 * entity as a space, in every round, so a nested entity is caught too (TIP-227 items 24, 32, 33).
 */
function decodeAndClean(text: string, brackets = true, strip = false): SanitizedText {
  const prepare = (other: string): string => {
    const decoded = foldAndDecode(text, other, brackets);
    return strip ? decoded.replace(MARKUP_STARTS, " ") : decoded;
  };
  const decoded = prepare("_");
  const result = sanitizeText(decoded, CLEAN_MAX);
  const spaced = prepare(" ");
  if (spaced !== decoded) {
    result.flags.looks_like_instruction ||= sanitizeText(spaced, CLEAN_MAX).flags.looks_like_instruction;
  }
  return result;
}

/** Adds the flags of a further cleaning pass to `flags`. */
function addFlags(flags: SanitizeFlags, more: SanitizeFlags): void {
  flags.truncated ||= more.truncated;
  flags.had_markup ||= more.had_markup;
  flags.had_hidden_chars ||= more.had_hidden_chars;
  flags.had_url ||= more.had_url;
  flags.looks_like_instruction ||= more.looks_like_instruction;
}

/**
 * Pass 1: NFKC and the social entities, then the sanitizer, until the text stays the same, so that no mask runs on text
 * that a later clean changes (item 21). Fullwidth markup becomes markup before the sanitizer
 * reads it. An entity can decode to a fullwidth character, which needs one more round. Text that
 * still changes after {@link FOLD_ROUNDS} rounds loses every character that can start markup.
 * The first round reads no bracketed "at" or "dot": the sanitizer first turns entities and tags
 * around them into spaces, so that the bracket masks see those spaces (TIP-227 item 33).
 */
function foldAndClean(raw: string): SanitizedText {
  let current = decodeAndClean(raw.slice(0, INPUT_MAX), false);
  const flags = { ...current.flags, truncated: current.flags.truncated || raw.length > INPUT_MAX };
  for (let round = 0; round < FOLD_ROUNDS; round += 1) {
    const next = decodeAndClean(current.text);
    addFlags(flags, next.flags);
    if (next.text === current.text) {
      return { text: current.text, flags };
    }
    current = next;
  }
  const bare = decodeAndClean(current.text, true, true);
  addFlags(flags, bare.flags);
  return { text: bare.text, flags };
}

/**
 * Sanitizes `text` to at most `limit` characters and masks it again, until no mask changes it
 * (item 21). The sanitizer can remove markup that a placeholder made, and the cut can break a
 * date or a time, so that its run is a number now. Each change by a mask removes digits, an "@"
 * or a user name, so the loop ends.
 */
function cleanAndMask(text: string, limit: number, removed: Set<RemovedKind>, mentions: string[]): SanitizedText {
  let next = text;
  let truncated = false;
  let cleaned: SanitizedText;
  do {
    cleaned = sanitizeText(next, limit);
    truncated ||= cleaned.flags.truncated;
    next = maskAll(cleaned.text, removed, mentions);
  } while (next !== cleaned.text);
  return { text: cleaned.text, flags: { ...cleaned.flags, truncated } };
}

// Event dates (TIP-225). The date rules read a copy of the pass 1 text. In that copy the e-mail,
// user name, profile link and @handle masks run as in the excerpt, so a number inside an address
// or a name is never a date. The phone rule is the only one that differs: it also keeps a run
// that the excerpt masks when almost every digit of the run is in a whole date or time word, as
// in "12/12/2026 - 15/12/2026, 5". Only the parsed dates leave this module.

/**
 * The most digits outside date and time words in a hidden run that the date rules still read. A
 * date has 3 digits or more, so a word that holds a date and any other digit is always over it.
 */
const LOOSE_DIGITS_MAX = 3;

/** A join with a space: it separates the words of a run, as in {@link maskRun}. */
const WORD_GAP = /[^\p{N} ]* \P{N}*/u;

/** The digits of a run that are not in a word which is a date or a time ({@link WHEN}). */
function looseDigits(run: string): number {
  return digitCount(
    run
      .split(WORD_GAP)
      .filter((word) => !WHEN.test(word))
      .join(""),
  );
}

/**
 * `text` without the end that a cut can have broken: the last word, and the words with no letter
 * before it. A shortened number or address would else lose what the masks know it by.
 */
function withoutCutEnd(text: string): string {
  const words = text.split(" ").slice(0, -1);
  const last = words.findLastIndex((word) => /\p{L}/u.test(word));
  return words.slice(0, last + 1).join(" ");
}

/** The copy of the pass 1 text that the date rules read. Never stored and never output. */
function dateTextOf({ text, flags }: SanitizedText): string {
  const noEmail = (flags.truncated ? withoutCutEnd(text) : text).replace(EMAIL, "[email]");
  const noPhone = noEmail.replace(DATE_RUN, (match: string, prefix: string, run: string, offset: number) => {
    if (digitCount(run) < PHONE_DIGITS_MIN || looseDigits(run) <= LOOSE_DIGITS_MAX) {
      return match;
    }
    const end = offset + match.length;
    return maskRun(prefix, run, MERIDIEM.test(noEmail.slice(end, end + MERIDIEM_CHARS)));
  });
  // The name masks run until nothing changes, as in the excerpt: one mask can uncover the
  // next one (TIP-225 red team RT-2).
  let result = noPhone;
  let before: string;
  do {
    before = result;
    result = maskUsers(before).replace(PROFILE_LINK, "[handle]").replace(AT_WORD, (word) => maskAtWord(word, []));
  } while (result !== before);
  return result;
}

/**
 * Cleans untrusted social text (ADR-003 §8, TIP-215). Pass 1 folds the text with NFKC, so
 * fullwidth and small forms become plain characters, and sanitizes it (at most {@link CLEAN_MAX}
 * characters) (M3-CEO-3 rule 1). Then e-mail addresses, phone numbers, Reddit user names and
 * @handles become placeholders, and the @handles go into `mentions`. Pass 2 sanitizes and masks
 * the result again, and only then cuts it to `limit` characters. A cleaned text does not change
 * when it is cleaned again. A cut can make an instruction ("you must" from "you mustard"), so the
 * cut text gets its own check.
 */
export function cleanSocialText(raw: string, limit: number = EXCERPT_MAX): CleanedText {
  return cleanPasses(raw, limit).cleaned;
}

/** {@link cleanSocialText}, and the result of pass 1, whose text no mask changed. */
function cleanPasses(raw: string, limit: number): { cleaned: CleanedText; unmasked: SanitizedText } {
  const first = foldAndClean(raw);
  const removed = new Set<RemovedKind>();
  const mentions: string[] = [];
  const second = cleanAndMask(maskAll(first.text, removed, mentions), CLEAN_MAX, removed, mentions);
  const final = cleanAndMask(second.text, limit, removed, mentions);
  const flags: SanitizeFlags = {
    ...first.flags,
    truncated: first.flags.truncated || second.flags.truncated || final.flags.truncated,
    // sanitizeText checks the text before its cut, so the cut text gets its own check.
    looks_like_instruction: first.flags.looks_like_instruction || looksLikeInstruction(final.text),
    empty_after_clean: final.flags.empty_after_clean,
  };
  const cleaned = {
    text: final.text,
    flags: textFlagsOf(flags),
    removed: REMOVED_KINDS.filter((kind) => removed.has(kind)),
    mentions: [...new Set(mentions)].slice(0, MENTIONS_MAX),
  };
  return { cleaned, unmasked: first };
}

/**
 * The text parts of a post, with its event dates: the TIP-307 date rules, anchored on the post
 * time of `anchor`. Text that looks like an instruction is withheld: no excerpt, no mentions, no
 * dates.
 */
export function textPartsOf(raw: string, anchor: DateAnchor): Pick<SocialPost, "excerpt" | "text_flags" | "removed" | "mentions" | "event_dates"> {
  const { cleaned, unmasked } = cleanPasses(raw, EXCERPT_MAX);
  const withheld = cleaned.flags.includes("INSTRUCTION_LIKE");
  return {
    excerpt: withheld ? "" : cleaned.text,
    text_flags: cleaned.flags,
    removed: cleaned.removed,
    mentions: withheld ? [] : cleaned.mentions,
    event_dates: withheld ? [] : extractDates(dateTextOf(unmasked), anchor).slice(0, EVENT_DATES_MAX),
  };
}

/** `value` when it is a string, else undefined. */
export function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** A numeric id as text: a string of 1 to 20 digits, or a safe integer of 0 or more. */
export function numericIdOf(value: unknown): string | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined;
  }
  return typeof value === "string" && NUMERIC_ID.test(value) ? value : undefined;
}

/**
 * The UTC post time of a provider value, or null. A number is Unix time in seconds, or in
 * milliseconds from {@link MILLISECONDS_FROM} (unverified unit). A string must be ISO 8601 with
 * a time zone. A time before 2010 is null.
 */
export function postedAtOf(value: unknown): string | null {
  let ms = Number.NaN;
  if (typeof value === "number") {
    ms = value >= MILLISECONDS_FROM ? value : value * 1_000;
  } else if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) {
    ms = Date.parse(value);
  }
  return Number.isFinite(ms) && ms >= POSTED_MIN_MS && ms <= 8.64e15 ? new Date(Math.floor(ms)).toISOString() : null;
}

/**
 * The path of a provider link on one of `hosts`, or undefined. The link must be an https `Url`
 * (ADR-002 §1): no user info, no white space, at most 2,048 characters. A path that starts with
 * "/" is read on `base`.
 */
function allowedPath(value: unknown, hosts: ReadonlySet<string>, base: string): string | undefined {
  const raw = stringOf(value);
  const absolute = raw?.startsWith("/") === true ? `${base}${raw}` : raw;
  const parsed = urlSchema.safeParse(absolute);
  if (!parsed.success) {
    return undefined;
  }
  const url = new URL(parsed.data);
  return hosts.has(url.host) ? url.pathname : undefined;
}

/** The Instagram shortcode in a provider post link on an Instagram host, or undefined. */
export function shortcodeOfLink(value: unknown): string | undefined {
  return allowedPath(value, INSTAGRAM_HOSTS, "https://www.instagram.com")?.match(INSTAGRAM_POST_PATH)?.[1];
}

/** The subreddit (lower case) and the post id of a provider permalink or link on a Reddit host. */
export function redditPathOf(value: unknown): { subreddit: string; id: string } | undefined {
  const match = allowedPath(value, REDDIT_HOSTS, "https://www.reddit.com")?.match(REDDIT_POST_PATH);
  return match ? { subreddit: String(match[1]).toLowerCase(), id: String(match[2]) } : undefined;
}

/** The rebuilt link of an Instagram post (ADR-003 §8 rule 5). */
export function instagramPostLink(shortcode: string): Url {
  return urlSchema.parse(`https://www.instagram.com/p/${shortcode}/`);
}

/** The rebuilt link of an Instagram location. */
export function instagramLocationLink(id: string): Url {
  return urlSchema.parse(`https://www.instagram.com/explore/locations/${id}/`);
}

/** The rebuilt link of a Reddit post, on the subreddit that the call searched. */
export function redditPostLink(subreddit: string, id: string): Url {
  return urlSchema.parse(`https://www.reddit.com/r/${subreddit}/comments/${id}/`);
}

/** Reads one raw row into a cleaned post, or undefined to drop it. */
export type PostReader = (raw: unknown) => SocialPost | undefined;

/**
 * Reads the rows of a validated envelope. It reads at most {@link SOCIAL_POSTS_MAX} posts. A row
 * that the reader drops, or whose post id came before, counts as skipped. `shape_unknown` is
 * true when rows came but none was kept, or when more than half of the kept posts have no time.
 */
export function pageOf(envelope: SocialEnvelope, read: PostReader): SocialPage {
  const rows = envelope.output.data ?? [];
  const posts: SocialPost[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const raw of rows) {
    if (posts.length === SOCIAL_POSTS_MAX) {
      break;
    }
    const post = read(raw);
    if (post === undefined || seen.has(post.post_id)) {
      skipped += 1;
      continue;
    }
    seen.add(post.post_id);
    posts.push(post);
  }
  const untimed = posts.filter((post) => post.posted_at === null).length;
  const shapeUnknown = rows.length > 0 && (posts.length === 0 || untimed * 2 > posts.length);
  return { found: envelope.output.found !== false && rows.length > 0, shape_unknown: shapeUnknown, posts, skipped };
}

/** One social call: the capability, its options, the region and the row reader. */
export interface SocialCall {
  readonly capability: SocialCapability;
  readonly options: Readonly<Record<string, unknown>>;
  readonly regionId: string;
  readonly read: PostReader;
}

/**
 * The shared flow of one social call (TIP-219). The flow checks the envelope (`SCHEMA_DRIFT` on
 * failure) and cleans every row before the cache write, so the cache never holds raw text or
 * an author field. `fetched_at` is the response time: the catalog states no provider time.
 */
export function socialFlow(call: SocialCall): FlowCall<SocialPage> {
  const request = { provider: ANYAPI_PROVIDER, capability: call.capability, options: call.options };
  const parse = (data: unknown, attempts: number): SocialPage => {
    const parsed = socialEnvelopeSchema.safeParse(data);
    if (!parsed.success) {
      throw schemaDrift(ANYAPI_SOURCE_ID, attempts > 0, attempts);
    }
    return pageOf(parsed.data, call.read);
  };
  return {
    source: ANYAPI_SOURCE_ID,
    backend: "firecrawl",
    ...request,
    regionId: call.regionId,
    kind: "firecrawl_social",
    charge: () => ({ backend: "firecrawl", credits: socialCredits(call.capability) }),
    schema: socialPageSchema,
    replay: (saved) => parse(readAlexandriaResponse(ANYAPI_SOURCE_ID, { ...saved, attempts: 0 }).data, 0),
    send: async (deps) => {
      const result = await callAlexandria(request, deps);
      return { value: parse(result.data, result.attempts), creditsUsed: result.creditsCost, attempts: result.attempts };
    },
    fetchedAt: (_data, arrived) => arrived.toISOString(),
  };
}

/** What a signal adds to a post: the platform, the topic and the seed of the call. */
export interface SignalFrame {
  readonly source: MentionSource;
  readonly topic: SocialTopic;
  readonly seed: SocialSeed;
}

/** The value of a negative cache entry: the call drifted from its schema. */
const driftSchema = z.strictObject({ drift: z.literal(true) });

/** The negative cache entry of a call (M3-CEO-3 rule 6). */
function driftSpec(call: SocialCall): CacheSpec {
  return {
    kind: "firecrawl_social_drift",
    backend: "firecrawl",
    provider: ANYAPI_PROVIDER,
    capability: call.capability,
    region_id: call.regionId,
    options: call.options,
  };
}

/** Runs the flow with the negative cache around it. Fixture mode and a null cache skip it. */
async function fetchPage(call: SocialCall, ctx: SourceContext, spend: ReturnType<typeof newSpend>) {
  const cache = isFixtureMode(ctx.env) ? null : ctx.cache;
  if (cache !== null && ctx.refresh !== true) {
    const negative = await cache.get(driftSpec(call), driftSchema, ctx.now());
    if (negative.hit) {
      throw new ClientError("SCHEMA_DRIFT", ANYAPI_SOURCE_ID, { sent: false });
    }
  }
  try {
    return await fetchFlow(socialFlow(call), ctx, spend);
  } catch (error) {
    if (cache !== null && error instanceof ClientError && error.code === "SCHEMA_DRIFT") {
      // A failed write is not an error: the cache is an optimisation (TIP-203 decision 11).
      await cache.set(driftSpec(call), { drift: true }, ctx.now().toISOString(), ctx.now());
    }
    throw error;
  }
}

/**
 * Runs one social call through the shared fetch flow and maps the posts to signals.
 *
 * @throws ClientError with a code from ADR-003 §6. The run budget (`ctx.run`) still shows what
 *   a failed paid call cost (M2-CEO-13).
 */
export async function runSocialCall(call: SocialCall, frame: SignalFrame, ctx: SourceContext): Promise<SocialResult> {
  const spend = newSpend();
  const fetched = await fetchPage(call, ctx, spend);
  const latest = ctx.now().getTime() + OBSERVED_FUTURE_MS;
  const signals = fetched.data.posts.map((post): SocialSignal => {
    const location = post.location;
    const postedAt = post.posted_at !== null && Date.parse(post.posted_at) <= latest ? post.posted_at : null;
    const signal: SocialSignal = {
      provider: ANYAPI_SOURCE_ID,
      source: frame.source,
      capability: call.capability,
      topic: frame.topic,
      seed: frame.seed,
      post_id: post.post_id,
      posted_at: postedAt,
      excerpt_untrusted: wrapUntrusted(post.excerpt, ANYAPI_SOURCE_ID),
      text_flags: post.text_flags,
      removed: post.removed,
      link: post.link,
      location:
        location === null
          ? null
          : { id: location.id, name_untrusted: location.name === null ? null : wrapUntrusted(location.name, ANYAPI_SOURCE_ID), link: location.link },
      mentions: post.mentions,
      // A post time that the signal drops is no anchor either.
      event_dates: postedAt === null ? [] : post.event_dates,
      fetched_at: fetched.fetchedAt,
    };
    PLAIN_TEXT.set(signal, { excerpt: post.excerpt, location_name: location?.name ?? null });
    return signal;
  });
  const warnings: SocialWarning[] = [];
  if (!fetched.data.found) {
    warnings.push("NO_RESULTS");
  }
  if (fetched.data.shape_unknown) {
    warnings.push("SHAPE_UNKNOWN");
  }
  return {
    signals,
    skipped: fetched.data.skipped,
    warnings,
    cost: { firecrawl_credits: spend.credits, serpapi_searches: 0 },
    cache_hit: fetched.cacheHit,
    fetched_at: fetched.fetchedAt,
    budget_warnings: [...fetched.warnings],
  };
}

/** Checks a query with `schema`. A failure is `INVALID_INPUT`, before any request. */
export function checkQuery<T>(schema: z.ZodType<T>, query: unknown): T {
  const parsed = schema.safeParse(query);
  if (!parsed.success) {
    throw invalidInput(ANYAPI_SOURCE_ID);
  }
  return parsed.data;
}

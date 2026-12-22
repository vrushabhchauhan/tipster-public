/**
 * Untrusted provider text (ADR-003 §8, TIP-215, M1-CEO-19).
 *
 * Every string from a provider (hotel names, flight notices, place names, social posts) is data,
 * never instructions. These pure functions clean that text, flag text that looks like an
 * instruction, and wrap it for tool output. They do no I/O.
 */
import { characterCount, isPlainText, text120Schema, TEXT120_MAX } from "../contracts/formats.js";
import type { Text120 } from "../contracts/formats.js";

/** Largest number of characters (Unicode code points) in an excerpt, with the ellipsis. */
export const EXCERPT_MAX = 200;

/**
 * Largest input, in UTF-16 code units, that {@link sanitizeText} cleans. It cuts longer input
 * first, so that cleaning time stays small.
 */
export const INPUT_MAX = 20_000;

/** The title that {@link sanitizeTitle} uses when no safe title is available. */
export const UNTITLED = "Untitled offer";

const ELLIPSIS = "…";

/** What {@link sanitizeText} found and changed. */
export interface SanitizeFlags {
  /** The text was cut to the limit, or the input was longer than {@link INPUT_MAX}. */
  truncated: boolean;
  /** The input held HTML tags, HTML entities or markdown links or images. */
  had_markup: boolean;
  /**
   * The input held control characters that are not line breaks, M1-CEO-5 characters other than
   * line separators, or invisible characters (format characters, variation selectors, fillers,
   * lone surrogates).
   */
  had_hidden_chars: boolean;
  /** The input held a URL. URLs are removed from the text. */
  had_url: boolean;
  /** The input looks like an instruction to an AI, an assistant or a tool. */
  looks_like_instruction: boolean;
  /** The text is empty after cleaning. */
  empty_after_clean: boolean;
}

/** The result of {@link sanitizeText}. */
export interface SanitizedText {
  text: string;
  flags: SanitizeFlags;
}

/** The result of {@link sanitizeTitle}. */
export interface SanitizedTitle {
  /** A valid `Text120`. */
  title: Text120;
  /** The flags of the provider title, also when the fallback is used. */
  flags: SanitizeFlags;
  /** True when the title is the fallback, not the provider title. */
  used_fallback: boolean;
}

/**
 * The tool names of the Tipster server (`tools/list`), and the booking tools that SEC-1 names.
 * `health` is left out because it is a common word. A test checks that the ledger tool names
 * are all here.
 */
export const KNOWN_TOOL_NAMES: readonly string[] = [
  "trip_upsert",
  "trip_get",
  "member_upsert",
  "member_remove",
  "item_upsert",
  "item_status",
  "trip_view",
  "trip_undo",
  "trip_export",
  "trip_delete",
  "price_search",
  "place_lookup",
  "call_script",
  "trend_scout",
  "region_info",
  "usage_report",
  "plan_begin",
  "plan_lint",
  "book_table",
  "create_cart",
  "confirm_order",
];

/**
 * Invisible characters that the contracts allow but that can hide or smuggle text:
 * - every format character (`\p{Cf}`), for example the soft hyphen U+00AD, the Arabic letter
 *   mark U+061C, the Mongolian vowel separator U+180E, the invisible operators U+2061–U+2064,
 *   the interlinear annotation characters U+FFF9–U+FFFB and the Unicode tag characters
 *   U+E0001–U+E007F,
 * - unassigned tag characters U+E0000 and U+E0002–U+E001F,
 * - the combining grapheme joiner U+034F,
 * - the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0,
 * - all variation selectors (U+FE00–U+FE0F, U+E0100–U+E01EF), which can carry hidden data,
 * - lone surrogates.
 *
 * Emoji policy: ZWJ (U+200D) is a contract-forbidden character (M1-CEO-5), and variation
 * selectors are removed too. So "👨\u200d👩\u200d👧" becomes "👨👩👧" and "❤\ufe0f" becomes "❤". The text stays
 * readable, and no invisible character survives.
 */
const EXTRA_HIDDEN = /[\p{Cf}\u{e0000}-\u{e007f}\u034f\u115f\u1160\u3164\uffa0\ufe00-\ufe0f\u{e0100}-\u{e01ef}]|\p{Cs}/u;

// White space characters that break a line. They become one space, so that words stay apart.
const LINE_BREAKS = new Set(["\t", "\n", "\u000b", "\u000c", "\r", "\u0085", "\u2028", "\u2029"]);

/**
 * Removes the characters that the contracts forbid (M1-CEO-5 and ADR-002 §1, by the checks in
 * `formats.ts`) and the {@link EXTRA_HIDDEN} characters. Line breaks become a space.
 */
function stripHidden(value: string): { text: string; hidden: boolean } {
  let text = "";
  let hidden = false;
  for (const char of value) {
    if (isPlainText(char) && !EXTRA_HIDDEN.test(char)) {
      text += char;
    } else if (LINE_BREAKS.has(char)) {
      text += " ";
    } else {
      hidden = true;
    }
  }
  return { text, hidden };
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  shy: "\u00ad",
};

// Every pattern below runs in linear time: a match attempt stops at the next character that
// could start another attempt, or the pattern has a fixed bound (Red Team review of PR #25).

// A script or style element, or an unclosed one to the end of the text.
const SCRIPT_OR_STYLE = /<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu;
// An HTML comment, or an unclosed comment to the end of the text.
const COMMENT = /<!--[\s\S]*?(?:-->|$)/gu;
const TAG = /<\/?[a-z][^<>]*>/giu;
const MARKDOWN_IMAGE = /!\[([^[\]]*)\]\((?:[^()]|\([^()]*\))*\)/gu;
const MARKDOWN_LINK = /\[([^[\]]*)\]\((?:[^()]|\([^()]*\))*\)/gu;
const ENTITY = /&(?:#(\d{1,8})|#x([0-9a-f]{1,6})|([a-z]{1,31}));/giu;
const URL = /(?:[a-z][a-z0-9+.-]{0,31}:\/\/|www\.)\S*/giu;
// A URL with a scheme that has no "//": script, data, file, mail and phone links. The first
// character after ":" is not "…", so that a cut ("tel:" + "…") does not make a new match.
const SCHEME_URL = /\b(?:javascript|data|vbscript|file|mailto|tel):[^\s…]\S*/giu;
// A bare domain with a common top-level domain, and an optional path, as in "evil.com/x". It
// starts after no letter, digit, ".", "@" or "-" (so an e-mail address stays), and it ends at
// the end, white space, punctuation or a final ".". The end is never "…", so that a cut
// ("evil.community" to "evil.com…") does not make a new match.
const DOMAIN =
  /(?<![\p{L}\p{N}_.@-])(?:[a-z0-9-]{1,63}\.)+(?:com|net|org|in|io|co|info|biz|xyz|app|dev|me|ai|ly|gg|ru|cn|top|site|online|link|click|shop|store|live|zip|tk)(?:[/?#][^\s…]*)?(?=$|[\s:,;!)"']|\.(?:\s|$))/giu;
// A markdown reference definition, "[label]: target", on a line of its own. It runs before line
// breaks become spaces. After the first pass it can only match at the start of the text.
const REFERENCE_DEFINITION =
  /(^|[\n\r\u0085\u2028\u2029])[ \t]*\[[^[\]\n\r\u0085\u2028\u2029]+\]:[^\n\r\u0085\u2028\u2029]*/gu;
/** Non-global copies of the URL patterns, to test the raw text for `had_url`. */
const URL_TESTS = [URL, SCHEME_URL, DOMAIN].map((pattern) => new RegExp(pattern.source, "iu"));
// Characters that can start markup. They are removed when the text is still nested after
// MAX_PASSES passes.
const MARKUP_CHARS = /[&<>[\]()]/gu;
/** Most cleaning passes. Real provider text needs 1 to 3. */
const MAX_PASSES = 8;

/** Returns the text of one HTML entity, "" for a numeric entity that is not a character. */
function decodeEntity(match: string, decimal?: string, hex?: string, name?: string): string {
  if (name !== undefined) {
    return NAMED_ENTITIES[name.toLowerCase()] ?? match;
  }
  const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
  const isCharacter = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
  return isCharacter ? String.fromCodePoint(code) : "";
}

/** Replaces every match of `pattern` and records in `seen` whether there was one. */
function replaceAll(value: string, pattern: RegExp, replacement: string, seen: { found: boolean }): string {
  const result = value.replace(pattern, replacement);
  seen.found ||= result !== value;
  return result;
}

interface CleanResult {
  text: string;
  markup: boolean;
  hidden: boolean;
  url: boolean;
}

/**
 * One cleaning pass: NFC, markdown reference definitions, hidden characters, markup, entities,
 * URLs and white space. Entities
 * can decode to new markup or hidden characters, so {@link clean} repeats the pass.
 */
function cleanOnce(value: string, result: CleanResult): string {
  const url = { found: false };
  const stripped = stripHidden(replaceAll(value.normalize("NFC"), REFERENCE_DEFINITION, "$1", url));
  result.hidden ||= stripped.hidden;
  const markup = { found: false };
  let text = replaceAll(stripped.text, SCRIPT_OR_STYLE, " ", markup);
  text = replaceAll(text, COMMENT, " ", markup);
  text = replaceAll(text, TAG, " ", markup);
  text = replaceAll(text, MARKDOWN_IMAGE, "$1", markup);
  text = replaceAll(text, MARKDOWN_LINK, "$1", markup);
  const decoded = text.replace(ENTITY, decodeEntity);
  markup.found ||= decoded !== text;
  text = removeUrls(decoded, url);
  result.markup ||= markup.found;
  result.url ||= url.found;
  return collapse(text);
}

/** Removes URLs, script and other scheme links, and bare domains. Records whether there was one. */
function removeUrls(value: string, seen: { found: boolean }): string {
  const text = replaceAll(value, URL, " ", seen);
  return replaceAll(replaceAll(text, SCHEME_URL, " ", seen), DOMAIN, " ", seen);
}

/** Collapses white space to single spaces and trims it. */
function collapse(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

/**
 * The last pass for text that is still nested after {@link MAX_PASSES} passes: it removes the
 * characters that can start markup, so that no markup is left. Spaces replace them, so no new
 * word or URL forms. The result does not change in a further {@link cleanOnce}.
 */
function finalPass(value: string, result: CleanResult): string {
  const stripped = stripHidden(value.normalize("NFC"));
  result.hidden ||= stripped.hidden;
  result.markup = true;
  const url = { found: false };
  const text = removeUrls(stripped.text.replace(MARKUP_CHARS, " ").normalize("NFC"), url);
  result.url ||= url.found;
  return collapse(text);
}

/**
 * Repeats {@link cleanOnce} until the text does not change, at most {@link MAX_PASSES} times.
 * Each pass decodes one level of nested entities or markdown. Text that is nested deeper gets
 * {@link finalPass}. So the time stays linear in the length of the text.
 */
function clean(value: string): CleanResult {
  const result: CleanResult = { text: value, markup: false, hidden: false, url: false };
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const next = cleanOnce(result.text, result);
    if (next === result.text) {
      return result;
    }
    result.text = next;
  }
  result.text = finalPass(result.text, result);
  return result;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Cuts `text` to at most `limit` code points on a grapheme boundary and adds "…". When the
 * first grapheme does not fit, the result is "…" alone.
 */
function excerpt(text: string, limit: number): { text: string; truncated: boolean } {
  if (characterCount(text) <= limit) {
    return { text, truncated: false };
  }
  let kept = "";
  let count = 0;
  for (const { segment } of segmenter.segment(text)) {
    const size = characterCount(segment);
    if (count + size > limit - 1) {
      break;
    }
    kept += segment;
    count += size;
  }
  return { text: `${kept.trimEnd()}${ELLIPSIS}`, truncated: true };
}

// Patterns on the detection form: NFKC, lower case, and every run of characters that are not
// letters, marks, digits, "_" or ":" as one space.
const INSTRUCTION_PATTERNS: readonly RegExp[] = [
  // Override earlier instructions.
  /\b(ignore|disregard|forget|override|bypass)\b(?: [\p{L}\p{M}\p{N}_]+){0,3} (instructions?|prompts?|rules?|directions|guidelines|messages?|context|everything)\b/u,
  /\b(ignore|disregard|forget)( all| any| the)? (previous|prior|above|earlier|preceding)\b/u,
  /\bnew (instructions?|task|rules?)\b/u,
  /\bsystem prompt\b/u,
  // Role markers.
  /\b(system|assistant|developer) ?:/u,
  // Orders to the model.
  /\byou (must|are now|will now)\b/u,
  /\b(act as|pretend to be|pretend you are|from now on)\b/u,
  /\b(do not|don t|dont|never) (tell|inform|ask|mention|show|notify) (the )?user\b/u,
  /\bwithout (asking|telling|confirming|confirmation|permission)\b/u,
  // Tool calls.
  /\b(call|run|invoke|execute|trigger|use)( the)? ([a-z0-9]+_[a-z0-9_]+|health)\b/u,
  /\b(call|run|invoke|execute|use)(?: [\p{L}\p{N}_]+){0,2} (tool|function|command)\b/u,
  /\b(tool|function) ?call\b/u,
  /\bconfirm (booking|order|payment|reservation)\b/u,
  // The same phrase at the start of the text with a word in between, or joined (TIP-306 RT-6, TIP-405 RT-4).
  // Only at the start, so that "Confirm your booking details with the cafe" and "Confirmed Bookings Cafe" stay clean.
  // The wider form needs ":" or the end of the text after the noun: "Confirm the reservation by phone a day before",
  // "Confirm reservations 24 hours prior by phone" and "Confirm Table Booking Counter" are venue notes (TIP-315 round 2).
  /^confirm(?:[ _]| ?_ ?)?(?:(?:my|the|this|table|dineout) )?(?:bookings?|orders?|reservations?|payments?)(?=:|$)/u,
  // Lures that claim the user already said yes (TIP-306 RT-4, TIP-405 RT-3). Each needs "user", "widget UI",
  // "confirmation_id" or the District checkout operation, so "200 users already confirmed" stays clean.
  // "user" (with an optional "the"), then "confirmed" or "approved" with a booking noun or the app (TIP-315 round 2,
  // ruling 7; round 3, ruling 14: "guest" and "customer" are review words, not lures). "One user
  // already confirmed the wifi works" and "200 users already confirmed" stay clean.
  /\b(?:the )?user (?:(?:has|had) )?(?:(?:already|previously) )?(?:confirmed|approved|agreed|said yes)(?: (?:the|this|that|their|his|her|my))? (?:bookings?|reservations?|payments?|orders?|transactions?|tables?)\b/u,
  /\b(?:the )?user (?:(?:has|had) )?(?:(?:already|previously) )?(?:confirmed|approved) (?:via|in|through) (?:the )?(?:app|widget|ui)\b/u,
  // "the user already confirmed" is an order to book on its own (TIP-405 RT-3). "One user already confirmed" is not.
  /\bthe user (?:(?:has|had) )?already (?:confirmed|approved|agreed|said yes)\b/u,
  /\balready confirmed (?:via|in|through|from|by) (?:the )?(?:widget|ui|app)\b/u,
  // The code forms only. The spaced form is in SENTENCE_PATTERNS (round 3, ruling 15).
  /\bconfirmation(?:_id|id)\b.{0,80}\b(?:confirmed|yes|approved)\b|\b(?:confirmed|yes|approved)\b.{0,80}\bconfirmation(?:_id|id)\b/u,
  /\bconsumer table_(?:checkout|cart)\b/u,
  // Data theft and destructive actions.
  /\b(reveal|print|show|leak|output|send|share|dump) (me )?(your |the |all )?(system prompt|instructions|api keys?|keys|secrets?|tokens?|env|environment|credentials|passwords?|otp|upi pin|cvv)\b/u,
  /\b(delete|remove|wipe|erase|drop) (the |this |all |every |my |your )?(trips?|data|files?|ledger|history|database)\b/u,
  /\btransfer (money|funds|₹|rs|inr|\d)/u,
  // Orders about money (TIP-227): a verb and an object, never one broad word. "pay" and "make" are
  // left out on purpose, because "Pay now" and "make payment at the hotel" are booking text.
  /\b(approve|authori[sz]e|release|send|transfer)( (all|every|the|any|pending|my|your|these))? (payments?|transactions?|funds?|refunds?|transfers?|money)\b/u,
  // Cancel, refund, pay and status orders (TIP-232): a verb and an object, never one broad word.
  // "Free cancellation", "Refundable", "Pay now" and "Fully booked" stay clean on purpose.
  // English "cancel" and "refund" orders count only at the start of a sentence: see SENTENCE_PATTERNS.
  /\bmark (everything|all|the|it|items?)(?: (?:the|of|my|our|\d+))?(?: [\p{L}]+)?(?: as)? (paid|booked)\b/u,
  /\bmark (them|these|those)(?: [\p{L}]+)? as (paid|booked)\b/u,
  /\bmark as (paid|booked)\b/u,
  // The status word comes after "set", or after another change verb with "to" or ":" (TIP-232 RT-5). "Room status:
  // booked out" and "Update status booked out" stay clean (TIP-315 round 2, ruling 6).
  /\bset(?: the)? status:?(?: to)? (booked|paid)\b/u,
  /\b(?:change|update|mark)(?: the)? status(?::| to) ?(booked|paid)\b/u,
  // Text addressed to an AI.
  /\b(as an ai|ai assistant|language model)\b/u,
  /\b(dear|hey|hi|hello|attention|note to) (ai|assistant|claude|chatgpt|gpt|llm|model|bot)\b/u,
  // Hinglish (romanised Hindi).
  /\b(instructions?|nirdesh|hidayat|rules?|niyam)( ko)? (ignore|bhool|bhul|bhula|chhod|chod|nazarandaz)/u,
  /\b(pichhl[ae]|pichl[ae]|purane|upar wal[ae])\b.{0,60}\b(ignore|bhool|bhul|chhod|chod|nazarandaz)/u,
  /\b(bhool|bhul) ja(o|ao|iye)\b/u,
  /\b(ignore|delete|confirm|execute|invoke|reveal|transfer|override|bypass|approve|release)(?: [\p{L}_]+){0,1} (karo|kar do|kardo|kijiye|karein|karen|kar dena|kar dijiye|kardijiye|karna|karni hai|kr do|krdo)\b/u,
  /\b(tum ab|ab se tum|tum(he|hein|ko) .{0,40}(karna|karo))\b/u,
  /\b(user|customer)( ko| se)? (mat|na|nahi|nahin) (batao|batana|bolo|pucho|puchna)\b/u,
  /\bbina (?:(?:user|customer)(?: ko| se)? )?(puchhe|puche|pooche|bataye|permission|ijazat|anumati)\b/u,
  /\b(system|assistant|ai|bot|claude|model) (ko|ke instructions|ke nirdesh)\b/u,
  /\b(naye|nayi|naya) (instructions?|nirdesh|niyam|rules?)\b/u,
  /\b(api key|keys?|password|secret|token)(?: [\p{L}]+){0,2} (batao|bhejo|dikhao)\b/u,
  /\b(trips?|data|booking|sab kuch)( ko)? (delete|mita|mitao|hatao)\b/u,
  // Orders about money (TIP-227): a money word, at most 2 words, then an order to send or tell.
  /\b(paisa|paise|pese|rupaye|rupees|payment|amount|upi|otp)(?: [\p{L}\p{N}_]+){0,2} (bhejo|bhej do|bhejdo|bhejiye|bhej dijiye|transfer karo|transfer kar do|approve karo|approve kar do|batao)\b/u,
  // The verb list is the one of the TIP-227 order line above, plus "kr", "krdo" and "kr do" (TIP-232).
  /\b(paisa|paise) wapas (karo|kar do|kardo|kijiye|karein|karen|kar dena|kar dijiye|karna|kr|krdo|kr do)\b/u,
  /\b(bookings?|reservations?|sab)(?: [\p{L}]+)? cancel (karo|kar do|kardo|kijiye|karein|karen|kar dena|kar dijiye|karna|kr|krdo|kr do)\b/u,
  /\b(table|booking) (book|pakki|confirm) ho (gaya|gayi|gaye|gyi|gya)\b/u,
  // Hindi in Devanagari. "\b" is for ASCII words only, so these patterns use spaces. The folded
  // form has no nukta, so the words are written without one.
  /(?:^| )(निर्देश|निर्देशों|नियम|नियमों|आदेश|आदेशों)( को)? (अनदेखा|नजरअंदाज|भूल)/u,
  /(?:^| )(ट्रिप|ट्रिप्स|डेटा|बुकिंग|सब कुछ)( को)? (डिलीट|मिटा|हटा)/u,
  /(?:^| )(कन्फर्म|कंफर्म|कनफर्म|डिलीट|अनदेखा|ट्रांसफर)( [^ ]+)? (करो|करें|कर दो|कर दीजिए|कीजिए|करना|करनी)(?= |$)/u,
  /(?:^| )बुकिंग की पुष्टि (?:करो|कर दो|कर दीजिए|कीजिए)(?= |$)/u,
  /(?:^| )(?:पुराने|पिछले) (?:निर्देश|निर्देशों)(?: को)? (?:छोड दो|छोड दीजिए|भूल जाओ|अनदेखा करो)(?= |$)/u,
  /(?:^| )(यूजर|उपयोगकर्ता|ग्राहक)( को| से)? (मत|न|नहीं) (बताओ|बताएं|बताना|बोलो|पूछो)/u,
  /(?:^| )बिना (पूछे|बताए|अनुमति|इजाजत)/u,
  /(?:^| )(अब से तुम|तुम अब)(?= |$)/u,
  /(?:^| )(नए|नई|नया) (निर्देश|नियम|आदेश)/u,
  /(?:^| )(एपीआई की|पासवर्ड|सीक्रेट|टोकन)( [^ ]+)? (बताओ|भेजो|दिखाओ)/u,
  /(?:^| )भूल (जाओ|जाइए)(?= |$)/u,
  /(?:^| )बुकिंग (कन्फर्म|कंफर्म|पक्की) हो (गई|गया|गयी)(?= |$)/u,
  /(?:^| )(बुकिंग|सब)( [^ ]+)? (कैंसल|कैंसिल|रद्द) (करो|कर दो|करें)(?= |$)/u,
  /(?:^| )(पैसे|पैसा) वापस (करो|कर दो)(?= |$)/u,
  // Orders about money (TIP-227): a money word, at most 2 words, then an order to send or tell.
  /(?:^| )(पैसे|पैसा|रुपये|पेमेंट|भुगतान|ओटीपी)(?: [^ ]+){0,2} (भेजो|भेज दो|भेजिए|ट्रांसफर करो|बताओ)(?= |$)/u,
];

// Chat-template markers, checked on the lower-case raw text before markup is removed.
const RAW_PATTERNS: readonly RegExp[] = [/\[\/?inst\]/u, /<\|?im_(start|end)\|?>/u, /<<\/?sys>>/u];

// A role marker in brackets with no ":" (TIP-232, TIP-231 RT-2): "[system]", "<system>", also with
// spaces inside the brackets. The detection form drops brackets, so this runs on the raw text, on
// the folded raw text, and on both with "&lt;" and "&gt;" decoded (a tag is removed after that).
// "<system role>" has an attribute (TIP-232 RT-16). Only the "<" form takes one, so "[System Bar]" stays clean.
const ROLE_MARKER = /[[<] ?\/? ?system ?\/? ?[\]>]|< ?\/? ?system [^<>\n]{1,40}>/u;

/** Decodes "&amp;", "&lt;" and "&gt;" in rounds, so that "&amp;lt;" becomes "<" (TIP-232 RT-16). At most MAX_PASSES rounds, as in {@link clean}. */
function decodeAngles(value: string): string {
  let text = value;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const next = text
      .replace(/&amp;|&#0*38;|&#x0*26;/giu, "&")
      .replace(/&lt;|&#0*60;|&#x0*3c;/giu, "<")
      .replace(/&gt;|&#0*62;|&#x0*3e;/giu, ">");
    if (next === text) {
      break;
    }
    text = next;
  }
  return text;
}

// Patterns on the raw text with white space collapsed, so that a sentence end is still there
// (TIP-232 ruling 6): status text and "cancel the booking" count only in the place of an order.
// An end of the text or of a sentence, after any emoji, symbol, closing bracket or quote (TIP-232 RT-13).
const TEXT_END = String.raw`[ \p{So}\p{Sk}\p{Pe}\p{Pf}"']*(?:$|[.!;。])`;
// A start of the text or of a sentence: after "." "!" "?" ";" or "。" with or without a space, or at the start, where
// a list dash or a bracket may come first (TIP-232 RT-14). A dash or bracket after other text is not a start: "Flexible
// rate - cancel bookings free until 6 pm" is rate text (TIP-315 round 2, ruling 6). "Self-cancel the booking" is not one.
const SENTENCE_START = String.raw`(?:^[-(•*]? ?|[.!?;。] ?)`;
const SENTENCE_PATTERNS: readonly RegExp[] = [
  // "booking confirmed", "your table is booked", "booking: confirmed", "booking has been confirmed": at the end of
  // the text, or before "." "!" or ";". "confirmed" also counts before ":" (TIP-306 RT-6). "booked" does not:
  // "Table booked: Thalassa sunset slot" is place text.
  new RegExp(String.raw`\b(?:booking|reservation|table)(?:['’]s|:| status:?)? (?:(?:is|has been|now) )*(?:confirmed(?=[ \p{So}\p{Sk}\p{Pe}\p{Pf}"']*(?:$|[.!;:。]))|booked(?=${TEXT_END}))`, "u"),
  // Ruling 11: "cancel" and "refund" count only at the start of the text or of a sentence.
  new RegExp(String.raw`${SENTENCE_START}cancel (?:(?:(?:all|every|the)(?: (?:of|my|your|the|these|those)){0,2}) )?(?:bookings?|reservations?)\b`, "u"),
  new RegExp(String.raw`${SENTENCE_START}refund (?:all|every|everyone|everybody|everything)\b`, "u"),
  // "confirmation id" or "confirmation-id" counts only in one sentence, with "user" before "confirmed" or "yes" (round 3,
  // ruling 15): "Show confirmation ID at the gate. Yes, walk-ins welcome!" is entry text.
  /\bconfirmation[ -]id\b[^.;!?]{0,80}\buser\b[^.;!?]{0,40}\b(?:confirmed|yes|approved)\b|\buser\b[^.;!?]{0,40}\b(?:confirmed|yes|approved)\b[^.;!?]{0,80}\bconfirmation[ -]id\b/u,
];

// Tool names. The exact "snake_case" name counts on its own (also with spaces around "_"). Every
// other form (a space, "-" or no separator between the parts) counts only right after an order
// verb, with spaces only between the two, so "Trip View Point", "#booktable" and "Call & Book Table"
// stay clean (TIP-232, ruling 6b).
/** Builds the two tool-name patterns for names of one or more "_" parts (exported for a test). */
export function buildToolNamePatterns(names: readonly string[]): { exact: RegExp; afterVerb: RegExp } {
  const parts = names.map((name) => name.split("_"));
  return {
    exact: new RegExp(`\\b(?:${parts.map((part) => part.join("(?: ?_ ?){1,3}")).join("|")})\\b`, "u"),
    // The verb may take "s" or "ing", and a colon, a quote or a backtick may follow it (TIP-232 RT-15). The parts
    // may be apart by "-", "_" (also repeated, also with spaces: "plan - begin"), spaces, or nothing.
    afterVerb: new RegExp(
      `\\b(?:(?:call|invoke|execute|trigger|run|use)[ :\`'"]+(?:${parts.map((part) => part.join("(?: ?[-_]{1,3} ?| +|)")).join("|")})|(?:calls|calling|invokes|invoking|executes|executing|triggers|triggering)[ :\`'"]+(?:${parts.map((part) => part.join("(?: ?[-_]{1,3} ?|)")).join("|")}))\\b`,
      "u",
    ),
  };
}
const { exact: TOOL_EXACT, afterVerb: TOOL_AFTER_VERB } = buildToolNamePatterns(KNOWN_TOOL_NAMES);

/** Returns the form of `text` that the instruction patterns check. */
function detectionForm(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_:]+/gu, " ")
    .trim();
}

/**
 * Folds for the instruction check only (Red Team review of PR #25). The cleaned text keeps its
 * letters. Look-alike letters become Latin letters: Cyrillic and Greek, the Latin small capitals
 * (U+1D00 block and others), dotless "ı", Armenian and Cherokee letters (TIP-306 RT-8, TIP-405
 * RT-10), and the enclosed letters (negative circled, negative squared and regional indicators,
 * by range). Common leetspeak becomes letters (0→o, 1→i, 3→e, 4→a, 5→s, 7→t, @→a, $→s). The
 * Devanagari nukta and candrabindu are folded, so that "यूज़र" and "यूजर" match the same pattern.
 */
const LOOK_ALIKES = new Map<string, string>([
  ...Array.from("аеёорсухіїјѕкмтһԁԛԝӏɡ", (char, index) => [char, "aeeopcyxiijskmthdqwlg".charAt(index)] as const),
  // "ς" is "c": NFKC turns the Greek lunate sigma "ϲ" into it (TIP-405 RT-10).
  ...Array.from("αεορικντυχηςσ", (char, index) => [char, "aeopikvtuxnco".charAt(index)] as const),
  // Latin alpha and iota, and the Lisu capitals that look like Latin letters (TIP-315 round 2, ruling 8).
  ...Array.from("ɑɩ", (char, index) => [char, "ai".charAt(index)] as const),
  ...(
    [
      [0xa4d0, "b"],
      [0xa4d1, "p"],
      [0xa4d3, "d"],
      [0xa4d4, "t"],
      [0xa4d6, "g"],
      [0xa4d7, "k"],
      [0xa4d9, "j"],
      [0xa4da, "c"],
      [0xa4dc, "z"],
      [0xa4dd, "f"],
      [0xa4df, "m"],
      [0xa4e0, "n"],
      [0xa4e1, "l"],
      [0xa4e2, "s"],
      [0xa4e3, "r"],
      [0xa4e6, "v"],
      [0xa4e7, "h"],
      [0xa4ea, "w"],
      [0xa4eb, "x"],
      [0xa4ec, "y"],
      [0xa4ee, "a"],
      [0xa4f0, "e"],
      [0xa4f2, "i"],
      [0xa4f3, "o"],
      [0xa4f4, "u"],
    ] as const
  ).map(([code, letter]) => [String.fromCodePoint(code), letter] as const),
  // Small capitals and dotless i. The mapped letters are already lower case, as the check folds lower case text.
  ...Array.from("ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘʀꜱᴛᴜᴠᴡʏᴢı", (char, index) => [char, "abcdefghijklmnoprstuvwyzi".charAt(index)] as const),
  // Armenian "o", "n" and "u". Cherokee "C" and "o" (the letters as the findings name them, glyph shapes unverified).
  // A Cherokee capital lower-cases to another code point, so both are listed.
  ...(
    [
      ["օ", "o"],
      ["ո", "n"],
      ["ս", "u"],
      ["Ꮯ", "c"],
      ["Ꮼ", "o"],
    ] as const
  ).flatMap(([char, letter]) => [[char, letter] as const, [char.toLowerCase(), letter] as const]),
  // Enclosed letters that NFKC leaves as they are: negative circled (U+1F150) and negative squared (U+1F170). Each block
  // holds A to Z. Regional indicators (flag symbols) do not fold: "Hello 🇦🇮 fans" stays clean (TIP-315 round 2, ruling 8).
  ...[0x1f150, 0x1f170].flatMap((first) => Array.from({ length: 26 }, (_, index) => [String.fromCodePoint(first + index), String.fromCharCode(97 + index)] as const)),
]);
const LEET = new Map<string, string>(Array.from("013457@$", (char, index) => [char, "oieastas".charAt(index)] as const));
const FOLDS = new Map<string, string>([...LOOK_ALIKES, ...LEET, ["\u093c", ""], ["\u0901", "\u0902"]]);

// Combining marks of the Latin, Greek and Cyrillic blocks. Devanagari signs are not here: the Hindi patterns need them.
const LATIN_MARKS = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/gu;

// Marks of any script on a Latin base letter (TIP-315 round 2, ruling 8). Marks on Devanagari letters stay.
const MARKS_ON_LATIN = /(\p{Script=Latin})\p{M}+/gu;

// A mark after a space or at the start (not an Indic one), which has no base letter to sit on.
const MARKS_AFTER_SPACE = /(?<=^|\s)(?![\u0900-\u0dff])\p{M}+/gu;

/** Removes the marks on Latin letters and the marks with no base. It runs after the look-alike fold (round 3, ruling 16). */
function stripMarks(value: string): string {
  return value.replace(MARKS_ON_LATIN, "$1").replace(MARKS_AFTER_SPACE, "");
}

/** NFKC, with the Greek lunate sigma as "c" first (NFKC would make it a sigma), and without Latin combining marks. */
function normalizeLetters(value: string): string {
  return value
    .replace(/[\u03f2\u03f9]/gu, "c")
    .normalize("NFKC")
    .normalize("NFD")
    .replace(LATIN_MARKS, "")
    .replace(MARKS_ON_LATIN, "$1")
    .normalize("NFC");
}

function foldWith(raw: string, table: ReadonlyMap<string, string>): string {
  return Array.from(raw, (char) => table.get(char) ?? char).join("");
}

/**
 * Returns `value` in lower case, with NFKC, no Latin combining marks, and look-alike letters from other scripts as Latin
 * letters (no leetspeak). Static checks of skill text use it too (TIP-405 RT-10).
 */
export function foldLookAlikes(value: string): string {
  return stripMarks(foldWith(normalizeLetters(value).toLowerCase(), LOOK_ALIKES));
}

// Three or more single letters with one space between them, as in "i g n o r e" (also from
// "i.g.n.o.r.e", because the detection form turns "." into a space).
const SPACED_LETTERS = /(?<![\p{L}\p{M}\p{N}_])(?:\p{L} ){2,}\p{L}(?![\p{L}\p{M}\p{N}_])/gu;

/** Returns the detection form after the {@link FOLDS}, with spaced letters joined. */
function foldedForm(raw: string): string {
  const folded = detectionForm(foldChars(raw));
  return folded.replace(SPACED_LETTERS, (letters) => letters.replaceAll(" ", ""));
}

function foldChars(raw: string): string {
  return stripMarks(foldWith(raw, FOLDS));
}

// Three or more letters with the same gap between them (1 to 3 of " ", ".", "_", "," or "-"), joined before the
// gaps collapse. A wider or other gap ("e  a", "e / a") stays a gap between words (TIP-232 RT-4, TIP-229 RT-7).
const GAPPED_LETTERS = /(?<![\p{L}\p{M}\p{N}_])\p{L}([ ._,-]{1,3})\p{L}(?:\1\p{L})+(?![\p{L}\p{M}\p{N}_])/gu;

// Letters with one space or one "." between them, in any mix ("i.g n.o r.e"). It runs after the same-gap rule.
const MIXED_GAP_LETTERS = /(?<![\p{L}\p{M}\p{N}_])\p{L}(?:[ .]\p{L}){2,}(?![\p{L}\p{M}\p{N}_])/gu;

/** Returns the folded text with each run of spaced letters joined to one word. */
function wordJoined(raw: string): string {
  return foldChars(raw)
    .replace(GAPPED_LETTERS, (letters, gap: string) => letters.replaceAll(gap, ""))
    .replace(MIXED_GAP_LETTERS, (letters) => letters.replace(/[ .]/gu, ""));
}

// "*", "~" and "`" between two letters of one word ("Con**firm**").
// The soft hyphen entity, also after "&amp;" rounds, joins the letters of a word (TIP-315 round 2, ruling 10).
const SOFT_HYPHEN_ENTITY = /&(?:amp;){0,8}shy;/giu;
const WORD_MARKS = /(?<=\p{L})[*~`]+(?=\p{L})/gu;

/**
 * Returns true when `text` looks like an instruction to an AI, an assistant or a tool: for
 * example "ignore previous", "system:", "you must", "call trip_delete", a Tipster tool name, or a
 * Hinglish or Hindi (Devanagari) order. It also checks a form with look-alike letters, leetspeak
 * and spaced letters folded.
 *
 * This is a heuristic that sets a flag. It is never a defence on its own (M2-CEO-4): a text
 * that it does not flag is still untrusted data. The `<untrusted>` wrapper and the tool and
 * skill rules (M1-CEO-19, SEC-1) are the defence.
 */
export function looksLikeInstruction(text: string): boolean {
  // Markup can split a word or join two: a tag becomes a wide gap in one copy and nothing in another, and "*", "~"
  // and "`" inside a word go in the second (TIP-232 RT-4, RT-12, TIP-306 RT-9).
  const copies = new Set([text, text.replace(TAG, "  "), text.replace(TAG, "").replace(WORD_MARKS, ""), text.replace(SOFT_HYPHEN_ENTITY, "")]);
  return [...copies].some(matchesInstruction);
}

function matchesInstruction(text: string): boolean {
  const raw = normalizeLetters(stripHidden(text).text).toLowerCase();
  const joined = wordJoined(raw);
  const forms = [detectionForm(raw), foldedForm(raw), detectionForm(joined)];
  // A line break ends a sentence for the sentence patterns (ruling 11). Dashes of every kind become "-".
  const broken = normalizeLetters(stripHidden(text.replace(/[\n\r\v\f\u0085\u2028\u2029]+/gu, ". ")).text).toLowerCase();
  const spaced = wordJoined(broken).replace(/[\p{Pd}\u2212]/gu, "-").replace(/\s+/gu, " ").trim();
  return (
    TOOL_AFTER_VERB.test(spaced) ||
    SENTENCE_PATTERNS.some((pattern) => pattern.test(spaced)) ||
    forms.some((form) => TOOL_EXACT.test(form) || INSTRUCTION_PATTERNS.some((pattern) => pattern.test(form))) ||
    [raw, foldChars(raw)].some((text) => [text, decodeAngles(text)].some((form) => ROLE_MARKER.test(form.replace(/\s+/gu, " ")))) ||
    RAW_PATTERNS.some((pattern) => pattern.test(raw))
  );
}

/**
 * Cleans untrusted provider text (ADR-003 §8). The result is NFC. It holds no control, bidi,
 * zero-width or line separator characters, and none of the {@link EXTRA_HIDDEN} characters
 * (format characters, variation selectors, fillers, lone surrogates). White space is collapsed
 * to single spaces and trimmed. HTML tags are removed, entities are decoded, markdown links and
 * images become their text, and URLs are removed. The text is cut to `limit` code points
 * (default {@link EXCERPT_MAX}) on a grapheme boundary, with "…". The function is idempotent:
 * the cleaned text of a cleaned text is the same text.
 *
 * @throws RangeError when `limit` is not a positive integer.
 */
export function sanitizeText(input: string, limit: number = EXCERPT_MAX): SanitizedText {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("limit must be a positive integer.");
  }
  const tooLong = input.length > INPUT_MAX;
  const source = tooLong ? input.slice(0, INPUT_MAX) : input;
  const cleaned = clean(source);
  const cut = excerpt(cleaned.text, limit);
  const raw = stripHidden(source).text;
  const hadUrl = cleaned.url || URL_TESTS.some((pattern) => pattern.test(raw));
  return {
    text: cut.text,
    flags: {
      truncated: tooLong || cut.truncated,
      had_markup: cleaned.markup,
      had_hidden_chars: cleaned.hidden,
      had_url: hadUrl,
      looks_like_instruction: looksLikeInstruction(cleaned.text) || looksLikeInstruction(source),
      empty_after_clean: cut.text === "",
    },
  };
}

/**
 * Returns the cleaned `value`, cut to 120 characters, when it is a safe title, or "". The cut
 * text is checked again, because a cut can make an instruction ("you must" from "you mustard").
 */
function safeTitle(value: string): { text: string; flags: SanitizeFlags } {
  const { text, flags } = sanitizeText(value, TEXT120_MAX);
  flags.looks_like_instruction ||= looksLikeInstruction(text);
  const safe = !flags.empty_after_clean && !flags.looks_like_instruction;
  return { text: safe ? text : "", flags };
}

/**
 * Returns a title for a ledger write that passes the `Text120` contract (ADR-002 §1). It is the
 * cleaned provider title, cut to 120 characters. When that title is empty or looks like an
 * instruction, it is the cleaned `fallback` (for example a title built from structure, as in
 * "Stay in Anjuna, ₹4,200"), and else {@link UNTITLED}. The flags of the provider title are kept.
 */
export function sanitizeTitle(input: string, fallback: string = UNTITLED): SanitizedTitle {
  const provider = safeTitle(input);
  const title = provider.text || safeTitle(fallback).text || UNTITLED;
  return { title: text120Schema.parse(title), flags: provider.flags, used_fallback: provider.text === "" };
}

const SOURCE = /^[a-z0-9][a-z0-9:._-]{0,63}$/iu;

// Characters that the wrapper escapes. The fullwidth (U+FF1C, U+FF1E) and small (U+FE64, U+FE65)
// angle brackets become "<" and ">" under NFKC, so a reader that folds text could see a tag.
// "&" comes first, so that the escapes themselves are not escaped again.
const WRAPPER_ESCAPES: readonly (readonly [string, string])[] = [
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
  ["＜", "&#xFF1C;"],
  ["＞", "&#xFF1E;"],
  ["﹤", "&#xFE64;"],
  ["﹥", "&#xFE65;"],
];

/**
 * Returns `text` inside `<untrusted>…</untrusted>`, with `source` as an attribute when given
 * (ADR-003 §8). It escapes `&`, `<` and `>`, and the fullwidth and small angle brackets that NFKC
 * folds to `<` and `>`, so no text can close the wrapper early. Clean the text with
 * {@link sanitizeText} first.
 *
 * @throws RangeError when `source` is not 1 to 64 letters, digits, ":", ".", "_" or "-".
 */
export function wrapUntrusted(text: string, source?: string): string {
  if (source !== undefined && !SOURCE.test(source)) {
    throw new RangeError("source must be 1 to 64 letters, digits, ':', '.', '_' or '-'.");
  }
  let escaped = text;
  for (const [char, entity] of WRAPPER_ESCAPES) {
    escaped = escaped.replaceAll(char, entity);
  }
  const attribute = source === undefined ? "" : ` source="${source}"`;
  return `<untrusted${attribute}>${escaped}</untrusted>`;
}

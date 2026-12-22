/**
 * Candidate extraction of entity resolution (TIP-307, plan §4.6 step 4). It reads the internal
 * plain text of each social signal ({@link socialTextOf}) and groups the names by their key
 * (item 8). The result does not depend on the order of the signals.
 *
 * Name sources, in priority order (item 6): (a) the Instagram location tag name, up to its first
 * comma, (b) capitalized names next to a place or event word in the same sentence. An @handle is
 * only a hint: it adds a signal to a candidate whose key it matches, and never forms a candidate
 * (item 3).
 */
import { socialTextOf, type SocialSignal, type SocialText } from "../providers/firecrawl/social.js";
import { looksLikeInstruction } from "../text/sanitize.js";
import { cleanName, EVENT_PHRASES, handleKeysOf, handleKey, hasPhrase, isStopName, normalizeKey, OPENING_WORDS, sentenceFacts, sentencesOf, textTokens } from "./names.js";

/** A placeholder of the TIP-303 masks. A location tag name that holds one is not a name (item 3). */
const PLACEHOLDER = /\[(?:handle|email|phone|user)\]/u;

/** One signal that names a candidate, and what the post says around the name. */
export interface Sighting {
  readonly signal: SocialSignal;
  readonly text: SocialText;
  /** True when the name came from the Instagram location tag of the post. */
  readonly tag: boolean;
  /** True when an event word stands in the same sentence as the name (item 10). */
  readonly eventWord: boolean;
  /** True when an opening phrase stands in the same sentence as the name (item 11). */
  readonly opening: boolean;
}

/** All signals that name one key. */
export interface CandidateGroup {
  /** The normalized key (item 8). */
  readonly key: string;
  /** The display name: the most frequent cleaned text, then the first in code-point order. */
  readonly name: string;
  /** One sighting per signal that names the key in its text or its location tag. */
  readonly sightings: readonly Sighting[];
  /** Signals that name the key only through an @handle (item 3). They add evidence only. */
  readonly hints: readonly SocialSignal[];
  /** True when a location tag names the key. */
  readonly tagged: boolean;
}

interface Draft {
  readonly names: Map<string, number>;
  readonly sightings: Map<SocialSignal, Sighting>;
}

/** One name of one post, before grouping. */
interface Naming {
  readonly raw: string;
  readonly tag: boolean;
  readonly eventWord: boolean;
  readonly opening: boolean;
}

/** The names of one post: its location tag name first, then the names of each sentence. */
function namingsOf(signal: SocialSignal, text: SocialText): Naming[] {
  const namings: Naming[] = [];
  // Item 40: the whole tag name passes the instruction check before the cut at its first comma.
  const tagName = text.location_name;
  if (signal.location !== null && tagName !== null && !PLACEHOLDER.test(tagName) && !looksLikeInstruction(tagName)) {
    // A location tag names the whole post, so any sentence counts for its event word and opening.
    const tokens = textTokens(text.excerpt);
    namings.push({
      raw: tagName.replace(/,.*$/su, ""),
      tag: true,
      eventWord: hasPhrase(tokens, EVENT_PHRASES),
      opening: hasPhrase(tokens, OPENING_WORDS),
    });
  }
  for (const sentence of sentencesOf(text.excerpt)) {
    const facts = sentenceFacts(sentence);
    for (const raw of facts.names) {
      namings.push({ raw, tag: false, eventWord: facts.eventWord, opening: facts.opening });
    }
  }
  return namings;
}

/** The most frequent name, then the first one in code-point order. */
function displayName(names: ReadonlyMap<string, number>): string {
  let best = "";
  let bestCount = 0;
  for (const [name, count] of names) {
    if (count > bestCount || (count === bestCount && name < best)) {
      best = name;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Groups the names of `signals` by key (items 1 to 8). A signal with no plain text is skipped.
 * A name that is empty after cleaning, too long, looks like an instruction, or is only generic
 * words (`cityWords` holds the words of the city names) is dropped.
 */
export function groupCandidates(signals: readonly SocialSignal[], cityWords: ReadonlySet<string>): CandidateGroup[] {
  const drafts = new Map<string, Draft>();
  for (const signal of signals) {
    const text = socialTextOf(signal);
    if (text === undefined) {
      continue;
    }
    for (const naming of namingsOf(signal, text)) {
      const name = cleanName(naming.raw);
      const key = name === null ? "" : normalizeKey(name);
      if (name === null || isStopName(key, cityWords)) {
        continue;
      }
      const draft = drafts.get(key) ?? { names: new Map<string, number>(), sightings: new Map<SocialSignal, Sighting>() };
      drafts.set(key, draft);
      draft.names.set(name, (draft.names.get(name) ?? 0) + 1);
      const known = draft.sightings.get(signal);
      draft.sightings.set(signal, {
        signal,
        text,
        tag: naming.tag || known?.tag === true,
        eventWord: naming.eventWord || known?.eventWord === true,
        opening: naming.opening || known?.opening === true,
      });
    }
  }
  // An index from handle form to signals keeps the hint step linear in the input (item 31).
  const byHandle = new Map<string, SocialSignal[]>();
  for (const signal of signals) {
    if (socialTextOf(signal) === undefined) {
      continue;
    }
    for (const handle of new Set(signal.mentions.map(handleKey))) {
      const list = byHandle.get(handle) ?? [];
      list.push(signal);
      byHandle.set(handle, list);
    }
  }
  const groups: CandidateGroup[] = [];
  for (const [key, draft] of drafts) {
    const sightings = [...draft.sightings.values()];
    const named = new Set(handleKeysOf(key).flatMap((form) => byHandle.get(form) ?? []));
    const hints = [...named].filter((signal) => !draft.sightings.has(signal));
    groups.push({ key, name: displayName(draft.names), sightings, hints, tagged: sightings.some((sighting) => sighting.tag) });
  }
  return groups.sort((a, b) => (a.key < b.key ? -1 : 1));
}

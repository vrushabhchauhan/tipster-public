// The reel transcript test of the trend recorder (TIP-229, plan decision T-1).
//
// After the trend runs, the recorder can ask AnyAPI `instagram/media-transcript` for the spoken
// transcript of at most 10 Instagram posts that the Bengaluru and Mumbai runs showed as evidence.
// TIP-313 compares the precision of the labelled places with and without the transcript text.
// Goa is the sealed hold-out and never adds a candidate.
//
// This file holds the parts with no side effect: which posts, how a transcript is read and kept.
// The calls, the budget and the files are in `scripts/record-trends.ts`. Nothing under
// `core/src/` uses the capability name (TIP-229 item 14).
//
// The response fields and the credit cost of the capability are (unverified) until TIP-311.
import { cleanSocialText, SOCIAL_LINK_HOSTS } from "../../src/providers/firecrawl/social.js";
import type { Exchange } from "../record-prices/capture.js";
import type { AlexandriaRequest } from "./fixtures.js";

/** The catalog capability of the reel transcript. It is called from `core/scripts/` only. */
export const TRANSCRIPT_CAPABILITY = "instagram/media-transcript";

/** Credits that the budget holds for one transcript call until a recording measures the cost (M2-CEO-2). */
export const TRANSCRIPT_CREDITS = 10;

/** The most transcript calls of one session. */
export const TRANSCRIPT_CALLS_MAX = 10;

/** The most transcript calls for one city. */
export const TRANSCRIPT_PER_CITY_MAX = 5;

/** The only cities that add candidates. Goa is the sealed hold-out (TIP-313, TIP-314). */
export const TRANSCRIPT_CITIES: readonly string[] = ["bengaluru", "mumbai"];

/** The longest transcript text that a fixture keeps (CEO ruling 3 of TIP-229). */
export const TRANSCRIPT_TEXT_MAX = 2_000;

/** The text flag that withholds a text. */
const INSTRUCTION_FLAG = "INSTRUCTION_LIKE";

/** The path of a post link: `/p/<shortcode>/` or `/reel/<shortcode>/`. The closing "/" is optional, as in the links of a trend run. */
const POST_PATH = /^\/(p|reel)\/([A-Za-z0-9_-]{5,40})\/?$/u;

/** The place of one trend run, as far as the transcript step reads it. */
export interface PlaceEvidence {
  readonly rank: number;
  readonly evidence: readonly { readonly source: string; readonly url: string }[];
}

/** The listed places of one city run. */
export interface CityPlaces {
  readonly city: string;
  readonly places: readonly PlaceEvidence[];
}

/** One post that the step asks a transcript for. */
export interface TranscriptCandidate {
  /** The post link, rebuilt from the shortcode. */
  readonly link: string;
  readonly shortcode: string;
  readonly city: string;
  /** The rank of the place that the post is evidence for. */
  readonly rank: number;
}

/** The most transcript calls that a session with these city ids can make. */
export function transcriptCallsMax(cityIds: readonly string[]): number {
  const eligible = new Set(cityIds.filter((id) => TRANSCRIPT_CITIES.includes(id)));
  return Math.min(TRANSCRIPT_CALLS_MAX, eligible.size * TRANSCRIPT_PER_CITY_MAX);
}

/** The lines of the dry run for the transcript step. */
export function transcriptPlanLines(cityIds: readonly string[], room: number = TRANSCRIPT_CALLS_MAX): string[] {
  const planned = transcriptCallsMax(cityIds);
  if (planned === 0) {
    return ["Transcript step (--transcripts): 0 calls planned, because this session has no Bengaluru or Mumbai run. Goa never adds a candidate."];
  }
  // `room` is the number of calls that fit under the session cap after the runs.
  const calls = Math.min(planned, room);
  if (calls === 0) {
    return ["Transcript step (--transcripts): 0 calls planned, because the session cap leaves no room after the runs."];
  }
  return [
    `Transcript step (--transcripts): up to ${String(calls)} transcript calls, chosen after the runs.`,
    `  firecrawl anyapi ${TRANSCRIPT_CAPABILITY}: at most ${String(calls)}, ${String(calls * TRANSCRIPT_CREDITS)} credits (${String(TRANSCRIPT_CREDITS)} credits per call until a recording measures the cost).`,
    `  Candidates: Instagram post links that listed places of the ${TRANSCRIPT_CITIES.join(" and ")} runs show as evidence, in rank order, at most ${String(TRANSCRIPT_PER_CITY_MAX)} per city.`,
  ];
}

/** The post of an evidence link, or undefined when it is not an Instagram post link. */
function postOf(url: string): { kind: string; shortcode: string } | undefined {
  if (!URL.canParse(url)) {
    return undefined;
  }
  const link = new URL(url);
  const match = link.protocol === "https:" && SOCIAL_LINK_HOSTS.has(link.hostname) && link.hostname.endsWith("instagram.com") ? POST_PATH.exec(link.pathname) : null;
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- both groups exist when the pattern matches
  return match === null ? undefined : { kind: match[1]!, shortcode: match[2]! };
}

/**
 * The posts to ask transcripts for, from the runs of this session. Only Bengaluru and Mumbai
 * count. A city gives the Instagram evidence links of its listed places in rank order, at most 5
 * for the city id and at most 10 in all, and each shortcode once.
 */
export function transcriptCandidates(runs: readonly CityPlaces[]): TranscriptCandidate[] {
  const found: TranscriptCandidate[] = [];
  const used = new Set<string>();
  const perCity = new Map<string, number>();
  for (const run of runs.filter((entry) => TRANSCRIPT_CITIES.includes(entry.city))) {
    for (const place of [...run.places].sort((a, b) => a.rank - b.rank)) {
      for (const evidence of place.evidence.filter((entry) => entry.source === "instagram")) {
        const post = postOf(evidence.url);
        if (post === undefined || used.has(post.shortcode) || (perCity.get(run.city) ?? 0) >= TRANSCRIPT_PER_CITY_MAX || found.length >= TRANSCRIPT_CALLS_MAX) {
          continue;
        }
        used.add(post.shortcode);
        perCity.set(run.city, (perCity.get(run.city) ?? 0) + 1);
        found.push({ link: `https://www.instagram.com/${post.kind}/${post.shortcode}/`, shortcode: post.shortcode, city: run.city, rank: place.rank });
      }
    }
  }
  return found;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/**
 * The transcript text of an answer: the first of `output.data.transcript`, `output.data.text` and
 * the joined `output.data.segments[].text` that is a string (unverified field names).
 */
export function transcriptTextOf(data: unknown): string | undefined {
  const fields = record(record(record(data).output).data);
  const segments = Array.isArray(fields.segments) ? fields.segments.map((segment) => record(segment).text).filter((text): text is string => typeof text === "string") : undefined;
  return [fields.transcript, fields.text, segments?.join(" ")].find((value): value is string => typeof value === "string");
}

/** What a fixture keeps of one answer. */
export interface TranscriptKept {
  /** The text after the social pipeline. Empty for a miss and for withheld text. */
  readonly text: string;
  /** The text flags that the cleaning raised. `INSTRUCTION_LIKE` means the text is withheld. */
  readonly flags: readonly string[];
  /** False for a photo post, a long video, a post that was not found and an empty transcript. */
  readonly found: boolean;
}

/**
 * The kept part of one answer. The text passes the same pipeline as social excerpts: NFKC fold and
 * sanitizer, then the masks for e-mail addresses, phone numbers, Reddit user names and @handles,
 * cut to {@link TRANSCRIPT_TEXT_MAX}. Text that looks like an instruction is withheld: empty text,
 * flag kept. Nothing else of the answer is kept: no author, handle, id, picture or media URL.
 */
export function keptTranscript(data: unknown): TranscriptKept {
  const raw = transcriptTextOf(data);
  if (raw === undefined || record(record(data).output).found === false) {
    return { text: "", flags: [], found: false };
  }
  const cleaned = cleanSocialText(raw, TRANSCRIPT_TEXT_MAX);
  const withheld = cleaned.flags.includes(INSTRUCTION_FLAG);
  const text = withheld ? "" : cleaned.text;
  return { text, flags: cleaned.flags, found: withheld || text !== "" };
}

/**
 * `exchange` as the transcript fixture keeps it: the request, and a body with the text length, the
 * flags, `found` and the credits that the response stated. The text is not committed (CEO ruling 2
 * of round 2): {@link transcriptLocalCopy} holds it for the git-ignored recordings folder.
 */
export function transcriptFixtureExchange(exchange: Exchange, call: AlexandriaRequest, kept: TranscriptKept, stated: number | null): Exchange {
  const body = {
    success: true,
    data: {
      alexandria: [
        {
          success: true,
          data: { output: { data: { text_length: kept.text.length, flags: kept.flags }, found: kept.found } },
          ...(stated === null ? {} : { creditsCost: stated }),
        },
      ],
    },
  };
  return { ...exchange, requestBody: JSON.stringify({ alexandria: { provider: call.provider, capability: call.capability, options: call.options } }), bodyText: JSON.stringify(body) };
}

/** The masked text of one answer, for the git-ignored recordings folder only. TIP-313 reads it locally. */
export function transcriptLocalCopy(candidate: TranscriptCandidate, kept: TranscriptKept): string {
  return `${JSON.stringify({ url: candidate.link, city: candidate.city, rank: candidate.rank, found: kept.found, flags: kept.flags, transcript: kept.text }, null, 2)}\n`;
}

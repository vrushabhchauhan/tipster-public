// Input and output schemas of the `usage_report` tool (TIP-504).
//
// The output holds only counts, error codes, warning codes, months, Google SKU names and the
// provider and capability names of known pairs (report.ts isKnownPair, spec item 11). Every
// other name folds into the unknown row, which has no name (SEC-2, RT-1). It never holds a
// path, a key, trip content or provider text.
import { z } from "zod";
import { ERROR_CODES, errorCodeSchema } from "../../contracts/errors.js";
import { GOOGLE_CLASSES, GOOGLE_DAY_ZONE } from "../../net/budget/google-day.js";
import { USAGE_CAPABILITY, USAGE_NAME } from "../../net/budget/usage-log.js";

/**
 * A month of the input and of the output: `YYYY-MM` with a year from 2000 to 9999. The tool
 * refuses a `month` and `months` pair that counts back before 2000-01 (spec item 13), so every
 * output month also passes this pattern.
 */
export const REPORT_MONTH = /^[2-9]\d{3}-(?:0[1-9]|1[0-2])$/;

/** The most months that one call reports. */
export const MAX_REPORT_MONTHS = 3;

/** The most rows per month. The rest are summed into one "other" row. */
export const MAX_REPORT_ROWS = 50;

/** The backends of the usage log. */
export const USAGE_BACKENDS = ["firecrawl", "serpapi", "google_places"] as const;

/** One backend of the usage log. */
export type UsageBackend = (typeof USAGE_BACKENDS)[number];

/** The input of `usage_report`. Both fields are optional. */
export const usageReportInputSchema = z.strictObject({
  month: z
    .string()
    .regex(REPORT_MONTH)
    .optional()
    .describe("The newest month to report, as YYYY-MM (UTC). Defaults to the current UTC month."),
  months: z
    .number()
    .int()
    .min(1)
    .max(MAX_REPORT_MONTHS)
    .optional()
    .describe("How many months to report, from 1 to 3, counting back from month. Defaults to 1."),
});

/** The checked input. */
export type UsageReportInput = z.infer<typeof usageReportInputSchema>;

const count = z.number().int().nonnegative();
const googleSku = z.string().regex(/^(?:text_search|place_details)_(?:essentials_ids|essentials|pro|enterprise|enterprise_atmosphere)$/);

/** The counts of a group of usage records. */
export const usageCountsSchema = z.strictObject({
  /** Records: every logged call, cache hit and refusal. */
  calls: count,
  /** Records with `sent: true`: the request may have left the process. */
  calls_sent: count,
  cache_hits: count,
  credits: count,
  serpapi_searches: count,
  /** Google Places calls per SKU. Only SKUs with at least one record are present. */
  google_calls: z.record(googleSku, count),
  /** Records per outcome code other than `OK`. Only codes with at least one record are present. */
  failures: z.partialRecord(z.enum(ERROR_CODES), count),
  /** The median `duration_ms` of the records with `sent: true`. Null when there is none. */
  median_duration_ms: count.nullable(),
});

/** The counts of a group of usage records. */
export type UsageCounts = z.infer<typeof usageCountsSchema>;

/** One row: the counts of one backend, provider and capability. */
export const usageRowSchema = usageCountsSchema.extend({
  backend: z.enum(USAGE_BACKENDS),
  provider: z.string().regex(USAGE_NAME),
  capability: z.string().regex(USAGE_CAPABILITY),
});

/** One row of a month. */
export type UsageRow = z.infer<typeof usageRowSchema>;

/**
 * Rows summed into one row with no name: the rows past {@link MAX_REPORT_ROWS} (`other`), or the
 * rows of unknown pairs (`unknown`). `rows` is how many rows it sums.
 */
export const usageOtherSchema = usageCountsSchema.extend({ rows: count });

/** The "other" or "unknown" row of a month. */
export type UsageOther = z.infer<typeof usageOtherSchema>;

/** The report of one month. */
export const usageMonthSchema = z.strictObject({
  month: z.string().regex(REPORT_MONTH),
  /**
   * Lines that are not blank and fail the usage schema, whose time is in another month, or with a
   * count above 1,000,000,000 (spec item 14).
   */
  unreadable: count,
  totals: usageCountsSchema,
  backends: z.strictObject({ firecrawl: usageCountsSchema, serpapi: usageCountsSchema, google_places: usageCountsSchema }),
  /** Rows of known pairs only, at most {@link MAX_REPORT_ROWS}. */
  rows: z.array(usageRowSchema).max(MAX_REPORT_ROWS),
  /** The known rows past {@link MAX_REPORT_ROWS}, summed. Null when there are none. */
  other: usageOtherSchema.nullable(),
  /** The rows of every pair that is not known, summed with no name (spec item 11). Null when there are none. */
  unknown: usageOtherSchema.nullable(),
});

/** The report of one month. */
export type UsageMonth = z.infer<typeof usageMonthSchema>;

/**
 * Where a figure stands against its cap. `warn`: it reached the warning level. `stop`: the budget
 * guard refuses the next call. For Firecrawl that is the next call of the smallest cost in the cost
 * table: the credits left are fewer than that cost (spec item 12).
 */
export const capStatusSchema = z.enum(["ok", "warn", "stop"]);

/** Where a figure stands against its cap. */
export type CapStatus = z.infer<typeof capStatusSchema>;

/** The caps of the current UTC month. */
export const usageCapsSchema = z.strictObject({
  month: z.string().regex(REPORT_MONTH),
  firecrawl: z.strictObject({ credits: count, warn_at: count, stop_at: count, cap: count, status: capStatusSchema }),
  serpapi: z.strictObject({ searches: count, warn_at: count, cap: count, status: capStatusSchema }),
  google_places: z.array(z.strictObject({ sku: googleSku, calls: count, warn_at: count, stop_at: count, cap: count, status: capStatusSchema })),
});

/** The caps of the current UTC month. */
export type UsageCaps = z.infer<typeof usageCapsSchema>;

/** A warning code of the report. */
export const usageWarningCodeSchema = z.enum([
  "FIRECRAWL_MONTHLY_WARN",
  "FIRECRAWL_MONTHLY_STOP",
  "SERPAPI_MONTHLY_WARN",
  "SERPAPI_MONTHLY_STOP",
  "GOOGLE_MONTHLY_WARN",
  "GOOGLE_MONTHLY_STOP",
  "GOOGLE_DAILY_WARN",
  "GOOGLE_DAILY_STOP",
]);

/** One warning: the figure, the level that it reached, and the cap. A Google daily warning names its quota class and has no SKU. */
export const usageWarningSchema = z.strictObject({
  code: usageWarningCodeSchema,
  backend: z.enum(USAGE_BACKENDS),
  sku: googleSku.nullable(),
  quota_class: z.enum(GOOGLE_CLASSES).optional(),
  figure: count,
  level: count,
  cap: count,
});

/** One warning of the report. */
export type UsageWarning = z.infer<typeof usageWarningSchema>;

/** Where one Google quota class stands in the current Google day. `stop_at` is the daily cap: the guard refuses the next request. */
export const usageGoogleClassSchema = z.strictObject({ calls: count, warn_at: count, stop_at: count, status: capStatusSchema });

/**
 * The Google Places requests of the current Google day (TIP-319): per quota class against the daily
 * cap, the Pacific day, and when it resets (UTC and the time of the region).
 */
export const usageGoogleDailySchema = z.strictObject({
  /** The Google day, `YYYY-MM-DD` in America/Los_Angeles. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  time_zone: z.literal(GOOGLE_DAY_ZONE),
  /** The first instant of the next Google day, as a UTC time. */
  resets_at: z.iso.datetime(),
  /** The same instant in the time zone of the region, for example `2026-12-18 13:30` and the short zone name of the region. */
  resets_at_local: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+$/),
  cap: count,
  search: usageGoogleClassSchema,
  details: usageGoogleClassSchema,
  /** Fixed text: the report counts only the requests that Tipster sent. */
  note: z.string(),
});

/** The Google requests of the current Google day. */
export type UsageGoogleDaily = z.infer<typeof usageGoogleDailySchema>;

/** The `data` of a `usage_report` success. */
export const usageReportDataSchema = z.strictObject({
  current_month: z.string().regex(REPORT_MONTH),
  /** The asked months, newest first. */
  months: z.array(usageMonthSchema).min(1).max(MAX_REPORT_MONTHS),
  caps: usageCapsSchema,
  google_daily: usageGoogleDailySchema,
  warnings: z.array(usageWarningSchema),
});

/** The `data` of a `usage_report` success. */
export type UsageReportData = z.infer<typeof usageReportDataSchema>;

/** The error codes that `usage_report` can return. */
export const USAGE_REPORT_ERROR_CODES = ["INVALID_INPUT", "STORAGE_ERROR"] as const satisfies readonly z.infer<typeof errorCodeSchema>[];

import { z } from "zod";

/**
 * Agent providers (TIP-401, plan §4.5): the MCP servers that skills may call in a region. This is
 * config only. It holds no region value. Each region keeps its list in `core/src/regions/<id>/`.
 * Tool names are short names without the `mcp__<server>__` prefix. A hook or a skill builds the
 * full name from `server` and the tool name.
 */

/** What a provider is used for. */
export const AGENT_PURPOSES = ["events", "tables"] as const;
export type AgentPurpose = (typeof AGENT_PURPOSES)[number];

/**
 * The app that a hand-off sends the user to. The name is fixed per provider id (TIP-405): it is
 * never free text, so provider text or a typo cannot change what Tipster tells the user to open.
 */
export const HANDOFF_APPS: Readonly<Record<string, string>> = Object.freeze({ district: "District", swiggy: "Swiggy" });
/** The one source of the app names: the values of {@link HANDOFF_APPS}. */
const appSchema = z.enum(Object.values(HANDOFF_APPS) as [string, ...string[]]);

/**
 * Operations that change state (TIP-401 RT-7). They are never read operations, so no config may
 * list them in `execute_read_operations`. `consumer.table_checkout` runs through `act`;
 * `consumer.table_cart` runs through `execute` but is a booking step (ADR-004 rule 3).
 */
const STATE_CHANGING_OPERATIONS: readonly string[] = ["consumer.table_cart", "consumer.table_checkout"];
/** The one operation that `act` may run for Tipster (ADR-004 rule 1). */
const ACT_OPERATION = "consumer.table_checkout";

/** A list with no repeated entry. */
function unique<T extends z.ZodType<string>>(item: T) {
  return z.array(item).min(1).refine((list) => new Set(list).size === list.length, { message: "A list must not repeat a name." });
}

/**
 * A tool name: ASCII lower case, digits and "_". No capital, space or look-alike letter, so an
 * exact compare is enough. The `mcp__<server>__` prefix is never part of a name.
 */
const toolNameSchema = z
  .string()
  .max(80)
  .regex(/^[a-z][a-z0-9_]*$/)
  .refine((name) => !name.startsWith("mcp__"), { message: "A tool name has no mcp__ prefix." });
/** An operation name: dot-separated parts, each in the format of a tool name, at least two parts. */
const operationNameSchema = z
  .string()
  .max(80)
  .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
const toolsSchema = unique(toolNameSchema);
const operationsSchema = unique(operationNameSchema);

/** The tool that runs read operations, and the tool that runs state-changing operations. */
const EXECUTE_TOOL = "execute";
const ACT_TOOL = "act";

/**
 * How Tipster may use a provider for one purpose. `read_only`: reads only. `book_after_two_yeses`:
 * a booking is allowed only after the user's yes and the provider's own confirmation (ADR-004).
 * `handoff`: Tipster shows the result and the user finishes in the named app.
 */
const modeSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("read_only") }),
  z.strictObject({ mode: z.literal("book_after_two_yeses") }),
  z.strictObject({ mode: z.literal("handoff"), app: appSchema }),
]);

const providerSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-z0-9_]{1,30}$/),
    /** The MCP server name that the docs tell the user to add. */
    server: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/),
    purposes: z.array(z.enum(AGENT_PURPOSES)).min(1),
    modes: z.strictObject({ events: modeSchema.optional(), tables: modeSchema.optional() }),
    /**
     * Tools that a skill may call freely. They only read. `execute` is here too, but it reads
     * only with an operation of `execute_read_operations`. Any other operation is a booking step.
     */
    read_tools: toolsSchema,
    /** Operations that the `execute` tool may run. They only read. Needed when `execute` is a read tool. */
    execute_read_operations: operationsSchema.optional(),
    /** Tools that change state. A hook asks before each call. */
    booking_tools: toolsSchema,
    /**
     * Tools that no Tipster skill ever calls (ADR-004 rule 1): payment, cancel, login and the Swiggy
     * booking tools. A tool may be in this list and in `booking_tools`: the hook asks for it too.
     */
    never_tools: toolsSchema,
    /** Operations that the `act` tool may run for Tipster. Needed when `act` is a booking tool. */
    act_operations: unique(z.literal(ACT_OPERATION)).optional(),
  })
  .superRefine((provider, ctx) => {
    const issue = (message: string): void => {
      ctx.addIssue({ code: "custom", message });
    };
    const overlap = (left: readonly string[] | undefined, right: readonly string[] | undefined): string[] =>
      (left ?? []).filter((name) => (right ?? []).includes(name));
    // Tool names and operation names differ in format, so each pair is compared with its own kind.
    for (const name of overlap(provider.read_tools, provider.booking_tools)) {
      issue(`"${name}" is both a read tool and a booking tool.`);
    }
    for (const name of overlap(provider.execute_read_operations, provider.act_operations)) {
      issue(`"${name}" is both a read operation and an act operation.`);
    }
    // A tool that Tipster never calls is not a read tool (TIP-405).
    for (const name of overlap(provider.read_tools, provider.never_tools)) {
      issue(`"${name}" is both a read tool and a never tool.`);
    }
    // Which names change state (TIP-401 RT-7): `act` only books, `execute` only reads.
    if (provider.read_tools.includes(ACT_TOOL) || provider.never_tools.includes(ACT_TOOL)) {
      issue(`"${ACT_TOOL}" may appear only in "booking_tools".`);
    }
    if (provider.booking_tools.includes(EXECUTE_TOOL) || provider.never_tools.includes(EXECUTE_TOOL)) {
      issue(`"${EXECUTE_TOOL}" is a read tool and may not be a booking or never tool.`);
    }
    // A prefix is refused too, so "consumer.table_cart2" or "consumer.table_cart.v2" cannot pass as a read.
    for (const name of provider.execute_read_operations ?? []) {
      if (STATE_CHANGING_OPERATIONS.some((operation) => name.startsWith(operation))) {
        issue(`"${name}" changes state and may not be a read operation.`);
      }
    }
    // `execute` and `act` are tied to their operation lists.
    if (provider.read_tools.includes(EXECUTE_TOOL) !== (provider.execute_read_operations !== undefined)) {
      issue(`"${EXECUTE_TOOL}" and "execute_read_operations" must come together.`);
    }
    if (provider.booking_tools.includes(ACT_TOOL) !== (provider.act_operations !== undefined)) {
      issue(`"${ACT_TOOL}" and "act_operations" must come together.`);
    }
    for (const purpose of AGENT_PURPOSES) {
      if (provider.purposes.includes(purpose) !== (provider.modes[purpose] !== undefined)) {
        issue(`"purposes" and "modes" must name the same purposes (${purpose}).`);
      }
      const mode = provider.modes[purpose];
      if (mode?.mode === "handoff") {
        const app = Object.hasOwn(HANDOFF_APPS, provider.id) ? HANDOFF_APPS[provider.id] : undefined;
        if (mode.app !== app) issue(`The hand-off app of "${provider.id}" must be "${app ?? "(none)"}".`);
        // Tipster never books at a hand-off provider, so every booking tool of it is a never tool.
        for (const name of provider.booking_tools) {
          if (!provider.never_tools.includes(name)) issue(`"${name}" is a booking tool of a hand-off provider and must be a never tool.`);
        }
      }
    }
  });

export type AgentProvider = z.infer<typeof providerSchema>;

/** Checks the provider list. Throws on any rule break, so a bad config fails the module load. */
export function parseAgentProviders(raw: unknown): readonly AgentProvider[] {
  const list = z.array(providerSchema).parse(raw);
  const ids = new Set(list.map((provider) => provider.id));
  const servers = new Set(list.map((provider) => provider.server));
  if (ids.size !== list.length || servers.size !== list.length) {
    throw new Error("Agent provider ids and servers must be unique.");
  }
  // A read name of one provider must not be a booking name of another (short names can collide).
  const changing = new Set(list.flatMap((provider) => [...provider.booking_tools, ...provider.never_tools, ...(provider.act_operations ?? [])]));
  for (const provider of list) {
    for (const name of [...provider.read_tools, ...(provider.execute_read_operations ?? [])]) {
      if (changing.has(name)) throw new Error(`"${name}" is a read name of "${provider.id}" and a booking name of a provider.`);
    }
  }
  return deepFreeze(list);
}

/** Freezes a value and everything inside it, so no later code can change the config. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

/** A priority step that names a provider. */
const providerStepSchema = z.strictObject({ provider: z.string() });
/** The call-to-book fallback. It is not a provider: it uses these two core tools and no others. */
const fallbackStepSchema = z.strictObject({ fallback: z.literal("call_to_book"), tools: z.tuple([z.literal("place_lookup"), z.literal("call_script")]) });

const prioritySchema = z.strictObject({
  // The fallback is allowed only for tables, once.
  tables: z.array(z.union([providerStepSchema, fallbackStepSchema])).min(1),
  events: z.array(providerStepSchema).min(1),
});

export type AgentPriority = z.infer<typeof prioritySchema>;

/** Checks the priority lists against the providers: each named provider serves that purpose and appears once. */
export function parseAgentPriority(raw: unknown, providers: readonly AgentProvider[]): AgentPriority {
  const priority = prioritySchema.parse(raw);
  for (const purpose of AGENT_PURPOSES) {
    const seen = new Set<string>();
    for (const step of priority[purpose]) {
      const key = "provider" in step ? step.provider : step.fallback;
      if (seen.has(key)) {
        throw new Error(`Priority for ${purpose} names "${key}" twice.`);
      }
      seen.add(key);
      if ("provider" in step && !providers.some((provider) => provider.id === step.provider && provider.purposes.includes(purpose))) {
        throw new Error(`Priority for ${purpose} names "${step.provider}", which does not serve it.`);
      }
    }
  }
  return deepFreeze(priority);
}

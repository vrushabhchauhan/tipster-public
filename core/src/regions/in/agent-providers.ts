/**
 * The agent providers of region `in` (TIP-401). Source of every name: ADR-004. This is config
 * only. It makes no call. The server names are the ones that docs/reservations.md tells the user
 * to add. That users keep these names is (unverified) until TIP-404.
 */
import { parseAgentPriority, parseAgentProviders, type AgentPriority, type AgentProvider } from "../agent-providers.js";

/**
 * District first, then Swiggy Dineout. `execute_read_operations` is the fixed list of ADR-004
 * rule 3. `consumer.table_cart` is not in it: it is a booking step. `booking_tools` is the list
 * that the booking-safety hook covers (ADR-004, TIP-405 follow-up). ADR-004 does not classify the other tools (login, payment status, display), so the config
 * lists them in neither list. Which of them a skill may call is open (TIP-404, TIP-405).
 */
export const IN_AGENT_PROVIDERS: readonly AgentProvider[] = parseAgentProviders([
  {
    id: "district",
    server: "district",
    purposes: ["events", "tables"],
    modes: { events: { mode: "read_only" }, tables: { mode: "book_after_two_yeses" } },
    read_tools: ["search", "execute"],
    execute_read_operations: [
      "consumer.discovery",
      "consumer.search",
      "consumer.dining_listing",
      "consumer.restaurant_details",
      "consumer.table_slots",
      "consumer.table_slot_availability",
    ],
    booking_tools: ["act", "pay", "cancel_payment"],
    // Payment, cancel and login tools: no skill calls them (ADR-004 rules 1 and 2).
    never_tools: ["pay", "cancel_payment", "generate_otp", "validate_otp", "resend_otp", "payment_options", "payment_status"],
    act_operations: ["consumer.table_checkout"],
  },
  {
    id: "swiggy",
    server: "swiggy-dineout",
    purposes: ["tables"],
    modes: { tables: { mode: "handoff", app: "Swiggy" } },
    // No slot tool: the model gets no slot data from Swiggy (ADR-004 section 3).
    read_tools: ["search_restaurants_dineout", "get_restaurant_details"],
    booking_tools: ["book_table", "create_cart", "confirm_order", "check_payment_status"],
    never_tools: ["book_table", "create_cart", "confirm_order", "check_payment_status"],
  },
]);

/** The order of use per purpose (ADR-004 section 5). Call to book uses core tools, not a provider. */
export const IN_AGENT_PRIORITY: AgentPriority = parseAgentPriority(
  {
    tables: [{ provider: "district" }, { provider: "swiggy" }, { fallback: "call_to_book", tools: ["place_lookup", "call_script"] }],
    events: [{ provider: "district" }],
  },
  IN_AGENT_PROVIDERS,
);

/**
 * Splits and balances (TIP-105, ADR-002 §2 and §4). Pure functions with no I/O. All amounts are
 * integers in minor units of the trip currency.
 *
 * - {@link isCounted} and {@link countedAmount}: the one counted rule (M1-CEO-11).
 * - {@link splitAmount} and {@link shares}: the largest-remainder split.
 * - {@link balances}: paid, owed and balance per member. The balances sum to exactly 0.
 * - {@link settleUp}: the fewest payments that settle the balances (TIP-106, ADR-002 §5).
 */
export { countedAmount, isCounted, isOtherCurrency } from "./counted.js";
export { shares, splitAmount, type Share } from "./split.js";
export {
  balances,
  type BalanceInput,
  type Balances,
  type CountedItem,
  type ExcludedItem,
  type MemberBalance,
} from "./balances.js";
export { EXACT_LIMIT, settleUp, type Payment, type SettleInput, type SettleUp } from "./settle.js";

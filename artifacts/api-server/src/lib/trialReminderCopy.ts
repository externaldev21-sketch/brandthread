import { resolveUserTimezone } from "./userTimezone";

export const TRIAL_REMINDER_FALLBACK_TIMEZONE = "America/Los_Angeles";

export function resolveTrialReminderTimezone(input: Parameters<typeof resolveUserTimezone>[0] = {}): string {
  return resolveUserTimezone({ ...input, fallbackTimezone: TRIAL_REMINDER_FALLBACK_TIMEZONE });
}

export type TrialReminderBilling = {
  source: "stripe" | "app_store" | "play_store" | "store";
  /** Verified renewal amount, never a trial's zero price or an indicative price. */
  amount: string | null;
  period: string | null;
};

export function formatTrialEnd(date: Date, timezone?: string | null, month: "short" | "long" = "short"): string {
  return date.toLocaleDateString("en-US", {
    month, day: "numeric", timeZone: resolveTrialReminderTimezone({ userTimezone: timezone }),
  });
}

export function trialChargeCopy(billing?: TrialReminderBilling): string {
  if (!billing) return "See your subscription settings for your renewal price and billing period.";
  const payer = {
    stripe: "Your card", app_store: "Your Apple ID",
    play_store: "Your Google account", store: "Your app-store account",
  }[billing.source];
  if (billing.amount && billing.period) {
    return `${payer} will be charged ${billing.amount}/${billing.period}.`;
  }
  const location = {
    stripe: "subscription settings", app_store: "App Store subscriptions",
    play_store: "Google Play subscriptions", store: "store subscriptions",
  }[billing.source];
  if (billing.source === "stripe") {
    return `See your ${location} for your renewal price and billing period.`;
  }
  return `${payer} will be charged the renewal price shown in your ${location}${billing.period ? ` (billed every ${billing.period})` : ""}.`;
}

/** Stripe's recurring Price is the source of truth, not the web plan catalogue. */
export function stripeTrialBilling(subscription: {
  items: { data: Array<{
    quantity?: number | null;
    price: { unit_amount: number | null; currency: string; recurring: { interval: string; interval_count: number } | null };
  }> };
}): TrialReminderBilling {
  const unknown: TrialReminderBilling = { source: "stripe", amount: null, period: null };
  if (subscription.items?.data?.length !== 1) return unknown;
  const { price, quantity } = subscription.items.data[0];
  const recurring = price.recurring;
  const count = recurring?.interval_count;
  if (!recurring || !count || !Number.isInteger(count) || count < 1
    || !["day", "week", "month", "year"].includes(recurring.interval)) return unknown;
  const period = count === 1 ? recurring.interval : `${count} ${recurring.interval}s`;
  if (price.unit_amount === null || !Number.isFinite(price.unit_amount) || price.unit_amount < 0) return { ...unknown, period };
  const currency = price.currency.toUpperCase();
  const digits = new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  const amount = new Intl.NumberFormat("en-US", {
    style: "currency", currency, minimumFractionDigits: 0, maximumFractionDigits: digits,
  }).format(price.unit_amount * (quantity ?? 1) / 10 ** digits);
  return { source: "stripe", amount, period };
}

/**
 * RevenueCat v2 subscriptions expose revenue-to-date, not the next renewal
 * price. Product indicative_price is NOT a customer-specific renewal quote.
 * Keep the reminder truthful and link to the store rather than invent an amount.
 */
export function nativeTrialBilling(native: { productIdentifier?: string | null; providerData?: unknown }): TrialReminderBilling {
  const items = (native.providerData as { items?: Array<Record<string, unknown>> } | null)?.items;
  const trials = Array.isArray(items) ? items.filter((item) => item && ["trial", "trialing"].includes(String(item.status))) : [];
  const item = trials.find((candidate) =>
    [candidate.product_identifier, candidate.store_product_identifier, candidate.product_id]
      .some((id) => typeof id === "string" && id === native.productIdentifier))
    ?? (trials.length === 1 ? trials[0] : undefined);
  const store = item?.store;
  const product = native.productIdentifier ?? "";
  const period = /(?:^|[_:.-])(annual|yearly)(?:$|[_:.-])/.test(product) ? "year"
    : /(?:^|[_:.-])monthly(?:$|[_:.-])/.test(product) ? "month" : null;
  return {
    source: store === "app_store" || store === "play_store" ? store : "store",
    amount: null,
    period,
  };
}

import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { requireStripe } from "./stripe";
import type { CartShipping } from "./money/cartCheckout";

export type AuctionPaymentSnapshot = {
  customerId: string;
  paymentMethodId: string;
  email: string;
  shipping: CartShipping;
  consentVersion: "auction-autopay-v1";
};

export type AuctionEligibility = {
  eligible: boolean;
  code: "AUCTION_CARD_REQUIRED" | "AUCTION_ADDRESS_REQUIRED" | "AUCTION_UNPAID_WIN" | null;
  message: string | null;
  blockedUntil: string | null;
};

export async function unpaidWinBlock(bidderId: string, now = new Date(), executor = db): Promise<string | null> {
  const r = await executor.execute(sql`
    SELECT max(expired_at) + interval '30 days' AS blocked_until
    FROM live_auction_offers
    WHERE bidder_id = ${bidderId}
      AND status = 'expired'
      AND expired_at > ${now.toISOString()}::timestamptz - interval '30 days'
  `);
  const until = (r.rows[0] as any)?.blocked_until;
  return until ? new Date(until).toISOString() : null;
}

/** Live provider lookup; client IDs or cached "has card" flags never authorize a bid. */
export async function auctionBidEligibility(bidderId: string, now = new Date()): Promise<{
  eligibility: AuctionEligibility; snapshot: AuctionPaymentSnapshot | null;
}> {
  const blockedUntil = await unpaidWinBlock(bidderId, now);
  if (blockedUntil) return {
    eligibility: { eligible: false, code: "AUCTION_UNPAID_WIN", message: `Bidding is blocked until ${new Date(blockedUntil).toLocaleDateString("en-US")} because an auction win went unpaid.`, blockedUntil },
    snapshot: null,
  };
  const r = await db.execute(sql`SELECT stripe_customer_id, email FROM users WHERE clerk_id = ${bidderId} LIMIT 1`);
  const user = r.rows[0] as any;
  const missingCard = {
    eligibility: { eligible: false, code: "AUCTION_CARD_REQUIRED", message: "Add a saved card before bidding.", blockedUntil: null } as AuctionEligibility,
    snapshot: null,
  };
  if (!user?.stripe_customer_id) return missingCard;
  const stripe = requireStripe();
  const customer = await stripe.customers.retrieve(user.stripe_customer_id);
  if (customer.deleted) return missingCard;
  const cards = await stripe.paymentMethods.list({ customer: customer.id, type: "card", limit: 100 });
  const valid = cards.data.filter(pm => pm.card && (
    pm.card.exp_year > now.getUTCFullYear()
    || (pm.card.exp_year === now.getUTCFullYear() && pm.card.exp_month >= now.getUTCMonth() + 1)
  ));
  const defaultId = typeof customer.invoice_settings.default_payment_method === "string"
    ? customer.invoice_settings.default_payment_method : customer.invoice_settings.default_payment_method?.id;
  const card = valid.find(pm => pm.id === defaultId) ?? valid[0];
  if (!card) return missingCard;
  const addresses = await db.execute(sql`
    SELECT * FROM buyer_addresses WHERE buyer_id = ${bidderId}
    ORDER BY is_default DESC, created_at DESC LIMIT 1
  `);
  const address = addresses.rows[0] as any;
  if (!address || ![address.recipient_name, address.street, address.city, address.state, address.postal_code, address.country, address.phone, user.email]
    .every(value => typeof value === "string" && value.trim().length > 0)) return {
    eligibility: { eligible: false, code: "AUCTION_ADDRESS_REQUIRED", message: "Save a complete shipping address and phone number before bidding.", blockedUntil: null },
    snapshot: null,
  };
  return {
    eligibility: { eligible: true, code: null, message: null, blockedUntil: null },
    snapshot: {
      customerId: customer.id, paymentMethodId: card.id, email: user.email,
      consentVersion: "auction-autopay-v1",
      shipping: { name: address.recipient_name, street: address.street, line2: address.line2 ?? null,
        city: address.city, state: address.state, zip: address.postal_code, country: address.country, phone: address.phone },
    },
  };
}

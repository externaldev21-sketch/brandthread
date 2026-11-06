import crypto from "node:crypto";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { db, launchWaitlistSignups } from "@workspace/db";
import { getWebOrigin } from "./webOrigin";
import { renderBrandthreadEmail } from "./brandthreadEmail";
import { sendRawEmail } from "./mailer";

export const launchTokenHash = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
export function launchUnsubscribeToken(email: string): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET is required for waitlist unsubscribe links");
  return crypto.createHmac("sha256", secret).update(`launch-waitlist:${email}`).digest("hex");
}
export function launchUnsubscribeUrl(email: string): string {
  return `${getWebOrigin()}/api/launch-waitlist/unsubscribe?token=${launchUnsubscribeToken(email)}`;
}
export async function sendLaunchConfirmation(email: string, token: string) {
  const unsubscribeUrl = launchUnsubscribeUrl(email);
  const confirmUrl = `${getWebOrigin()}/api/launch-waitlist/confirm?token=${token}`;
  return sendRawEmail({
    to: email, subject: "Confirm your Brandthread launch notification",
    html: renderBrandthreadEmail({
      preheader: "Confirm your email to hear when Brandthread launches.",
      title: "Confirm your email",
      bodyHtml: `<p>Confirm that you want an email when Brandthread launches. This link expires in 24 hours.</p><p>If you didn't request this, ignore this message or <a href="${unsubscribeUrl}">unsubscribe</a>.</p>`,
      cta: { label: "Confirm email", url: confirmUrl },
    }),
    headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  });
}
/** The launch sender must use this filter, never the unconfirmed signup list. */
export async function confirmedLaunchRecipients() {
  return db.select({ email: launchWaitlistSignups.email }).from(launchWaitlistSignups)
    .where(and(isNotNull(launchWaitlistSignups.confirmedAt), isNull(launchWaitlistSignups.unsubscribedAt)));
}
/** Central launch-mail boundary: checks consent again immediately before sending. */
export async function sendLaunchWaitlistEmail(email: string) {
  const [row] = await db.select().from(launchWaitlistSignups).where(and(
    eq(launchWaitlistSignups.email, email), isNotNull(launchWaitlistSignups.confirmedAt), isNull(launchWaitlistSignups.unsubscribedAt),
  )).limit(1);
  if (!row) return false;
  const unsubscribeUrl = launchUnsubscribeUrl(email);
  const result = await sendRawEmail({
    to: email, subject: "Brandthread is here",
    html: renderBrandthreadEmail({
      preheader: "Brandthread is ready to explore.", title: "Welcome to Brandthread",
      bodyHtml: "<p>Discover independent brands, shop their latest collections, and build your own store.</p>",
      cta: { label: "Open Brandthread", url: getWebOrigin() }, marketing: { unsubscribeUrl },
    }),
    headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  });
  return result.ok;
}

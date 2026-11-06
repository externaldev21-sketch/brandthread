import { Router } from 'express';
import { JoinLaunchWaitlistBody } from '@workspace/api-zod';
import { db, launchWaitlistSignups } from '@workspace/db';
import { rateLimit } from '../middlewares/rateLimit';
import crypto from 'node:crypto';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { launchTokenHash, launchUnsubscribeToken, sendLaunchConfirmation } from '../lib/launchWaitlist';

const router = Router();
const bodySchema = JoinLaunchWaitlistBody.strict();

/** Public, email-only launch notifications. Never reveals existing membership. */
router.post('/', rateLimit('launch-waitlist'), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const input = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? { ...req.body, email: typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : req.body.email }
    : req.body;
  const parsed = bodySchema.safeParse(input);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter a valid email address.', code: 'INVALID_WAITLIST_EMAIL' });
    return;
  }
  try {
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = launchTokenHash(token);
    const unsubscribeHash = launchTokenHash(launchUnsubscribeToken(parsed.data.email));
    const send = await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`launch-waitlist:${launchTokenHash(parsed.data.email)}`}))`);
      await tx.insert(launchWaitlistSignups).values(parsed.data).onConflictDoNothing();
      const [row] = await tx.select().from(launchWaitlistSignups).where(eq(launchWaitlistSignups.email, parsed.data.email)).for('update');
      if (row.confirmedAt && !row.unsubscribedAt) return false;
      if (row.confirmationSentAt && Date.now() - row.confirmationSentAt.getTime() < 15 * 60_000) return false;
      await tx.update(launchWaitlistSignups).set({
        confirmedAt: null, unsubscribedAt: null, confirmationTokenHash: tokenHash,
        confirmationExpiresAt: new Date(Date.now() + 24 * 60 * 60_000),
        unsubscribeTokenHash: unsubscribeHash, confirmationSentAt: new Date(),
      }).where(eq(launchWaitlistSignups.email, row.email));
      return true;
    });
    if (send) {
      const result = await sendLaunchConfirmation(parsed.data.email, token);
      if (!result.ok) {
        await db.update(launchWaitlistSignups).set({ confirmationSentAt: null })
          .where(eq(launchWaitlistSignups.confirmationTokenHash, tokenHash));
        throw new Error('Confirmation email unavailable');
      }
    }
    res.json({ ok: true, message: "Check your email to confirm your launch notification." });
  } catch {
    // Don't log the body/email: waitlist consent is personal data.
    res.status(503).json({ error: 'Unable to join right now. Please try again.', code: 'WAITLIST_UNAVAILABLE' });
  }
});

function actionPage(button: string, token: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${button} · Brandthread</title></head><body><h1>${button}</h1><p>Press the button below to continue.</p><form method="post" action="?token=${token}"><button type="submit">${button}</button></form></body></html>`;
}

router.get('/confirm', rateLimit('public-read'), (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  if (!/^[a-f0-9]{64}$/.test(token)) { res.status(400).type('text').send('This confirmation link is invalid or has expired.'); return; }
  res.type('html').send(actionPage('Confirm launch notification', token));
});

router.post('/confirm', rateLimit('public-read'), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  if (!/^[a-f0-9]{64}$/.test(token)) { res.status(400).type('text').send('This confirmation link is invalid or has expired.'); return; }
  const [row] = await db.update(launchWaitlistSignups).set({ confirmedAt: new Date(), confirmationTokenHash: null, confirmationExpiresAt: null })
    .where(and(eq(launchWaitlistSignups.confirmationTokenHash, launchTokenHash(token)),
      gt(launchWaitlistSignups.confirmationExpiresAt, new Date()), isNull(launchWaitlistSignups.unsubscribedAt))).returning({ email: launchWaitlistSignups.email });
  res.status(row ? 200 : 400).type('text').send(row ? "You're on the list. We'll email you when Brandthread launches." : 'This confirmation link is invalid or has expired.');
});
// Both browser links and RFC 8058 one-click email clients can unsubscribe.
router.all('/unsubscribe', async (req, res) => {
  if (!['GET', 'POST'].includes(req.method)) { res.sendStatus(405); return; }
  res.setHeader('Cache-Control', 'no-store');
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  if (req.method === 'GET') {
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!/^[a-f0-9]{64}$/.test(token)) { res.status(400).type('text').send('This unsubscribe link is invalid.'); return; }
    res.type('html').send(actionPage('Unsubscribe from launch emails', token));
    return;
  }
  if (/^[a-f0-9]{64}$/.test(token)) await db.update(launchWaitlistSignups)
    .set({ unsubscribedAt: new Date(), confirmationTokenHash: null, confirmationExpiresAt: null })
    .where(eq(launchWaitlistSignups.unsubscribeTokenHash, launchTokenHash(token)));
  res.type('text').send("You're unsubscribed from Brandthread launch emails.");
});

export default router;

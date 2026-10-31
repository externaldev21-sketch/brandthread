import { randomBytes, randomUUID } from "node:crypto";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { personKeyFor } from "../accountProfiles";
import { ThreadCashError } from "./wallet";
import {
  invalidProof, providerConfiguration, requestHash, verifyAppleRegistration,
  verifyAppleRequest, verifyPlayRequest,
} from "./attestationProviders";

export const dailyChallengeInput = z.object({
  platform: z.enum(["ios", "android"]),
  action: z.enum(["register", "heartbeat", "claim"]),
  installId: z.string().uuid().optional(),
});
export const dailyProofInput = z.object({
  challengeId: z.string().uuid(), installId: z.string().uuid(),
  platform: z.enum(["ios", "android"]),
  keyId: z.string().min(1).max(128).optional(),
  attestation: z.string().min(1).max(24_000).optional(),
  assertion: z.string().min(1).max(24_000).optional(),
  integrityToken: z.string().min(1).max(24_000).optional(),
});
type Proof = z.infer<typeof dailyProofInput>;
type Install = { id: string; person_id: string; platform: string; apple_key_id: string | null; public_key: string | null; sign_count: string; revoked_at: Date | null };
type Challenge = { id: string; person_id: string; action: string; platform: string; install_id: string; payload: string; created_at: Date; expires_at: Date; consumed_at: Date | null };

export async function createDailyChallenge(buyerId: string, input: z.infer<typeof dailyChallengeInput>) {
  const person = await personKeyFor(buyerId);
  const configuration = providerConfiguration(input.platform);
  const now = new Date();
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`tc-attest-issue:${person}`}))`);
    await tx.execute(sql`DELETE FROM thread_cash_attestation_challenges WHERE expires_at < ${new Date(now.getTime() - 86_400_000)}`);
    const count = await tx.execute(sql`SELECT COUNT(*)::int AS count FROM thread_cash_attestation_challenges
      WHERE person_id = ${person} AND created_at > ${new Date(now.getTime() - 60_000)}`);
    if (Number(count.rows[0]?.count ?? 0) >= 10) {
      throw new ThreadCashError("Please wait before verifying this installation again.", 429, "THREAD_CASH_ATTESTATION_RATE_LIMIT");
    }
    const installId = input.action === "register" ? randomUUID() : input.installId;
    if (!installId) throw invalidProof();
    if (input.action !== "register") {
      const install = await tx.execute(sql`SELECT id FROM thread_cash_installs
        WHERE id = ${installId}::uuid AND person_id = ${person}
          AND platform = ${input.platform} AND revoked_at IS NULL`);
      if (!install.rows.length) throw invalidProof();
    }
    const id = randomUUID();
    const payload = JSON.stringify({
      version: 1, audience: "brandthread-daily-reward", person, action: input.action,
      installId, day: now.toISOString().slice(0, 10), nonce: randomBytes(32).toString("base64url"),
    });
    const expiresAt = new Date(now.getTime() + 120_000);
    await tx.execute(sql`INSERT INTO thread_cash_attestation_challenges
      (id, person_id, platform, action, install_id, payload, created_at, expires_at)
      VALUES (${id}::uuid, ${person}, ${input.platform}, ${input.action}, ${installId}::uuid, ${payload}, ${now}, ${expiresAt})`);
    return { challengeId: id, installId, payload, requestHash: requestHash(payload),
      expiresAt: expiresAt.toISOString(), cloudProjectNumber: configuration.projectNumber };
  });
}

/** Consume proof BEFORE rewarding; a failed money transaction cannot revive it. */
export async function verifyDailyProof(buyerId: string, action: "register" | "heartbeat" | "claim", proof: Proof): Promise<string> {
  const person = await personKeyFor(buyerId);
  return db.transaction(async tx => {
    const challengeResult = await tx.execute(sql`SELECT * FROM thread_cash_attestation_challenges
      WHERE id = ${proof.challengeId}::uuid FOR UPDATE`);
    const challenge = challengeResult.rows[0] as Challenge | undefined;
    if (!challenge || challenge.person_id !== person || challenge.action !== action ||
        challenge.platform !== proof.platform || challenge.install_id !== proof.installId) throw invalidProof();
    // Registration retries may retrieve the SAME install after a lost response.
    // They cannot mint another install, advance activity or award a reward.
    if (challenge.consumed_at && action === "register") {
      const installed = await tx.execute(sql`SELECT id FROM thread_cash_installs
        WHERE id = ${proof.installId}::uuid AND person_id = ${person} AND revoked_at IS NULL`);
      if (installed.rows.length) return proof.installId;
    }
    const now = new Date();
    if (challenge.consumed_at || new Date(challenge.expires_at).getTime() <= now.getTime() ||
        JSON.parse(challenge.payload).day !== now.toISOString().slice(0, 10)) throw invalidProof();
    if (action === "register") {
      if (proof.platform === "ios") {
        const verified = verifyAppleRegistration(proof.keyId, proof.attestation, challenge.payload);
        await tx.execute(sql`INSERT INTO thread_cash_installs (id, person_id, platform, apple_key_id, public_key)
          VALUES (${proof.installId}::uuid, ${person}, 'ios', ${verified.keyId}, ${verified.publicKey})
          ON CONFLICT (apple_key_id) DO NOTHING`);
        const bound = await tx.execute(sql`SELECT id FROM thread_cash_installs WHERE id = ${proof.installId}::uuid AND person_id = ${person}`);
        if (!bound.rows.length) throw invalidProof();
      } else {
        await verifyPlayRequest(proof.integrityToken, challenge.payload, new Date(challenge.created_at));
        await tx.execute(sql`INSERT INTO thread_cash_installs (id, person_id, platform)
          VALUES (${proof.installId}::uuid, ${person}, 'android')`);
      }
    } else {
      const result = await tx.execute(sql`SELECT * FROM thread_cash_installs
        WHERE id = ${proof.installId}::uuid FOR UPDATE`);
      const install = result.rows[0] as Install | undefined;
      if (!install || install.person_id !== person || install.platform !== proof.platform || install.revoked_at) throw invalidProof();
      if (proof.platform === "ios") {
        if (!install.public_key || proof.keyId !== install.apple_key_id) throw invalidProof();
        const counter = verifyAppleRequest(proof.assertion, challenge.payload, install.public_key, Number(install.sign_count));
        if (!Number.isSafeInteger(counter) || counter <= Number(install.sign_count)) throw invalidProof();
        await tx.execute(sql`UPDATE thread_cash_installs SET sign_count = ${counter} WHERE id = ${proof.installId}::uuid`);
      } else {
        await verifyPlayRequest(proof.integrityToken, challenge.payload, new Date(challenge.created_at));
      }
    }
    await tx.execute(sql`UPDATE thread_cash_attestation_challenges SET consumed_at = ${now} WHERE id = ${proof.challengeId}::uuid`);
    return proof.installId;
  });
}

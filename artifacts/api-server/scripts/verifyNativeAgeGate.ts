/**
 * Read-only witness for the manual-assisted native release check.
 * Run against an isolated staging tenant/database, NEVER production.
 * Emits booleans only: no subjects, email addresses, DOBs, JWTs or provider data.
 */
import assert from "node:assert/strict";
import { clerkClient } from "@clerk/express";
import { db, pool, readPool } from "@workspace/db";
import { sql } from "drizzle-orm";
import { isUnderageEmailBlocked, mayEmailAfterAgeCheck } from "../src/lib/underagePrivacy";

function required(key: string): string {
  const value = process.env[key]?.trim();
  assert.ok(value, `Missing ${key}`);
  return value;
}

async function verify() {
  assert.equal(required("NATIVE_AGE_GATE_SYNTHETIC_ONLY"), "1");
  // Explicit opt-in separate from NODE_ENV: release-like servers use production
  // JS mode even though their tenant, database and mail sinks must be isolated.
  assert.equal(required("NATIVE_AGE_GATE_ISOLATED_BACKEND"), "1");
  const stage = process.argv[2];
  assert.ok([
    "provider-created", "interrupted", "restarted", "stale-completion",
    "switched-identity", "returned-identity", "underage-erased", "erased-restarted",
  ].includes(stage));
  const id = required("NATIVE_AGE_GATE_ACCOUNT_ID");
  const priorId = required("NATIVE_AGE_GATE_PRIOR_ACCOUNT_ID");
  const email = required("NATIVE_AGE_GATE_ACCOUNT_EMAIL");
  const runId = required("NATIVE_AGE_GATE_RUN_ID");
  const origin = new URL(required("NATIVE_AGE_GATE_API_ORIGIN"));
  assert.equal(origin.protocol, "https:");
  assert.equal(origin.pathname, "/");
  const provider = required("NATIVE_AGE_GATE_PROVIDER");
  assert.ok(["apple", "google"].includes(provider));
  assert.notEqual(id, priorId);

  const prior = await clerkClient.users.getUser(priorId);
  assert.equal(prior.privateMetadata.nativeAgeGateRunId, runId, "Prior account is not a marked fixture");
  const erased = stage === "underage-erased" || stage === "erased-restarted";
  const rows = await db.execute(sql`SELECT age_band, onboarding_complete, email
    FROM users WHERE clerk_id = ${id}`);
  const welcome = await db.execute(sql`SELECT 1 FROM agent_conversations WHERE user_id = ${id}`);
  const deliveries = await db.execute(sql`SELECT 1 FROM notification_deliveries WHERE user_id = ${id}`);
  assert.equal(welcome.rows.length, 0, "Unexpected welcome");
  assert.equal(deliveries.rows.length, 0, "Unexpected push delivery");
  const mailDenied = !(await mayEmailAfterAgeCheck(email));
  assert.equal(mailDenied, true, "Mail gate is open");
  if (erased) {
    let missing = false;
    try { await clerkClient.users.getUser(id); }
    catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
      missing = true;
    }
    assert.equal(missing, true, "Clerk erasure has not finished");
    assert.equal(rows.rows.length, 0, "Identity row remains");
    const linked = await db.execute(sql`SELECT 1 FROM account_profiles
      WHERE login_clerk_id = ${id} OR profile_clerk_id = ${id}`);
    const jobs = await db.execute(sql`SELECT 1 FROM underage_erasure_jobs WHERE clerk_id = ${id}`);
    const tokens = await db.execute(sql`SELECT 1 FROM push_tokens WHERE user_id = ${id}`);
    assert.equal(linked.rows.length, 0);
    assert.equal(jobs.rows.length, 0, "Erasure is queued, not complete");
    assert.equal(tokens.rows.length, 0);
    assert.equal(await isUnderageEmailBlocked(email), true);
    return {
      stage, passed: true, syntheticAccounts: true, clerkErased: true,
      databaseErased: true, linkedProfilesErased: true, emailBlocked: true, mailDenied,
    };
  }

  const identity = await clerkClient.users.getUser(id);
  assert.equal(identity.privateMetadata.nativeAgeGateRunId, runId, "Target is not a marked fixture");
  assert.ok(identity.emailAddresses.some((address) =>
    address.emailAddress.toLowerCase() === email.toLowerCase() && address.verification?.status === "verified"));
  assert.ok(identity.externalAccounts.some((account) => account.provider === `oauth_${provider}`),
    "A password identity does not prove the provider flow");
  assert.equal(rows.rows.length, 1);
  assert.equal(rows.rows[0].age_band, null);
  assert.equal(String(rows.rows[0].email).toLowerCase(), email.toLowerCase());
  assert.equal(rows.rows[0].onboarding_complete, false);
  const sessions = await clerkClient.sessions.getSessionList({ userId: id, status: "active", limit: 100 });
  assert.ok(sessions.data.length > 0, "No actual provider session");
  // Mint a normal token for an existing session, not a sign-in bypass and never
  // install it on the device. All API assertions use that same real identity.
  const token = await clerkClient.sessions.getToken(sessions.data[0].id);
  async function api(path: string) {
    const response = await fetch(new URL(`/api/v1${path}`, origin), {
      headers: { authorization: `Bearer ${token.jwt}` },
      signal: AbortSignal.timeout(20_000),
      redirect: "error",
    });
    assert.ok(response.headers.get("content-type")?.includes("application/json"), "API routed to HTML");
    const body = await response.json();
    return { status: response.status, body };
  }
  const me = await api("/auth/me");
  assert.equal(me.status, 200);
  assert.equal(me.body.clerkId, id);
  const app = await api("/accounts/profiles");
  assert.equal(app.status, 403);
  assert.equal(app.body.code, "AGE_REQUIRED");
  const deletion = await api("/auth/account/deletion-check");
  assert.equal(deletion.status, 200, "Account deletion access was lost");
  return {
    stage, passed: true, syntheticAccounts: true, providerLinked: true,
    ageUnverified: true, appDenied: true, deletionAccessible: true,
    mailDenied, noWelcome: true, noPushDeliveries: true,
  };
}

try {
  console.log(JSON.stringify(await verify()));
} catch {
  // Clerk/database error payloads may contain identity information.
  console.error("Native age-gate server witness failed; no release approval.");
  process.exitCode = 1;
} finally {
  await pool.end();
  if (readPool !== pool) await readPool.end();
}

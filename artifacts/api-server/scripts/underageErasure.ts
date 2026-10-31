// Run only in the intended environment using its existing secret configuration.
// No subject/email parameters are accepted and no record-level output is made.
import "../src/instrument";
import { pool } from "@workspace/db";
import { createJobRunner } from "../src/jobs/perJobRunner";
import { runUnderagePurge } from "../src/lib/underagePrivacy";
import { checkUnderageErasureHealth } from "../src/lib/underageErasureMonitor";
import { flushMonitoring } from "../src/lib/monitoring";

const runner = createJobRunner();
try {
  const [action, ...extra] = process.argv.slice(2);
  if (!["status", "retry"].includes(action) || extra.length) {
    throw new Error("Use status or retry only");
  }
  if (action === "retry") {
    let failed = 0;
    const outcome = await runner.runOnce("underagePurge", async () => {
      const result = await runUnderagePurge();
      failed = result.failed;
      console.log(JSON.stringify(result));
    });
    console.log(JSON.stringify({ outcome }));
    if (outcome !== "ran" || failed > 0) process.exitCode = 1;
  }
  const health = await checkUnderageErasureHealth();
  console.log(JSON.stringify(health));
  if (health.status !== "ok") process.exitCode = 1;
} catch {
  console.error("Underage erasure operation failed; no identity details emitted. Use status or retry only.");
  process.exitCode = 1;
} finally {
  await runner.close();
  await pool.end();
  await flushMonitoring();
}

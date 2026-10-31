import { checkUnderageErasureHealth } from "../lib/underageErasureMonitor";
import { scheduleJob } from "./perJobRunner";

export function startUnderageErasureMonitor() {
  // Read-only, per-process and independent of leadership/job-lock acquisition:
  // a database outage must produce an unavailable alert, not a skipped tick.
  return scheduleJob("underageErasureMonitor", checkUnderageErasureHealth, {
    intervalMs: 15 * 60 * 1000,
    initialDelayMs: 0,
    distributed: false,
  });
}

import { expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ schedule: vi.fn() }));
vi.mock("./perJobRunner", () => ({ scheduleJob: h.schedule }));
vi.mock("../lib/underageErasureMonitor", () => ({ checkUnderageErasureHealth: vi.fn() }));
import { startUnderageErasureMonitor } from "./underageErasureMonitor";
import { checkUnderageErasureHealth } from "../lib/underageErasureMonitor";

it("checks immediately and every 15 minutes without a database lock prerequisite", () => {
  startUnderageErasureMonitor();
  expect(h.schedule).toHaveBeenCalledWith("underageErasureMonitor", checkUnderageErasureHealth, {
    intervalMs: 900_000, initialDelayMs: 0, distributed: false,
  });
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { startOfTomorrow } from "../lib/dateTimeField";

describe("vacation return date minimum", () => {
  it.each([
    new Date(2026, 10, 5, 23, 59),
    new Date(2026, 11, 31, 12),
    new Date(2026, 1, 28, 12),
  ])("starts at tomorrow's local midnight for %s", now => {
    const expected = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    expect(startOfTomorrow(now)).toEqual(expected);
    expect(startOfTomorrow(now).getHours()).toBe(0);
    expect(startOfTomorrow(now).getTime()).toBeGreaterThan(now.getTime());
  });
  it("wires tomorrow into the existing date picker", () => {
    const source = readFileSync(resolve(__dirname, "../app/vacation-mode.tsx"), "utf8");
    expect(source).toContain("minimumDate={startOfTomorrow()}");
    expect(source).not.toContain("minimumDate={startOfToday()}");
  });
});

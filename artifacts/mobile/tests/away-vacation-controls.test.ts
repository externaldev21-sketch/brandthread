import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(resolve(__dirname, "..", path), "utf8");
describe("seller away and vacation controls", () => {
  it("uses the shared searchable timezone picker and saves its selected value", () => {
    const source = read("app/away-message.tsx");
    expect(source).toContain('<TimeZonePicker value={form.timezone}');
    expect(source).toContain("onChange={timezone => patch({ timezone })}");
    expect(source).toContain('testID="away-message-timezone"');
    expect(source).toContain("await api.seller.awayMessage.update(body)");
  });
  it("uses the device timezone only for an unsaved row, not a disabled saved reply", () => {
    const source = read("app/away-message.tsx");
    expect(source).toContain("configured === false ? deviceTimezone() : res.timezone || deviceTimezone()");
    expect(source).not.toContain("res.message || res.enabled ? res.timezone");
  });
  it("discloses both conversation creation and new-message restrictions", () => {
    expect(read("app/vacation-mode.tsx")).toContain("Buyers cannot start conversations or send new messages while active");
  });
});

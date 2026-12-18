import React from "react";
import TestRenderer, { act, type ReactTestRenderer, type ReactTestInstance } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ api: { mysteryBoxes: { get: vi.fn(), save: vi.fn() } } }));
vi.mock("@/lib/api", () => ({ useApi: () => mocks.api }));
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => ({ productId: "box" }), useRouter: () => ({}),
}));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() }, ActivityIndicator: "ActivityIndicator", ScrollView: "ScrollView",
  Text: "Text", TextInput: "TextInput", TouchableOpacity: "TouchableOpacity", View: "View",
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock("@expo/vector-icons", () => ({ Feather: "Feather" }));
vi.mock("@/components/ui/Icon", () => ({ Icon: "Icon" }));
vi.mock("@/components/CachedImage", () => ({ CachedImage: "CachedImage" }));
vi.mock("@/components/BrandthreadUI", () => ({ PrimaryButton: "PrimaryButton" }));
vi.mock("@/components/layout", () => ({
  Header: ({ rightElement, ...props }: any) => React.createElement("Header", props, rightElement),
}));
vi.mock("@/lib/navigation/goBackOr", () => ({ goBackOr: vi.fn() }));
vi.mock("@/hooks/useColors", () => ({ useColors: () => ({ foreground: "#fff", border: "#333", primary: "#fff" }) }));
vi.mock("@/lib/devPreview", () => ({ isPreviewDemoMode: () => false, isSellerDevPreview: () => false }));
vi.mock("@/lib/money", () => ({ formatCents: (cents: number) => `$${cents / 100}` }));
vi.mock("@/lib/theme", () => ({
  FONT: { regular: "regular", medium: "medium", semibold: "semibold", bold: "bold" },
  FS: { base: 16, sm: 14, meta: 12 }, SP: { xs: 4, sm: 8, md: 16, lg: 24 }, RADIUS: { sm: 4, md: 8 },
}));
import MysteryBoxEdit from "../app/mystery-box-edit";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const row = (variantId: string, name: string) => ({
  variantId, productId: variantId, name, image: null, size: "M", color: null, priceCents: 2500, stock: 10, active: true,
});
const first = row("first", "First");
const later = row("later", "Later");
const remote = row("remote", "Saved remote");
const pool = {
  isMysteryBox: true, reveal: "at_purchase", items: [{ variantId: "remote", weight: 1 }],
  catalog: [first], selectedCatalog: [remote], catalogNextOffset: 100,
};
let renderer: ReactTestRenderer;
const screen = () => JSON.stringify(renderer.toJSON());
const touch = (text: string) => renderer.root.findAllByType("TouchableOpacity" as any).find(node =>
  node.findAllByType("Text" as any).some(label => label.props.children === text))!;
async function press(node: ReactTestInstance) {
  await act(async () => { await node.props.onPress(); });
}
async function settlePage() {
  await act(async () => { await vi.advanceTimersByTimeAsync(210); });
}
async function open() {
  await act(async () => { renderer = TestRenderer.create(<MysteryBoxEdit />); });
  expect(screen()).toContain("Saved remote");
  await press(renderer.root.findByProps({ accessibilityLabel: "Add items" }));
  await settlePage();
}
beforeEach(() => {
  vi.useFakeTimers();
  mocks.api.mysteryBoxes.get.mockReset().mockImplementation(async (_id, options) =>
    options?.offset === 100 || options?.search
      ? { ...pool, catalog: [later], catalogNextOffset: null } : pool);
  mocks.api.mysteryBoxes.save.mockReset().mockResolvedValue(pool);
});
afterEach(async () => {
  if (renderer) await act(async () => renderer.unmount());
  vi.useRealTimers();
});

it("loads another page and preserves an existing off-page selection when saving", async () => {
  await open();
  await press(touch("Load more"));
  await settlePage();
  expect(screen()).toContain("First");
  await press(renderer.root.findByProps({ accessibilityLabel: "Later, M" }));
  await press(renderer.root.findByProps({ label: "Done" }));
  expect(screen()).toContain("Saved remote");
  expect(screen()).toContain("Later");
  await press(renderer.root.findAllByType("PrimaryButton" as any)[0]);
  expect(mocks.api.mysteryBoxes.save).toHaveBeenCalledWith("box", expect.objectContaining({
    items: [{ variantId: "remote", weight: 1 }, { variantId: "later", weight: 1 }],
  }));
});

it("ignores an older search response after the query changes", async () => {
  let resolveOld!: (value: unknown) => void;
  mocks.api.mysteryBoxes.get.mockImplementation(async (_id, options) => {
    if (options?.search === "old") return new Promise(resolve => { resolveOld = resolve; });
    return options?.search ? { ...pool, catalog: [later], catalogNextOffset: null } : pool;
  });
  await open();
  await act(async () => renderer.root.findByType("TextInput" as any).props.onChangeText("old"));
  await settlePage();
  await act(async () => renderer.root.findByType("TextInput" as any).props.onChangeText("needle"));
  await settlePage();
  await act(async () => resolveOld({ ...pool, catalog: [row("old", "Stale result")] }));
  expect(screen()).toContain("Later");
  expect(screen()).not.toContain("Stale result");
});

it("retries a failed next page without losing rows or draft choices", async () => {
  let fail = true;
  mocks.api.mysteryBoxes.get.mockImplementation(async (_id, options) => {
    if (options?.offset === 100) {
      if (fail) { fail = false; throw new Error("Network unavailable"); }
      return { ...pool, catalog: [later], catalogNextOffset: null };
    }
    return pool;
  });
  await open();
  await press(touch("Load more"));
  await settlePage();
  await press(touch("Could not load items. Try again"));
  await settlePage();
  expect(screen()).toContain("First");
  expect(screen()).toContain("Later");
});

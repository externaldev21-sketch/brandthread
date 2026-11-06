/**
 * Measured buyer disclosure audit using the real note and ReviewLegal on RN Web.
 * Run: pnpm --filter @workspace/mobile exec node tests/buyer-protection-layout.web.mjs
 * Auth, navigation, icons, palette and animated sheet chrome are harness seams.
 * Text scaling is explicit (RN Web does not inherit the OS fontScale).
 * This is browser layout evidence, not a UIKit/Android device certification.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

const require = createRequire(import.meta.url);
const viteRequire = createRequire(require.resolve('vitest/package.json'));
const { createServer } = await import(viteRequire.resolve('vite'));
const root = fileURLToPath(new URL('./fixtures/buyer-protection-layout/', import.meta.url));
const mobile = fileURLToPath(new URL('../', import.meta.url));
const output = fileURLToPath(new URL('../../../generated-artifacts/buyer-protection-layout/', import.meta.url));
const server = await createServer({
  configFile: false, root, server: { host: '127.0.0.1', port: 0 },
  define: { __DEV__: 'false' },
  resolve: { alias: [
    { find: /^react-native$/, replacement: `${root}../fees-layout/native.jsx` },
    ...['expo-router', '@expo/vector-icons', '@/components/ui/Icon', '@/contexts/AppThemeContext', '@/components/ui/BottomSheet', './CheckoutPrimitives']
      .map(find => ({ find, replacement: `${root}stubs.jsx` })),
    { find: '@', replacement: mobile },
  ] },
});

async function measure(scope) {
  const issues = await scope.evaluate(root => {
    const issues = [];
    const blocks = [];
    for (const el of root.querySelectorAll('*')) {
      if (![...el.childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.textContent.trim())) continue;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      const css = getComputedStyle(el);
      const label = el.textContent.slice(0, 70);
      if (rect.left < -1 || rect.right > innerWidth + 1) issues.push(`off-screen: ${label}`);
      if (el.scrollWidth > el.clientWidth + 1) issues.push(`horizontal clipping: ${label}`);
      if (css.textOverflow === 'ellipsis' || css.webkitLineClamp !== 'none') issues.push(`truncated: ${label}`);
      if (css.lineHeight !== 'normal' && parseFloat(css.lineHeight) < parseFloat(css.fontSize)) issues.push(`tight lines: ${label}`);
      // Actual glyph boxes catch vertical clipping and overlap, not just CSS overflow.
      const range = document.createRange();
      range.selectNodeContents(el);
      for (const glyph of range.getClientRects()) {
        if (glyph.top < rect.top - 2 || glyph.bottom > rect.bottom + 2) issues.push(`vertical clipping: ${label}`);
      }
      // Inline nested legal links share the containing text box intentionally.
      if (!el.parentElement.closest('[data-testid="order-review-legal"]')) blocks.push({ rect, label });
    }
    for (let i = 0; i < blocks.length; i++) {
      for (const other of blocks.slice(i + 1)) {
        const a = blocks[i].rect, b = other.rect;
        if (a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1)
          issues.push(`overlap: ${blocks[i].label} / ${other.label}`);
      }
    }
    return issues;
  });
  assert.deepEqual(issues, []);
}

let browser;
let checks = 0;
try {
  await mkdir(output, { recursive: true });
  await server.listen();
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
  for (const width of [320, 360, 375]) for (const scale of [1, 1.5, 2, 3.2]) {
    const page = await browser.newPage({ viewport: { width, height: 640 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    for (const mode of ['product', 'checkout', 'order']) for (const preorder of [true, false]) {
      const label = `${width}-${scale}-${mode}-${preorder ? 'preorder' : 'regular'}`;
      await page.goto(`${server.resolvedUrls.local[0]}?mode=${mode}&scale=${scale}&preorder=${preorder}`);
      await page.getByTestId('layout-fixture').waitFor();
      if (mode === 'checkout') await page.getByTestId('order-review-buyer-protection').click();
      const scope = page.getByTestId(mode === 'checkout' ? 'buyer-protection-sheet' : 'buyer-protection-note');
      await scope.waitFor();
      await page.evaluate(() => document.fonts.ready);
      const text = await scope.textContent();
      const approved = "Your payment is held until 3 days after carrier-confirmed or buyer-confirmed delivery, as long as there is no open return or chargeback. Adding tracking alone does not release payment. If the drop is cancelled or doesn't ship by its deadline, you're refunded automatically.";
      assert.equal(text.includes(approved), preorder, `${label}: exact approved disclosure`);
      assert.ok(text.includes('even if the claim has closed.'), `${label}: existing refund explanation`);
      await measure(scope);
      // Scroll the final Terms link into view; the long paragraph immediately
      // before it must remain in the same, untruncated scroll content.
      const terms = scope.getByText(/^(?:Read the )?Terms of Service$/);
      await terms.scrollIntoViewIfNeeded();
      const termsBox = await terms.boundingBox();
      assert.ok(termsBox.y >= 0 && termsBox.y + termsBox.height <= 641, `${label}: terms reachable`);
      if (width === 320 && scale === 3.2 && preorder)
        await page.screenshot({ path: `${output}/${label}.png` });
      if (mode === 'checkout') {
        await page.keyboard.press('Escape');
        await scope.waitFor({ state: 'hidden' });
        await measure(page.getByTestId('layout-fixture'));
        await page.getByText('Returns Policy', { exact: true }).click();
      } else {
        await page.getByTestId('content-end').scrollIntoViewIfNeeded();
      }
      const control = page.getByTestId('checkout-control');
      const box = await control.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= 641, `${label}: control not hidden`);
      await control.click();
      await page.getByText('Control reached', { exact: true }).waitFor();
      assert.deepEqual(errors, [], `${label}: runtime errors`);
      checks++;
    }
    await page.close();
  }
  console.log(`PASS: ${checks} buyer disclosure layouts; 320/360/375px, 100/150/200/320% text, preorder + regular, reachable controls.`);
} finally {
  await browser?.close();
  await server.close();
}

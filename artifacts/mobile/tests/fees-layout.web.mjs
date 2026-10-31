/**
 * Focused measured-text regression, independent of auth/API/Expo boot.
 * Run: pnpm --filter @workspace/mobile exec node tests/fees-layout.web.mjs
 *
 * Uses the production components and real RN Web layout, not renderer mocks.
 * Explicitly scales every Text AND TextInput (RN Web ignores OS fontScale).
 * Browser font metrics are not UIKit/Android metrics: see fees-layout.md for
 * the native acceptance matrix. Do not report this as native device evidence.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

const require = createRequire(import.meta.url);
const vitestRequire = createRequire(require.resolve('vitest/package.json'));
const { createServer } = await import(vitestRequire.resolve('vite'));
const root = fileURLToPath(new URL('./fixtures/fees-layout/', import.meta.url));
const mobile = fileURLToPath(new URL('../', import.meta.url));
const output = fileURLToPath(new URL('../../../generated-artifacts/fees-layout/', import.meta.url));
const server = await createServer({
  configFile: false, root,
  server: { host: '127.0.0.1', port: 0 },
  define: { __DEV__: 'false' },
  resolve: {
    alias: [
      { find: /^react-native$/, replacement: `${root}native.jsx` },
      ...['hooks/useFeeSchedule', 'contexts/AppThemeContext', 'components/ScreenHeader', 'components/ui/RetryRow', 'components/ui/Icon']
        .map(name => ({ find: `@/${name}`, replacement: `${root}stubs.jsx` })),
      { find: '@', replacement: mobile },
    ],
  },
});
let browser;
let checks = 0;
try {
  await mkdir(output, { recursive: true });
  await server.listen();
  const origin = server.resolvedUrls.local[0];
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
  // Small iPhone, narrow Android and standard SE; default + large + largest.
  for (const width of [320, 360, 375]) {
    for (const scale of [1, 1.5, 2, 3.2]) {
      const page = await browser.newPage({ viewport: { width, height: 812 } });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      for (const mode of ['screen', 'flat', 'card', 'collapsible']) {
        await page.goto(`${origin}?scale=${scale}&mode=${mode}`);
        await page.getByTestId('layout-fixture').waitFor();
        if (mode === 'screen') {
          await page.getByTestId('fees-price-input').fill('999999.99');
          await page.getByTestId('fees-shipping-input').fill('1234.56');
          await page.getByTestId('fees-calculator-result').waitFor();
          await page.getByTestId('fees-tax-note').waitFor();
        }
        for (const expanded of mode === 'collapsible' ? [false, true] : [false]) {
          if (expanded) await page.getByTestId('fee-breakdown-toggle').click();
          await page.evaluate(() => document.fonts.ready);
          const failures = await page.getByTestId('layout-fixture').evaluate(root => {
            const issues = [];
            const boxes = [];
            const tolerance = 1;
            for (const el of root.querySelectorAll('*')) {
              const ownText = [...el.childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
              if (!ownText && el.tagName !== 'INPUT') continue;
              const r = el.getBoundingClientRect();
              if (!r.width || !r.height) continue;
              const label = el.textContent || el.getAttribute('aria-label');
              if (r.left < -tolerance || r.right > innerWidth + tolerance) issues.push(`off-screen: ${label}`);
              // Native single-line decimal inputs scroll long entries to the
              // caret by design; require room for 0.00, not an unbounded value.
              if (el.tagName === 'INPUT') {
                const css = getComputedStyle(el);
                const canvas = document.createElement('canvas').getContext('2d');
                canvas.font = `${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
                if (r.width < canvas.measureText('0.00').width) issues.push(`input too narrow: ${label}`);
              }
              if ((el.tagName !== 'INPUT' && el.scrollWidth > el.clientWidth + tolerance) || el.scrollHeight > el.clientHeight + tolerance)
                issues.push(`clipped text: ${label}`);
              // Ancestors may have overflow:hidden; check bounds, not just scrollWidth.
              for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
                const bounds = p.getBoundingClientRect();
                const css = getComputedStyle(p);
                if (css.overflowX === 'hidden' && (r.left < bounds.left - tolerance || r.right > bounds.right + tolerance))
                  issues.push(`clipped by ancestor: ${label}`);
                if (css.overflowY === 'hidden' && (r.top < bounds.top - tolerance || r.bottom > bounds.bottom + tolerance))
                  issues.push(`vertically clipped by ancestor: ${label}`);
              }
              // Measure glyph fragments as well as the Text's CSS box.
              if (ownText) {
                const range = document.createRange();
                // Exclude collapsed trailing spaces at wraps; they have no ink.
                for (const node of el.childNodes) {
                  if (node.nodeType !== Node.TEXT_NODE) continue;
                  for (const match of node.textContent.matchAll(/\S+/g)) {
                    range.setStart(node, match.index);
                    range.setEnd(node, match.index + match[0].length);
                    for (const glyphs of range.getClientRects()) {
                      if (glyphs.left < r.left - tolerance || glyphs.right > r.right + tolerance
                        || glyphs.top < r.top - tolerance || glyphs.bottom > r.bottom + tolerance)
                        issues.push(`glyphs outside text box: ${label}`);
                    }
                  }
                }
              }
              boxes.push({ r, label });
            }
            for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) {
              const x = boxes[a].r, y = boxes[b].r;
              if (Math.min(x.right, y.right) - Math.max(x.left, y.left) > tolerance
                && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > tolerance)
                issues.push(`overlap: ${boxes[a].label} / ${boxes[b].label}`);
            }
            return issues;
          });
          const label = `${width}-${scale}-${mode}${expanded ? '-expanded' : ''}`;
          if (failures.length || (width === 320 && scale === 2))
            await page.screenshot({ path: `${output}/${label}.png`, fullPage: true });
          assert.deepEqual(failures, [], label);
          assert.deepEqual(errors, [], `${label}: runtime errors`);
          checks++;
        }
      }
      await page.close();
    }
  }
  console.log(`PASS: ${checks} measured fee layouts (320/360/375px, 100–320% text).`);
} finally {
  await browser?.close();
  await server.close();
}

# Fee readability regression

Run `pnpm --filter @workspace/mobile run test:fees:layout`. Set
`PLAYWRIGHT_CHROMIUM_PATH` if using a system Chromium rather than Playwright's
installed browser.

The isolated fixture renders the **production** fees screen and FeeBreakdown;
only the network schedule, theme provider, header, retry control and icon are
stubbed. It deliberately adds an extra 16px inset to stress embedded layouts.
Rates include fractional percentages, shipping is nonzero, and amounts reach
six figures. The same font-weight normalization as the app is used.

The 60 measured cases cover 320/360/375px widths at 100%, 150%, 200%, and
320% text sizes; flat, card, collapsed and expanded layouts; both calculator
inputs; the percentage table; and the sales-tax processing note. Checks fail
on overlapping text/input rectangles, text/glyph overflow, clipping ancestors,
insufficient input width for `0.00`, or runtime errors. Single-line money inputs
may horizontally scroll long entries to their caret, but must not clip vertically.
Screenshots for 320px/200% and failures go to ignored
`generated-artifacts/fees-layout/`.

This explicitly scales pixel fonts on **both Text and TextInput** and passes
the same fontScale to the responsive branch. Changing only the root rem size
would not exercise these components. It does not disable font scaling, cap it,
shrink fonts to fit, or alter the production fee schedule/calculation.

## Native acceptance (not claimed by the web result)

Browser glyph metrics are not UIKit or Android StaticLayout. No native device
runner was available in the task workspace; the measured results above are web
evidence only.

For native acceptance use a narrow iPhone (SE-class) and a 360dp Android device:

1. Set default text size, then the largest OS accessibility text setting.
   Relaunch and also change text size while the screen remains open.
2. Open seller **Fees & payments**. Check both percentage values and their
   explanation text remain inside the card.
3. Enter sale price `50.00`, shipping `8.00`, then long decimal entries.
   Labels must stay separate from fields; `$` and `0.00` must fit without
   reducing font size. Long entries may scroll horizontally while editing.
4. Inspect every result row and the final sales-tax note. Scroll to the bottom:
   no row may have a fixed height that cuts off wrapped text or amounts.
5. In a native component-review host, render FeeBreakdown with the fixture's
   explicit schedule/amounts in flat, card and collapsible variants. Expand
   and collapse, checking the summary amount and chevron remain separate.
6. Retain device/font-scale metadata and screenshots. Use native `onTextLayout`
   or platform text-layout tooling to compare glyph bounds with native frames;
   renderer snapshots and accessibility element bounds alone cannot prove
   native glyphs are unclipped.

# Brandthread

Read these before touching anything:

- `replit.md` for the stack, commands and where things live.
- `BRANDTHREAD_DESIGN.md` before any UI work. It is the design spec for every screen. When it and an older screen disagree, the spec wins. When it and Dev's stated rules disagree, Dev's rules win.
- `artifacts/mobile/docs/VOICE.md` before writing or changing any text a user sees.

## Rules for UI work

- Change only what was asked. Do not restyle, move or "improve" screens that were not part of the request.
- Do not change app structure, tabs, navigation or flows unless Dev asked for that.
- Use the shared components (`components/ui/`), never one-off buttons, inputs or icons.
- Icons come from `@/components/ui/Icon`. Do not import `Feather`.
- No all-caps labels and no tracked-out text. Hierarchy comes from size and weight.
- Button labels are plain verbs with no trailing arrows, emoji or exclamation marks.
- Check every changed screen at 390x844 (iPhone size), in both the empty and the demo-data state.
- Never show a "You're offline" pop-up, banner or toast. When a screen can't load, it shows its own inline "Couldn't load" message with Retry.

## Motion

Use the `animate-expo` skill (`.claude/skills/`) for any animation, gesture, sheet or haptic. `apple-design` and `gestures` are web skills: take their principles, not their code. Where a skill and Dev's rules disagree (for example the seller tabs slide), Dev's rules win.

The app already has these. Extend them; do not build a second version:

- **Tile grows into the product page, Back shrinks it back:** `lib/sharedPhoto.ts`, `components/sharedPhoto/`. A tile opts in by wrapping its photo in `SharedPhotoFrame` and opening `/thread-product-detail` through `openWithSharedPhoto`.
- **Start loading on press-in:** `lib/detailPrefetch.ts` (`prefetchProductOnPressIn` and friends). Call it from `onPressIn` so the next screen paints from a finished request.
- **Corner radii:** `constants/radii.ts`. Shared rounded components set `borderCurve: 'continuous'`; keep that on any new one.
- **Press feedback and springs:** `constants/motion.ts`.

## Before you call UI work done

Run from `artifacts/mobile`:

```
pnpm run lint:design
pnpm run lint:voice
```

Both must pass. Fix the code; do not raise the baseline in `scripts/lint/design-foundation-baseline.json` to make a failure go away. The baseline only ever shrinks.

The same two checks run on GitHub for every pull request and push to `dev` or `main` (`.github/workflows/design-lint.yml`).

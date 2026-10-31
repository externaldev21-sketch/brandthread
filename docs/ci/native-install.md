# Native install release check

Use **pnpm 10.26.1** (the version pinned in `artifacts/mobile/eas.json`).
From the workspace root:

```sh
pnpm --version
pnpm --filter @workspace/mobile run test:native-install
```

This explicit Node test command is separate from Vitest discovery. It covers
clean, unchanged-dependency, and restored-cache installs using real pinned pnpm
and local fixture archives. Installer failures must stop installation before
CocoaPods; unapproved dependency scripts must never execute. The release-gate
regression also passes a real failed lifecycle fixture's exit status into the
gate's command boundary and confirms exit 1 before Sentry or EAS is reached.

`.github/workflows/mobile-native-install.yml` runs this as the blocking
**Native install lifecycle** job for pull requests and pushes to `dev` / `main`,
mobile release tags, manual runs, and reusable workflow calls. It is deliberately
separate from the informational `mobile-tests` job. Configure this check as
required in branch protection to enforce it before merge; adding a workflow
alone does not change repository protection settings.

The disabled combined pipeline template, `docs/ci/ci-cd.yml.disabled`, also runs
this command in its required `verify` job before builds or deployment. It stays
disabled; this change does not enable deployment.

`release:gate` runs the same command before Sentry checks or rollout advancement.
A nonzero result blocks the gate with exit 1. Passing native checks do not bypass
the existing crash-free-session requirement or its exit-2 wait state.

No check starts a cloud build, submits to a store, or downloads Apple frameworks.
Keep the existing `onlyBuiltDependencies` policy; do not enable all dependency
scripts or use `--ignore-scripts` to make a failing check pass. Fixture success
proves lifecycle wiring, not the correctness of real Apple binaries or a cloud
build.

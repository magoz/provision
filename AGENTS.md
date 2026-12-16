# provision

One CLI (`provision`) with four modes: `factory` (create provider projects and scoped keys, write
them to Vercel, or for Cloudflare apps to 1Password items plus the GitHub deploy setup), `env`
(make a checkout runnable; detects Vercel, Cloudflare, or neither), `retire` (the reverse of `env`
before a worktree is deleted), and `db` (disposable Neon databases).
Operator-specific plans live in the untracked `plans/` directory (never committed: this repository
is public); read them when present before changing behavior.

## Layout

```text
src/cli.ts          entry point; the only place Effects are run (NodeRuntime.runMain)
src/contract.ts     public machine-readable contract (`provision contract`)
src/shared/         modules used by more than one mode (repo config, checkout lock, dev token,
                    1Password items, .env merge, …)
src/factory/        factory mode (admin credentials live only here; platform.ts: Vercel vs
                    Cloudflare steps; destination.ts: where a step's values go, a Vercel group or
                    a 1Password item written by delivery-items.ts)
src/env/            env mode (platform.ts: Vercel / Cloudflare / none detection)
src/retire/         retire mode (teardown, dev.checkout-labelled Docker resources, leases, saved
                    release profiles)
src/db/             db mode
skills/provision/   agent skill shipped with the package (`npx skills add magoz/provision`)
```

## Conventions

- Node 24, ESM, Effect 4 (`effect`, `effect/cli`, `@effect/platform-node`). Source runs directly
  with Node type stripping (`node src/cli.ts`); `pnpm build` emits `dist/` for npm.
- Erasable TypeScript only (no enums, namespaces, parameter properties). Relative imports use
  `.ts` extensions; esbuild bundles the CLI, keeping the lazy 1Password SDK external.
- No `any`, non-null assertions, or type assertions (`as const` is fine). Lint enforces this.
- Parse unknown input (files, JSON, provider responses, CLI output) at the boundary with Effect
  Schema. Model expected failures as `Data.TaggedError` in the error channel; never catch defects.
- Export Effects from modules; run them only in `src/cli.ts`.
- `env`, `retire`, `db`, and `shared` never import `factory` (enforced by
  `credential-boundary.test.ts`).
- External tools (`git`, `vercel`, `op`, `gh`, `docker`, `systemd-creds`, the user's shell) run
  only through `ProcessRunner` (`src/shared/process.ts`), so tests script them
  (`src/testing/fake-factory.ts` fakes `vercel api`, `op` items, and `gh`). Secret request bodies
  go through stdin (`vercel api --input -`, `gh secret set`), except `op item create`/`edit`, which
  ignore JSON on a child-process pipe: those read a private `--template` file (`0600`, removed
  afterwards; `src/factory/delivery-items.ts`). `ProcessError.failure`
  says whether a tool is not installed, could not run, or exited non-zero. Host facts that decide
  credentials, storage locations, or lock ownership go through services (`DevHost` for the
  development-token auth, `DbEnvironment` for `provision db`, `LockHost` for the checkout lock),
  so those tests are host-independent. Not yet routed, and read from `process` directly: `$SHELL`
  for setup and teardown (the factory's `cloudflare-infra` step deliberately runs a fixed
  `/bin/sh -c` with its credential variables cleared instead, so no shell profile can set them
  back), `NODE_DEBUG` (that step refuses Node's `child_process` debug log), TTY detection,
  coding-agent detection, and the config home
  (`src/testing/setup.ts` clears agent variables; scripted processes ignore the shell). New
  host-dependent behavior goes through a service.
- Every mutation of a checkout (`env`, `retire`, standalone `db create`, a link reuse, a `factory`
  run that is not a dry run) holds the checkout lock (`src/shared/checkout-lock.ts`), whose `owner.json` records the holder (pid with
  process start time, and a token naming the acquisition; a release removes only its own lock and
  renames `owner.json` to `releasing.json` first); `env`'s internal lease creation does not
  re-take it, and a `db create` run by `env`'s setup joins it (a `nested.*` marker `env` waits for,
  at most `nestedWaitLimit`, before unlocking). Never break a lock automatically, and call a lock
  stale only when its recorded holder and every joined process are gone.
- Threat model: `provision` runs on the owner's own machine, and local processes are the owner's
  or the owner's agents. Fix correctness bugs and races between our own commands; do not defend
  against an adversary deliberately swapping directories or reusing pids at the exact wrong
  moment, but fail closed where that is cheap.
- Never print, log, or pass secrets as process arguments; use `Redacted` for secret values.
- The repository is public: no operator, company, factory, vault, or private repository names in
  code, tests, or docs. Use `acme` / `example.test` placeholders.
- Style: no semicolons, single quotes, no trailing commas, 100 columns (oxfmt).

## Contract

`provision contract`, every `--json` output, and exit codes are a public interface used by other
tools (for example `worktree`). Changing them requires updating the snapshot tests and README,
and a breaking change requires bumping `contractVersion` and a major version. Keep the README and
`skills/provision/SKILL.md` in sync with commands, flags, and output.

## Dependencies

`@1password/sdk` (development values, `provision.env`) is pinned to an exact version and imported
lazily in `src/shared/onepassword-items.ts`, so only a run that reads an item loads its WASM core;
everything else reaches 1Password through the `OnePasswordItems` service (tests use
`src/testing/fake-onepassword.ts`).

Pin `effect` and every `@effect/*` package to the same exact version, including
`@effect/platform-node-shared`, which `provision` never imports: `@effect/platform-node` depends on
it with a caret range, so without the pin a fresh `npm install -g` resolves a newer release whose
`effect` peer is ahead of ours, and the CLI fails at startup. The lockfile does not protect npm
users. Bundle the Effect runtime so npm cannot pair it with another application's adapter.
`pnpm smoke` installs the tarball alongside a different Effect version to exercise this.

## Tests

- Vitest + `@effect/vitest` (`it.effect`), colocated `*.test.ts`.
- No module mocking; fake external systems with typed layers.

## Commands

```bash
pnpm dev <args>      # run the CLI from source
pnpm typecheck
pnpm lint
pnpm format:fix
pnpm test
pnpm build
pnpm verify          # format, typecheck, lint, test, build
```

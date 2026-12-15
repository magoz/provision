# provision

One CLI to take a web project from an empty GitHub repository to a running local checkout:

- **`provision factory`** creates the project's provider resources (Vercel, Vercel AI Gateway,
  Neon, Cloudflare R2, Upstash, Resend) with admin keys kept in 1Password, mints keys scoped to the
  project, and writes them to the project's Vercel environment variables. For Cloudflare apps
  (deployed with Alchemy from GitHub Actions) it writes them to the project's 1Password items
  instead, and sets up the GitHub side of the deploy.
- **`provision env`** makes a checkout runnable: installs dependencies, links Vercel, pulls env
  files, creates disposable databases, and runs the repository's setup commands. Apps not on
  Vercel (Cloudflare apps with Alchemy or Wrangler, tools) get dependencies, development values
  from a 1Password item, and setup.
- **`provision retire`** reverses `env` before a worktree is deleted: runs the repository's
  teardown commands, removes the checkout's labelled Docker containers and volumes, and releases
  its databases.
- **`provision db`** manages those disposable Neon databases.

It is built for a host shared with coding agents: agents can run `env` and `db` on their own, while
anything that touches admin keys needs a passphrase typed by a human in a terminal.

> **Status: pre-1.0.** Interfaces may still change; see [Contract](#contract-and-exit-codes).

- [Install](#install)
- [Quick start](#quick-start)
- [Repository configuration](#repository-configuration)
- [Factories](#factories)
- [`provision factory`](#provision-factory)
- [`provision env`](#provision-env)
- [`provision retire`](#provision-retire)
- [Development values from 1Password](#development-values-from-1password)
- [`provision db`](#provision-db)
- [Agents](#agents)
- [Contract and exit codes](#contract-and-exit-codes)
- [Troubleshooting](#troubleshooting)

## Install

Requires Node 24+. Vercel apps and factories need the [Vercel CLI](https://vercel.com/docs/cli)
(logged in); factories also need the [1Password CLI](https://developer.1password.com/docs/cli/)
(`op`) and `systemd-creds` (Linux), and factories with Cloudflare apps the
[GitHub CLI](https://cli.github.com/) (`gh`, logged in with admin access to the repositories).
Development values (`provision.env`) use the bundled 1Password SDK and a read-only
service-account token (or the macOS desktop app).

```bash
npm install -g @magoz/provision
provision --help
```

Install the agent skill so coding agents know how to use the CLI (see [Agents](#agents)):

```bash
npx skills add magoz/provision
```

## Quick start

**Once per factory** (a set of provider accounts, see [Factories](#factories)):

```bash
provision config add --name acme      # guided: vault, item, service account, passphrase
# fill the item's fields in 1Password, then:
provision config add --name acme      # registers the factory once every field decodes
provision config verify acme
```

**Once per project** (the GitHub repository `acme/acme-app` exists and is checked out):

```bash
provision factory --checkout ~/src/acme-app --domain app.acme.com --dry-run   # plan
provision factory --checkout ~/src/acme-app --domain app.acme.com \
  --sender-name "Acme" --email-from noreply@acme.com                          # apply
```

**For every checkout or worktree:**

```bash
provision env --repo ~/src/acme-app --database
```

## Repository configuration

Repositories declare their needs in the root `package.json`. Everything is optional. A Vercel app:

```jsonc
{
  "provision": {
    "appDir": "apps/web", // monorepo app directory; default "."
    "platform": "vercel", // default: detected (see `provision env`)
    "setup": ["pnpm db:migrate"], // run by `provision env` after provisioning
    "teardown": ["pnpm env:local down"], // run by `provision retire` before it cleans up
    "factory": {
      "steps": ["vercel", "neon", "ai-gateway", "r2", "resend", "shared", "secrets"], // default: every Vercel step
      "neon": { "sandboxParent": "empty-baseline" }, // or "existing-branch"
      "sharedEnv": ["ACME_CLIENT_ID", "ACME_CLIENT_SECRET"] // from the factory item; default: none
    }
  }
}
```

A Cloudflare app (Alchemy or Wrangler):

```jsonc
{
  "provision": {
    "platform": "cloudflare", // needed only when Vercel evidence would win (see `provision env`)
    "env": "op://acme-dev/acme-app-dev", // development values from 1Password
    "setup": ["pnpm env:local"],
    "teardown": ["pnpm env:local down"],
    "factory": {
      "steps": ["neon", "resend", "secrets", "cloudflare-infra", "github"], // default: every Cloudflare step
      "infra": "pnpm cf:infra", // the cloudflare-infra step's command
      "github": { "requiredChecks": ["static", "test"] } // the checks main requires
    }
  }
}
```

Unknown keys are rejected, and so are the former `worktree.setup` and `provisionEnv` keys (the error
names their replacement). `factory.github.requiredChecks` (unique, non-empty names: the CI job
names) are the status checks the `github` step's ruleset requires on `main`; see [Cloudflare
apps](#cloudflare-apps). `factory.infra` (a non-empty shell command, Cloudflare apps only) is what
the `cloudflare-infra` step runs to deploy the app's own infrastructure (see [The `cloudflare-infra`
step](#the-cloudflare-infra-step)): declaring it puts the step among the default steps; a
`factory.steps` list with `cloudflare-infra` but no `infra` is rejected, and so is `infra` with a
`factory.steps` list that leaves the step out. `factory.sharedEnv` names the variables whose
production value is the same for every project of the factory, such as the credentials of an OAuth
app the operator shares across its products; the `shared` step copies each from the factory item
field labelled with its name (see [Shared values](#shared-values)). Names are upper case (`A-Z`,
`0-9`, `_`, starting with a letter) and unique; a `factory.steps` list that leaves out `shared` is
rejected, and so is a name another step writes (`ALLOW_E2E_DATABASE_RESET`, `SANDBOX_DB_*`,
`AI_GATEWAY_API_KEY`, `R2_*`, `QSTASH_*`, `RESEND_API_KEY`, `REPORT_RECEIVER_*`, `AUTH_EMAIL_FROM`,
the `github` step's `OP_SERVICE_ACCOUNT_TOKEN`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`) or
that the `neon` step owns (`DATABASE_URL*`, `BASELINE_DATABASE_URL`, `PG*`, `POSTGRES_*`). `setup`
and `teardown` commands run from the checkout root through `$SHELL -lc`; keep them idempotent
(migrations, not seeds), since `provision env` reruns setup on every run and `provision retire`
reruns teardown when it resumes. `env` names the 1Password item (`op://<vault>/<item>`, names or
IDs) whose fields `provision env` writes into `.env.local`; see [Development values from
1Password](#development-values-from-1password). A common setup migrates both databases while
ignoring any inherited `DATABASE_URL`:

```jsonc
"setup": [
  "env -u DATABASE_URL NODE_ENV=development pnpm db:migrate",
  "env -u DATABASE_URL NODE_ENV=test pnpm db:migrate"
]
```

## Factories

A **factory** is one set of operator accounts: a GitHub owner, a Vercel team, a Neon organization,
a Cloudflare account, an Upstash account, a Resend account, and optionally a report receiver and
values shared by all its projects. Its admin credentials live in **one 1Password item** (by
default `provision`, in vault `provision-<name>`). The CLI only records where that item is, in
`${XDG_CONFIG_HOME:-~/.config}/provision/config.json`.

A checkout picks its factory by GitHub owner: `acme/acme-app` uses the factory whose
`github.owner` is `acme` (or `--factory <name>`).

```bash
provision config add [--name acme] [--vault provision-acme] [--item provision] [--account <op-account>] [--yes]
provision config list [--json]
provision config verify [<name>] [--json]
provision config remove <name>
provision config op-token set|remove --factory <name>
provision config op-token status
```

### Set up a factory

```bash
provision config add --name acme
```

The first run walks you through everything:

1. signs you in to 1Password (the session lives only in this command and is signed out at the end);
2. creates the vault and an empty `provision` item with every field, if missing (`--yes` skips the
   confirmation);
3. creates a read-only service account `provision-acme` (`read_items` on that vault only) and stores
   its token, sealed with the **provision passphrase**. The first factory asks you to choose the
   passphrase; all factories share it;
4. lists the fields still empty.

Fill the fields in the 1Password app (see below), then run the same command again. Reruns only ask
for the passphrase, report each section, and register the factory once the item decodes:

```text
  github           ✓ complete
  vercel           ✓ complete
  neon             ✓ complete
  cloudflare       ✓ complete
  upstash          ✓ complete
  resend           ✓ complete
  report_receiver  empty: url, factory_key
status        added
factory       acme
```

### Item fields

Fields are `section.label` in the item. A section counts only when all of its required fields are
filled; `github` and `vercel` are required, the others enable the steps that use them. Any other
section holds [shared values](#shared-values).

| Section           | Fields                                                                                                               | Used by                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `github`          | `owner`                                                                                                              | factory selection, checks                                                                   |
| `vercel`          | `team_id` (`team_…`)                                                                                                 | every step                                                                                  |
| `neon`            | `api_key`, `org_id`                                                                                                  | `neon`                                                                                      |
| `cloudflare`      | `api_token`, `account_id`                                                                                            | `r2`; `github`, `cloudflare-infra` (`account_id`)                                           |
| `upstash`         | `email`, `api_key`                                                                                                   | `upstash`                                                                                   |
| `resend`          | `api_key`; optional `sending_domain`                                                                                 | `resend`, `secrets`                                                                         |
| `report_receiver` | `url`, `factory_key`                                                                                                 | `reports`                                                                                   |
| `deploy`          | `op_service_account_token`, `cloudflare_api_token`, `dev_vault`, `prod_vault`; optional `infra_cloudflare_api_token` | every step of a Cloudflare app, `github`; `cloudflare-infra` (`infra_cloudflare_api_token`) |
| any other         | one per shared variable (`ACME_…`)                                                                                   | `shared`                                                                                    |

Where to get each value:

- **`github.owner`**: the GitHub organization or user that owns the factory's repositories, e.g.
  `acme`.
- **`vercel.team_id`**: the team's immutable ID, not its slug: Vercel dashboard → team Settings →
  General → Team ID, or `vercel api /v2/teams`. It looks like `team_aBcDeFgH1234…`. Vercel calls use
  your own `vercel login`, which must be a member of that team.
- **`neon.api_key`, `neon.org_id`**: a **personal** API key (Neon Console → your account settings
  → API keys) of a member of the organization. Neon refuses organization API keys for creating
  project-scoped keys, which the `neon` step needs. `provision` passes `org_id` on every call, so
  it only works inside that organization, but the key itself reaches every organization the
  account belongs to: keep it behind the passphrase like the other admin keys. The organization ID
  (`org-…`) is on the organization's settings page.
- **`cloudflare.api_token`, `cloudflare.account_id`**: in the Cloudflare dashboard, enable R2
  (R2 Object Storage; the free tier is enough). Then Manage Account → Account API Tokens → Create
  Token → Custom token with exactly two permissions, **Account · Workers R2 Storage · Edit** and
  **Account · Account API Tokens · Edit**, scoped to this account. This must be an
  **account-owned** token, not a user token. The account ID is in the dashboard URL
  (`dash.cloudflare.com/<account_id>`).
  "Account API Tokens Edit" can mint tokens with any permission you hold on the account: treat
  this token as account-level access.
- **`upstash.email`, `upstash.api_key`**: your Upstash account email and a Management API key
  (Upstash Console → Account → Management API).
- **`resend.api_key`**: a **Full access** Resend API key (it creates the per-project sending keys).
  `sending_domain` is optional: when set, `AUTH_EMAIL_FROM` defaults to `noreply@<sending_domain>`.
- **`report_receiver.url`, `report_receiver.factory_key`**: an optional service that issues
  report tokens per project. Leave empty if you have none; the `reports` step is then skipped.
- **`deploy.*`** (Cloudflare apps; all four or none, no defaults): `dev_vault` and `prod_vault`
  are the vaults of the per-project development and production items (for example `acme-dev` and
  `acme-prod`, the same for every project). `op_service_account_token` is a read-only service
  account (`read_items` on `prod_vault` only) that Alchemy reads production values with in GitHub
  Actions; `cloudflare_api_token` is the Cloudflare token Alchemy deploys with, on the account
  `cloudflare.account_id`. The `github` step copies both into every Cloudflare app's GitHub
  `production` environment. They are deploy credentials, not the factory's own: the factory never
  uses them itself.
- **`deploy.infra_cloudflare_api_token`** (optional; a password field; needed only by the
  [`cloudflare-infra` step](#the-cloudflare-infra-step), so leave it empty when no app declares
  `provision.factory.infra`): the Cloudflare token an app's infrastructure command deploys with, on
  `cloudflare.account_id`. It creates R2 buckets and bucket-scoped API tokens, so it needs at least
  **Account · Workers R2 Storage · Edit** and **Account · Account API Tokens · Edit** (an
  account-owned token, like `cloudflare.api_token`), plus whatever else the app's stack declares.
  It may mint tokens: never reuse `cloudflare_api_token` here, which every app's CI holds (the step
  refuses the same value). It never leaves the operator's machine. `config verify` reports it as
  `optional, empty` while it is.

#### Shared values

Production values every project of the factory shares, for example the OAuth app the operator uses
for all its products, are fields too: one field per variable, **labelled with the variable's name**
and holding its production value, in any section but the provider ones above (or outside any
section). Name the sections as you like, for example one per service. `config add` creates none of
them, since you choose them: in the 1Password app, edit the item, add a section, and add the fields
(a password field keeps a value hidden in the app; `provision` treats every value as a secret
regardless). For example:

| Section        | Field label           | Value                        |
| -------------- | --------------------- | ---------------------------- |
| `acme_oauth`   | `ACME_CLIENT_ID`      | the OAuth app's client ID    |
| `acme_oauth`   | `ACME_CLIENT_SECRET`  | the OAuth app's secret       |
| `acme_billing` | `ACME_WEBHOOK_SECRET` | the billing webhook's secret |

1Password compares labels without case, and so does `provision`: `acme_client_id` is the value of
`ACME_CLIENT_ID`. A project gets only the variables its repository lists in
`provision.factory.sharedEnv`; the `shared` step reads no other field. Fields in a provider section
(`github`, `vercel`, `neon`, `cloudflare`, `upstash`, `resend`, `report_receiver`, `deploy`) are
never copied, whatever their label, so a provider or deploy credential cannot reach a project. A
label in more than one section is ambiguous: the step names the sections and writes nothing for
that variable until you keep one. `config add` and `config verify` report only the provider
sections.

### Passphrase and 1Password authentication

`provision` reads factory items with `op`, authenticated by the first of:

1. `OP_SERVICE_ACCOUNT_TOKEN` in the environment;
2. the factory's stored service-account token, sealed with the provision passphrase (scrypt +
   AES-256-GCM) and then encrypted with `systemd-creds --user` (TPM2-bound where available), at
   `~/.config/provision/op-service-account.<factory>.cred`;
3. the current `op` session (`eval "$(op signin)"`) or the desktop app integration.

With stored tokens, **the passphrase is the human approval**. Every command that reads a factory
item (`config add`, `config verify`, `factory`) asks for it once, on the controlling terminal. It is
never read from arguments, the environment, or stdin, and these commands refuse to run without a
terminal. An agent can prepare a command, but only you can run it. One approval covers the whole
run, and each run unseals only the selected factory's token.

**Cloudflare apps** get their values written into items in `deploy.dev_vault` and
`deploy.prod_vault` with the same credential, so it must also read and write items there. The
`cloudflare-infra` step hands that stored token to the app's infrastructure command, so the step
needs it (not `OP_SERVICE_ACCOUNT_TOKEN` from the environment, nor an `op` session).
`config add` creates a read-only account; for a factory with Cloudflare apps, create its service
account by hand instead and store it with `provision config op-token set --factory <name>`:

```bash
op service-account create provision-acme --vault provision-acme:read_items \
  --vault acme-dev:read_items,write_items --vault acme-prod:read_items,write_items
```

A credential that cannot write fails the step with `cannot create|write 1Password item …`, naming
the vault and this command.

Service accounts cannot read Private vaults or the account's default Shared vault, and their
permissions are fixed at creation. Tokens created without `--expires-in` never expire. To rotate,
create a new service account, store it with `provision config op-token set --factory <name>`
(reads stdin or a hidden prompt), and revoke the old one under Developer → Service accounts.
Revoke immediately if the host may be compromised.

## `provision factory`

```bash
provision factory [--checkout <repo>] [--domain <production-host>]
                  [--sender-name <name>] [--email-from <address>]
                  [--factory <name>]
                  [--only vercel,neon,ai-gateway,r2,upstash,resend,reports,shared,secrets,cloudflare-infra,domain,github]
                  [--on-existing ask|reuse|overwrite|abort] [--neon-parent-branch <id>]
                  [--secret NAME[=base64-<bytes>|hex-<bytes>|vapid]]... [--import-from vercel]
                  [--dry-run]
```

Creates what the repository declares (`provision.factory.steps`, else its platform's steps,
narrowed by `--only`) for the checkout's GitHub repository `<owner>/<repo>`. Resources are named
`<repo>` (Vercel project), `<repo>-dev` (pre-production), and `<repo>-prod` (production).

The platform is detected as for [`provision env`](#provision-env). A **Cloudflare app** runs
`neon`, `ai-gateway`, `upstash`, `resend`, `reports`, `shared`, `secrets`, `cloudflare-infra` (when
it declares `provision.factory.infra`), and `github`, and writes 1Password items instead of Vercel
(see [Cloudflare apps](#cloudflare-apps)); everything else, including a repository with no evidence
yet, is a **Vercel app** and runs every step but `cloudflare-infra` and `github`.
`--domain` is required only for `r2` and `domain`.

| Step               | Creates                                                                                                                                                                                 | Vercel env vars                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `vercel`           | project (Git link, Root Directory = `appDir`, functions and sandboxes in `fra1`), custom `test` environment, checkout link (`.vercel/project.json` only; `.vercel` must be git-ignored) | `ALLOW_E2E_DATABASE_RESET=1` (`test` only)                                                        |
| `neon`             | `<repo>-dev` (protected `baseline`) + project-scoped key; `<repo>-prod` (protected, 7-day history); Preview databases through Neon's Vercel integration (guided connect)                | `SANDBOX_DB_*` (Development); `DATABASE_URL(_UNPOOLED)` (Production, once connected)              |
| `ai-gateway`       | Vercel AI Gateway keys `<repo>` and `<repo>-dev` on the factory's team (spend billed per project)                                                                                       | `AI_GATEWAY_API_KEY`: `<repo>` in Production and Preview (Sensitive), `<repo>-dev` in Development |
| `r2`               | private `<repo>-dev`/`-prod` buckets with upload CORS, bucket-scoped tokens                                                                                                             | `R2_*`                                                                                            |
| `upstash`          | `<repo>-dev`/`-prod` teams                                                                                                                                                              | `QSTASH_*`, pasted by you (see [Manual follow-ups](#manual-follow-ups))                           |
| `resend`           | sending-only keys (any verified domain)                                                                                                                                                 | `RESEND_API_KEY`                                                                                  |
| `reports`          | report tokens from the factory's receiver                                                                                                                                               | `REPORT_RECEIVER_URL`, `REPORT_RECEIVER_TOKEN`                                                    |
| `shared`           | nothing: copies the factory item's values of the variables the repository lists in `sharedEnv`                                                                                          | those variables, Production only (Sensitive)                                                      |
| `secrets`          | the secrets named with `--secret` (generated, never shown)                                                                                                                              | those, plus `AUTH_EMAIL_FROM` when a sender is known                                              |
| `cloudflare-infra` | Cloudflare apps only: runs the app's `provision.factory.infra` command; see [The `cloudflare-infra` step](#the-cloudflare-infra-step)                                                   | —                                                                                                 |
| `domain`           | attaches `--domain` to the project                                                                                                                                                      | —                                                                                                 |
| `github`           | Cloudflare apps only: see [Cloudflare apps](#cloudflare-apps)                                                                                                                           | —                                                                                                 |

- **Regions.** Functions, sandboxes, and databases run in Frankfurt: the Vercel project's functions
  run only in `fra1` and its sandboxes start there (Vercel's default for both is `iad1`), and Neon
  projects are in `aws-eu-central-1`. R2 buckets take no location hint. A rerun that reuses an
  existing project (every `--on-existing` but `abort`) moves its functions and sandboxes to `fra1`,
  keeping its other sandbox failover regions. A deployment, Production or Preview, picks up a
  function region change only when it is redeployed.
- **Environments.** Pre-production values go to Development, Preview, and `test`; production values
  go to Production and are Sensitive. Each side gets its own keys and secrets.
- **AI Gateway** keys split by who spends instead: deployments (Production and Preview, Sensitive)
  on `<repo>`, local and agent runs on `<repo>-dev` (Development; plain encrypted, since
  Development cannot hold Sensitive values and `provision env` pulls it). `test` gets none:
  end-to-end suites should not call the paid Gateway. A key's value is readable only when it is
  created, so it goes straight to Vercel and is never printed. An `AI_GATEWAY_API_KEY` set while no
  key of that name exists counts as an existing key (`--on-existing`; only `overwrite` fills a
  partial one). Key names share the team's namespace: a repository named `<repo>-dev` on the same
  team would collide with this one's development key. Repositories that declare no
  `provision.factory.steps` get this step too; apps that do not use AI Gateway should list their
  steps.
- **Shared values.** The `shared` step writes each variable in `provision.factory.sharedEnv` with
  its value from the factory item ([Shared values](#shared-values)) to Production only, as
  Sensitive (a Cloudflare app: to its production item, concealed). They are production credentials
  shared by the factory's products; Development, Preview, and `test` are left alone, since
  pre-production uses its own settings (for example a separate OAuth app with local callback
  URLs): add those with `vercel env add` (a Cloudflare app: to its development item). A variable
  the item lacks, or labels in more than one section, does not fail the run: it prints a `manual:`
  line, and the other variables are still written. An existing production value follows
  `--on-existing` like a generated secret (`reuse` keeps it, `overwrite` replaces it with the
  factory's). A repository without `sharedEnv` skips the step.
- **`--domain`** is the production host (Vercel apps). The `r2` step allows browser uploads to the
  production bucket only from `https://<domain>`; the development bucket accepts any origin.
- **`--email-from`** sets `AUTH_EMAIL_FROM` (`"<sender-name> <address>"`), defaulting to
  `noreply@<resend.sending_domain>`. The address's domain must be verified in the factory's Resend
  account. Without either, `AUTH_EMAIL_FROM` is not written.
- **`--secret`** (repeatable) names a secret the repository's code reads; nothing is generated
  that isn't asked for. `NAME` alone is 32 random bytes in base64; `NAME=hex-32` is hex;
  `NAME=vapid` is a web-push pair written as `NAME_PUBLIC_KEY` (plain) and `NAME_PRIVATE_KEY`.
  Pre-production and production get separate values. A secret already in Vercel, even in only
  part of an environment group, is replaced only when `--on-existing` says so.
- **Which flags.** The repository's code decides: the variables it reads (`.env.example`, its
  config reads) minus what `vercel env ls` already lists. Provider keys come from their steps
  (`--only`), generated secrets from `--secret`; third-party keys and plain settings are added
  with `vercel env add`. The [agent skill](#agents) does this and prepares the command.
- **R2 uploads** allow the headers a signed upload binds: `content-type` and `if-none-match`.
- **Order.** `vercel` runs first; the other steps then run concurrently. Each step prints one block
  when it finishes, and a failing step lets the others finish before the run fails.
  `cloudflare-infra` runs alone, with its output streamed as it comes: it starts once the steps
  before it have finished, so the items they create exist and none of them writes an item while
  its command may, and `github` starts after it. If one of those steps failed, it is skipped (and
  fails, naming the step).
- **Locks.** A run that changes anything (not a dry run) holds two locks from before its first read
  until its last write, rotations included: the checkout's lock (the one `provision env` and
  `retire` use; see [Stale lock](#provision-retire)) and a lock for the GitHub repository, under
  `${XDG_CONFIG_HOME:-~/.config}/provision/factory-locks/<owner>/<repo>.lock`, shared by every
  checkout and clone of it on this machine (its items, provider keys, and GitHub settings are per
  repository). Either lock held, the run refuses with the same holder and stale-lock rules as
  `provision env`. Vercel apps take them too.
- **Overlaps.** Before anything is read, a run where two producers would write the same variable
  to the same place (for example `--secret RESEND_API_KEY` with the `resend` step, `--secret
  DATABASE_URL` with `neon`, or `--secret AUTH_EMAIL_FROM` with a sender) is refused. A `--secret`
  that writes a `sharedEnv` name is refused even when `--only` leaves `shared` out.

### Cloudflare apps

Alchemy deploys a Cloudflare app from GitHub Actions on every push to `main`, and owns everything on
Cloudflare (Workers, Durable Objects, Hyperdrive, R2, domains): the factory creates no Cloudflare
resource itself (the [`cloudflare-infra` step](#the-cloudflare-infra-step) runs the app's own
command for those) and no Vercel project (only AI Gateway keys on the factory's Vercel team), so
`vercel`, `r2` (apps use Alchemy's R2 binding), and `domain` fail, requested with `--only` or
declared in `provision.factory.steps`. Values go to two 1Password Server items, one field per
variable (the field title is the name; concealed for secrets, text for plain values):

- **`<deploy.dev_vault>/<repo>-dev`**: what [`provision env`](#development-values-from-1password)
  writes into `.env.local`. The repository's `provision.env` must be `op://<dev_vault>/<repo>-dev`;
  otherwise the run ends with a `manual:` line saying so;
- **`<deploy.prod_vault>/<repo>-prod`**: what Alchemy reads at deploy, with the read-only
  `deploy.op_service_account_token`.

A missing item is created; fields are added or updated, never deleted, and everything else in the
item (other fields and their sections, built-in fields, files, URLs, tags) stays as it is. Each
existing field follows `--on-existing` like a Vercel variable (`reuse` keeps it, `overwrite`
replaces it, `ask` prompts, `abort` fails); a value set by hand while the provider has no key of
that name counts as existing too. A field of a type `provision env` does not read (not text or
concealed), or several fields of one name, is never written or retyped: the run prints a `manual:`
line instead. Built-in fields (username, password, notes) are not variables.

A secret never goes into an existing text field: the field is left as it is, with a `manual:` line
to make it concealed (`provision` never retypes a field).

Writes use the factory's own 1Password credential, which needs write access to both vaults (see
[Passphrase and 1Password authentication](#passphrase-and-1password-authentication)). The item JSON
never goes into `op`'s arguments: it is written to a private temporary file (a fresh directory
under the OS temporary directory, mode `0700`; the file `0600`) passed as `--template <file>` to
`op item edit` and `op item create`, and both are removed when `op` returns, whatever happened (if
removing them fails, the run says so in a `manual:` line naming the directory to remove; the write
itself still counts). Not stdin: `op` 2.39 ignores JSON piped to `op item edit` from a program like
`provision` (it exits 0 and changes nothing), and `/dev/stdin` cannot be opened for such a pipe on
Linux. One run writes one item at a time, reading it fresh first.

After every write the item is read back (compared in memory, never printed), and two questions are
kept apart:

- **Verified delivery**, after `op` reported the write as done: each value is in its own field,
  once, with the type it must have (concealed for secrets). Anything less is an uncertain write.
- **Value present**, after `op` failed (a non-zero exit, or a run whose outcome is lost: a timeout,
  a broken stream), since `op` may have committed first: a new value found anywhere in the item (any
  field, any type, a duplicate) means the write may have landed, so it is uncertain. Only when the
  item clearly holds none of the new values (or `op` is not installed) is the write refused, and a
  key created for it revoked.

An **uncertain** write (also: a read-back that fails) may have left the new values or the old ones:
the step fails, keeps both the new key and the previous one (on a rotation), and names both (never
their values) in `manual:` lines for you to delete the one the item does not hold.

`op`'s own output is never shown, not even in part: it may echo values. Failures give the exit
status and fixed text for the `op` errors `provision` recognises: a permission refusal
(`(101) You do not have permission`: the credential cannot write to that vault), `Couldn't update
the item.`, an item or vault that does not exist or is not visible, and `op` not signed in or its
session or token invalid or expired. Anything else gets a generic diagnosis. Each says what the
credential needs.

| Step               | Creates                                                                                    | Development item (`<repo>-dev`)                  | Production item (`<repo>-prod`)                                         |
| ------------------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------ | ----------------------------------------------------------------------- |
| `neon`             | `<repo>-dev` (protected `baseline`), `<repo>-prod` (protected `production`, 7-day history) | `BASELINE_DATABASE_URL`: `baseline`'s direct URL | `DATABASE_URL`: `production`'s direct URL (Hyperdrive pools; no pooler) |
| `ai-gateway`       | Vercel AI Gateway keys `<repo>` and `<repo>-dev` on the factory's team                     | `AI_GATEWAY_API_KEY` (`<repo>-dev`)              | `AI_GATEWAY_API_KEY` (`<repo>`)                                         |
| `upstash`          | `<repo>-dev`/`-prod` teams                                                                 | `QSTASH_*`, pasted by you                        | `QSTASH_*`, pasted by you                                               |
| `resend`           | sending-only key `<repo>-prod` (local development sends no email)                          | —                                                | `RESEND_API_KEY`                                                        |
| `reports`          | report tokens                                                                              | `REPORT_RECEIVER_*`                              | `REPORT_RECEIVER_*`                                                     |
| `shared`           | nothing: copies the factory item's `sharedEnv` values                                      | —                                                | those variables (concealed)                                             |
| `secrets`          | the `--secret` values, separate per item                                                   | those                                            | those, plus `AUTH_EMAIL_FROM` (text)                                    |
| `cloudflare-infra` | whatever the app's own stack declares (for example R2 buckets and bucket-scoped tokens)    | what its command writes                          | what its command writes                                                 |
| `github`           | see below                                                                                  | —                                                | —                                                                       |

Database URLs are the branch owner role's direct (non-pooler) connection strings; there is no
sandbox key, `DATABASE_URL_UNPOOLED`, or Neon Vercel integration for Cloudflare apps. The branches
are found by name (`production` in `<repo>-prod`, `baseline` in `<repo>-dev`), never as "the
default branch": a missing or ambiguous one fails before anything is written (a `<repo>-dev` whose
default branch has another name gets it renamed to `baseline`, as for Vercel apps).

`QSTASH_*` go to an item all four or none (one team's `.env` block): an item with only some of them
is left untouched on `reuse`, with a `manual:` line naming the missing ones; `overwrite` replaces
all four from a fresh paste.

`AUTH_EMAIL_FROM` is composed and its domain checked only when it will be written: a value the item
keeps needs no Resend domain. When it will be written, the check runs before the step writes any
secret, so a failing sender changes nothing. `resend.sending_domain` must be a bare domain
(`mail.acme.com`), never an address or a sender: another value fails only a run that composes the
sender (other runs proceed), and `config verify` reports it as a warning (exit 1).

The **`github`** step uses your authenticated `gh` CLI (it needs admin access to the repository)
and never touches workflow files:

1. the GitHub environment `production`, **verified deployable from `main` only**: custom deployment
   branch policies that are exactly one, `main` of type `branch` (not protected branches, not any
   branch, no other branch or tag pattern, no policy GitHub returns without a type). A new
   environment is created that way. An existing one that is not: on `reuse` it is left alone; on
   `overwrite` it is switched to selected branches with `main` (its policies listed again first; a
   `main` that already exists counts as done), keeping its required reviewers (and self-review
   prevention), wait timer, and admin bypass exactly, then read again and its branches reported.
   Other branch or tag policies are never removed automatically, and an environment whose
   protection cannot be sent back exactly (a custom deployment protection rule, a reviewer rule
   that comes back without its reviewers, a missing rule list or admin-bypass setting) is never
   updated: no protection is ever synthesized. Admin bypass is kept as it is: when it is on,
   repository admins can still deploy past the main-only policy;
2. its secrets `OP_SERVICE_ACCOUNT_TOKEN` and `CLOUDFLARE_API_TOKEN` (from the `deploy` section) and
   `CLOUDFLARE_ACCOUNT_ID` (`cloudflare.account_id`), the same for every app, passed to
   `gh secret set` through stdin, **only once the environment is verified main-only**; otherwise
   they are withheld with a `manual:` line naming what to change. GitHub never returns a secret's
   value: an existing secret follows `--on-existing` (`reuse` keeps it, `overwrite` sets it
   again). A failure never repeats `gh`'s output;
3. a repository ruleset `main` targeting `refs/heads/main`: pull requests required (no approvals),
   the status checks in `provision.factory.github.requiredChecks` required and up to date, no force
   pushes or deletion, no bypass. An existing ruleset `main` is reused when it covers `main` (an
   include such as `refs/heads/main`, `~ALL`, a matching pattern, or `~DEFAULT_BRANCH` when `main`
   is the default) with no exclude that matches it, and protects at least that much (more approvals
   or checks are fine). One that protects less is a `manual:` line on `reuse`; on `overwrite` it is
   rebuilt from itself: its other rules and stronger settings stay (approvals, other pull request
   parameters, extra checks: the union), checks become strict, enforcement active, bypass actors
   removed, `main` included and no longer excluded. Without `requiredChecks` it requires pull
   requests only and prints a `manual:` line. Where GitHub refuses rulesets (for example a
   private repository on a plan without them, HTTP 403), it prints a `manual:` line with what to
   set by hand instead of failing. It fails closed on what it cannot evaluate with certainty: a
   ruleset `main` that targets tags or pushes is a naming conflict, and one using a ref pattern
   other than an exact ref, `~ALL`, `~DEFAULT_BRANCH`, or a literal prefix with one trailing `*`
   or `**` (for example `refs/heads/**/main`) is neither reused nor rebuilt: both are `manual:`
   lines. Errors from these calls (environments, branch policies, rulesets; no secret in them)
   include GitHub's message, so a 422 says what it refused.

#### The `cloudflare-infra` step

Some Cloudflare resources are the app's own infrastructure rather than its deploy: R2 buckets and
bucket-scoped R2 API tokens, for example, whose keys the app reads at runtime. The app's repository
owns them in its own stack (an Alchemy "infra" stack) behind one idempotent command, declared as
`provision.factory.infra` (for example `"pnpm cf:infra"`). The `cloudflare-infra` step runs it
unattended, so `provision factory` provisions the whole product. Apps that declare
`factory.infra` need `provision` 0.13.0 or later: older versions reject the unknown key (in
`provision env` too).

**Trust.** The factory's service-account token handed to the command can read the factory vault
(its admin keys) and write every product's items, so declare `infra` only in repositories you
trust with the factory's admin keys.

- **How.** `/bin/sh -c '<infra>'` from the checkout root (`--checkout`), never your login shell,
  whose profile could set the variables below back. Its stdin is closed and its output streams to
  the terminal under `[cloudflare-infra]`. `--dry-run` runs `<infra> --dry-run`: ` --dry-run` is
  appended as the last argument, so the command plans instead of deploying. That is why `infra` must
  be one simple command: `;`, `&`, `|`, `#`, backticks, `$(`, `<`, `>`, and line breaks are rejected
  in `package.json`. A non-zero exit fails the step (`… exited with N`, its output above); the other
  steps keep their results, and `--only cloudflare-infra` reruns it.
- **Environment.** Yours, without any `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
  `CLOUDFLARE_API_KEY`, `CLOUDFLARE_EMAIL`, `CLOUDFLARE_ACCOUNT_EMAIL`, `CF_API_TOKEN`,
  `OP_SERVICE_ACCOUNT_TOKEN`, `OP_CONNECT_HOST`, `OP_CONNECT_TOKEN`, or `ALCHEMY_PROFILE` it holds,
  then: `CLOUDFLARE_API_TOKEN` from `deploy.infra_cloudflare_api_token`, `CLOUDFLARE_ACCOUNT_ID`
  from `cloudflare.account_id`, and `OP_SERVICE_ACCOUNT_TOKEN`, the factory's stored
  service-account token (the one that writes the delivery items), so the command can write the
  keys it mints into `<repo>-dev` and `<repo>-prod` itself. These values go to the command only:
  never into its arguments, never printed.
- **Refused before any step runs** (checked up front whenever the step is selected, so the steps
  before it never change anything only for it to refuse), with what to fix: no `cloudflare`
  section, no `deploy.infra_cloudflare_api_token` (or the deploy token in its place, which
  `config verify` also warns about), a run that does not use the factory's stored token (an
  exported `OP_SERVICE_ACCOUNT_TOKEN`, or an `op` session), a checkout without `node_modules`, or
  `NODE_DEBUG` selecting `child_process` (`child_process`, `*`, `child*`, in any case or list),
  whose debug log would print the command's environment. The step installs nothing: run
  `provision env --repo <checkout>` (or the package manager's install) first.
- **Refused right before it runs** (not in a dry run, which plans without them): a development or
  production item that does not exist yet. The steps before it create them; run the full
  `provision factory` first.
- **What it writes** is the app's business: `provision` does not know the names, so its overlap
  check does not cover them, and the step leaves no `next:` line. Refresh a checkout's `.env.local`
  with `provision env` if the command changed the development item.

```bash
provision factory --checkout ~/src/acme-edge --sender-name Acme --email-from noreply@acme.com \
  --secret BETTER_AUTH_SECRET --dry-run
```

```text
provision factory: acme/acme-edge with factory acme (dry run: nothing is changed)
  platform: cloudflare (alchemy.run.ts); values go to 1Password item acme-dev/acme-edge-dev and 1Password item acme-prod/acme-edge-prod
  steps: neon, ai-gateway, upstash, resend, reports, secrets, github

[neon]
  exists: Neon project acme-edge-dev (on-existing=ask)
  exists: BASELINE_DATABASE_URL (1Password item acme-dev/acme-edge-dev) (on-existing=ask)
  exists: Neon project acme-edge-prod (on-existing=ask)
  would write DATABASE_URL to 1Password item acme-prod/acme-edge-prod
```

### Moving from Vercel to Cloudflare (`--import-from vercel`)

A live app keeps its values when it moves: `--import-from vercel` (Cloudflare apps only) first
reads the Vercel project `<repo>` on the factory's team (refusing, before any write, one whose Git
link is not this repository or cannot be read) and copies its **Production** variables into
the production item and its **Development** variables into the development item, one field per
variable (plain values as text, the others concealed), before any step runs. Values are decrypted
through the Vercel API and written through a private `--template` file (see
[Cloudflare apps](#cloudflare-apps)); output names variables only. Each field the
item already has follows `--on-existing`; a dry run reads no value and lists the names it would
write.

- **Sensitive** variables cannot be read back from Vercel (neither the API nor `vercel env pull`
  returns them). Each one the item lacks is a `manual:` line (`copy <NAME> into <vault>/<item> by
  hand`); one the item already has is kept. Production values a Vercel factory run wrote are
  Sensitive, so expect these lines for a factory-made app.
- **Not imported** (each listed by name with its reason, never dropped silently): `VERCEL_*`
  (system variables); database variables (`DATABASE_URL*`, `BASELINE_DATABASE_URL`, `PG*`,
  `POSTGRES_*`, `SANDBOX_DB_*`), owned by the `neon` step, which writes the Cloudflare app's own
  direct URLs; `ALLOW_E2E_DATABASE_RESET`;
  variables only in Preview or custom environments such as `test` (Cloudflare apps have no
  previews); values that are empty in Vercel. Everything else is imported, integration variables
  included.
- **The steps keep what the import decided.** A variable imported (or kept) in this run is never
  generated, replaced, or rotated by a step, whatever `--on-existing` says, so `--secret BETTER_AUTH_SECRET`
  keeps the live value. A variable Vercel could not return is never generated or rotated in this
  run: `secrets` and `shared` skip it, and `resend`, `reports`, and `ai-gateway` leave the key
  alone (a shared value is Sensitive in Vercel when a factory run wrote it: rerun `--only shared`
  without `--import-from` to copy it from the factory item instead of by hand). Half of
  a set imported (a VAPID pair, a report URL without its token, some `QSTASH_*`) is a `manual:` line
  naming the rest, never completed with generated values. Rerun without `--import-from` once the
  values are copied, or to rotate a key on purpose.

```bash
provision factory --checkout ~/src/acme-app --import-from vercel \
  --secret BETTER_AUTH_SECRET --secret VAPID=vapid --on-existing reuse --dry-run
```

### First run on a project

```bash
# 1. Plan: reads every provider, changes nothing
provision factory --checkout ~/src/acme-app --domain app.acme.com \
  --sender-name Acme --email-from noreply@acme.com \
  --secret BETTER_AUTH_SECRET --secret CRON_SECRET=hex-32 --dry-run

# 2. Apply
provision factory --checkout ~/src/acme-app --domain app.acme.com \
  --sender-name Acme --email-from noreply@acme.com \
  --secret BETTER_AUTH_SECRET --secret CRON_SECRET=hex-32

# 3. Rerun: should only report "reusing"
provision factory --checkout ~/src/acme-app --domain app.acme.com \
  --sender-name Acme --email-from noreply@acme.com --on-existing reuse
```

Reading the output: `would …` is a dry-run plan; `exists:` and `reusing …` mean nothing changed;
`skipped:` means the factory lacks that provider (for `shared`: the repository declares no
`sharedEnv`); `manual:` is a follow-up you do by hand. A final
`next:` appears only when the run wrote Development or `test` variables (a Cloudflare app's
development item): `provision env --database` after a new sandbox profile, otherwise an env-file
refresh (`--skip-install --skip-setup`).

```text
[neon]
  create Neon project acme-app-dev with protected branch baseline
  create Neon key acme-app-dev-sandbox-branch-manager
  write SANDBOX_DB_NEON_API_KEY, SANDBOX_DB_NEON_PROJECT_ID, SANDBOX_DB_PARENT_BRANCH_ID to Vercel (Development)
  remove the Neon integration's DATABASE_URL, DATABASE_URL_UNPOOLED (production, development) from Vercel
  create Neon project acme-app-prod with protected branch production
  write DATABASE_URL, DATABASE_URL_UNPOOLED to Vercel (Production)
  manual: check the first Preview deployment: it should create branch preview/<git-branch> in acme-app-dev, and its build should run the migrations
```

### Existing resources

`--on-existing` decides what happens when something already exists (default `ask`, which prompts):

| Policy      | Data (projects, buckets, teams) | Keys                                              | Generated secrets                                     |
| ----------- | ------------------------------- | ------------------------------------------------- | ----------------------------------------------------- |
| `reuse`     | reused                          | reused                                            | reused                                                |
| `overwrite` | reused (never replaced)         | rotated: new key, Vercel updated, old key deleted | regenerated (invalidates sessions and encrypted data) |
| `abort`     | run fails                       | run fails                                         | run fails                                             |

Plain settings (`AUTH_EMAIL_FROM`) and shared values behave like generated secrets: `reuse` keeps
the existing value, `overwrite` replaces it with the one `provision` has, and `abort` fails.

Under every policy but `abort`, a reused Vercel project's Root Directory and regions are still
corrected to what the repository and `provision` expect.

`provision` never deletes data. A key whose value is missing from Vercel cannot be reused; rerun
with `--on-existing overwrite --only <step>` to rotate it. A key that already exists by name is never
created twice; rotation creates the replacement under the same name, writes Vercel, then deletes the
old key by id.

```bash
provision factory --checkout ~/src/acme-app --domain app.acme.com --only resend --on-existing overwrite
provision factory --checkout ~/src/acme-app --domain app.acme.com --only reports   # after adding a receiver
```

### Manual follow-ups

- **QStash.** A team's QStash credentials can only be read from inside that team, so the
  `upstash` step creates the teams and then asks you to paste each team's `.env` block
  (`QSTASH_URL`, `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY`) from the
  [Upstash console](https://console.upstash.com/qstash): switch to the team, choose the EU region,
  and copy the block from Quickstart. Input is hidden; each recognized line is confirmed by name. It writes them to Vercel like every other key: `<repo>-dev` to
  Development, Preview, and `test`; `<repo>-prod` to Production, Sensitive (a Cloudflare app: to
  its development and production items). Press Enter on an
  empty line to skip; without a terminal, or when skipped, it prints a `manual:` line instead.
  Runs ask only while Vercel is missing them:

  ```bash
  provision factory --checkout ~/src/acme-app --domain app.acme.com --only upstash --on-existing reuse
  ```

  ```text
  QStash for acme-app-dev → Vercel (Development, Preview, test)
    1. Open https://console.upstash.com/qstash and switch to team acme-app-dev
       (team menu, top left), EU region (eu-central-1).
    2. In Quickstart, copy the .env block (all 4 lines) and paste it here, then Enter.
    Press Enter on an empty line to skip and copy them by hand later.
  QStash .env:
    ✓ QSTASH_URL
    ✓ QSTASH_TOKEN
    ✓ QSTASH_CURRENT_SIGNING_KEY
    ✓ QSTASH_NEXT_SIGNING_KEY
  ```

- **Preview databases.** Each Preview branch gets its own database from Neon's Vercel integration
  (Neon-managed, connected to `<repo>-dev`): a branch `preview/<git-branch>` copied from
  `baseline`, handed to the branch's deployments before they build. Only an integration can do
  that, so you connect it once per project, in two places: Vercel gives the integration access to
  the project (listed, or "All projects", which alone connects nothing), and in Neon you connect
  `<repo>-dev` to the project. Until both are done the `neon` step guides you in one run:
  1. Production or Development `DATABASE_URL*`, `PG*`, or `POSTGRES_*` variables make the
     integration refuse to connect. Once you agree, the step removes them (Production gets
     `<repo>-prod` back afterwards; running deployments keep theirs). It never touches a variable
     that also serves Preview or `test`; it asks you to take Production and Development off it.
  2. It shows the Neon console step with the names to pick (Vercel project, database, role) and
     waits. Turn on **Create a branch for your development environment**: its `vercel-dev` branch
     is how later runs know `<repo>-dev` is connected.
  3. Once you confirm, it checks what the connection left and says what is missing: nothing (not
     connected yet); the integration's variables but no `vercel-dev` (the option was off:
     disconnect and connect again with it on); or `vercel-dev` but no variables (the attempt
     failed: it offers to delete that branch, a fresh copy of `baseline` with no app data, before
     you retry).
  4. Connected: it removes the variables the integration wrote for Production and Development,
     writes `<repo>-prod` to Production, and prints a check: the first Preview deployment should
     create `preview/<git-branch>` in `<repo>-dev`, and its build should run the migrations.

  Production's `DATABASE_URL` is never written before the connection exists. Without a terminal,
  or when you decline the removal, the step removes nothing, prints the steps as `manual:` lines
  with the rerun command, and holds Production back. Declining after the removal leaves
  Production without a `DATABASE_URL` until a rerun connects (the `manual:` lines say so). A
  connection made without the development-branch option is treated like step 3: the step
  removes the integration's variables and asks you to connect again. Neither Neon's nor Vercel's API reports which Vercel
  project a Neon project is connected to, so the step reads what connecting leaves: the
  integration's variables, `vercel-dev`, or `preview/*` branches in `<repo>-dev`. A `vercel-dev`
  left by a failed attempt made outside `provision` therefore reads as connected; delete it in
  Neon before rerunning. Rerun `--only neon` after changing the integration's settings or rotating
  `<repo>-dev`'s role password, which makes Neon write its variables again. Apps should migrate in
  every build that has a database, previews included. Keep `vercel-dev` once connected.

- **Shared values.** A variable listed in `sharedEnv` that the factory item lacks prints
  `manual: add a field labelled <NAME> (any section but a provider's) to factory <factory>'s
  1Password item, then rerun --only shared`; one labelled in several sections prints
  `manual: <NAME> labels more than one field of factory <factory>'s 1Password item (sections …);
  keep one, then rerun --only shared`. Fix the item (see [Shared values](#shared-values)), then:

  ```bash
  provision factory --checkout ~/src/acme-app --only shared --on-existing reuse
  ```

- **Branch name.** A reused `<repo>-dev` project whose default branch has another name (Neon's
  default is `production`) gets it renamed to `baseline`; its id and data are unchanged.
- **DNS.** If the domain is not yet pointed at Vercel, add the record shown under the project's
  Domains settings at your DNS provider.

## `provision env`

```bash
provision env [--repo <checkout>] [--app-dir <dir>] [--source <linked-checkout>]
              [--vercel-project <name>] [--database] [--label <l>] [--ttl 7d]
              [--test-environment test] [--env-conflict overwrite|preserve|ask|error]
              [--skip-install] [--skip-vercel] [--skip-setup] [--non-interactive]
provision env --check-vercel-link [--repo <checkout>] [--source <linked-checkout>]
```

```bash
provision env --database                                  # current checkout, own databases
provision env --repo ../acme-app-feature --source ../acme-app --database   # new worktree
provision env --env-conflict preserve --skip-install      # keep local env edits
```

Under a per-checkout lock, it:

1. validates the checkout, app directory, and env paths (ignored, untracked, not symlinks);
2. resolves existing env files (`--env-conflict`; default: refresh from Vercel);
3. installs dependencies from the root lockfile (pnpm, bun, npm, or yarn; frozen). Its lifecycle
   scripts run repository code, so right after it, before any Vercel link, pull, env-file read, or
   lease (whenever the run touches env files or leases, `--env-conflict preserve` and `--database`
   without a pull included), it checks that the checkout root and app directory still resolve to
   the canonical paths pinned in step 1 and that `.env.local` and `.env.test` are still reached
   without symlinks, untracked, and git-ignored; otherwise it fails before changing anything;
4. reuses or creates the app's Vercel link (existing link, `--source`, `--vercel-project`, or the
   single project shared by linked sibling worktrees; `--vercel-project` must name a project in the
   Vercel CLI's current scope). Links are written as `.vercel/project.json`
   directly, never with `vercel link`, which would also pull `.env.local` and append `.env*` to
   `.gitignore`;
5. pulls Vercel Development into `.env.local` and `test` into `.env.test` (mode `0600`), dropping
   deployment-only metadata, `ALLOW_E2E_DATABASE_RESET` from `.env.local`, and, with `--database`,
   Vercel's database URLs. Right before publishing them it runs the step 3 check again (the root
   and app directory still resolve to the paths pinned in step 1; both files still reached without
   symlinks, untracked, and git-ignored);
6. with `--database`, creates the `default` and `test` database leases (see `provision db`);
7. with `provision.env`, writes the 1Password item's development values into `.env.local` (see
   [Development values from 1Password](#development-values-from-1password));
8. runs `package.json` `provision.setup` (skipped with `--skip-setup`), still holding the lock, so
   `provision retire` cannot clean the checkout up while setup creates resources. A setup command
   must not run `provision env` or `provision retire` on its own checkout: the lock refuses it. It
   may run `provision db create`, which joins this `env` run instead of taking the lock (the run is
   alive on this host and an ancestor of the command; when the command's ancestry cannot be read,
   the refusal says so); `env` waits for such a `db create` to finish (at most 10 minutes, see
   [Stale lock](#provision-retire)) before it releases the lock, so `retire` never overlaps it.

A failure in steps 1–6 rolls back what the run created (leases, env files, a new Vercel link). A
failure in steps 7–8 keeps them, since they are valid; fix the cause and rerun to resume. For a Vercel
app, a missing or ambiguous link prints `{"status":"vercel_link_required","directory":…,"reason":…}` on stderr
and exits 3; rerun with `--source` or `--vercel-project`. `--check-vercel-link` validates an
existing link without the checkout lock (so it works while `env` runs); only reusing a sibling's
link, which writes `.vercel/project.json`, takes the lock and checks again inside it.

**Platforms.** `provision env` classifies the selected app from local evidence, in this order,
and prints the result (`platform:` in its summary):

1. `package.json` `provision.platform` (`"vercel"` or `"cloudflare"`), when declared;
2. **`vercel`** when `package.json` declares `provision.appDir` or `provision.factory` (unless it
   declares `factory.github`, `factory.infra`, or the `github` or `cloudflare-infra` step, which are
   for Cloudflare apps), `--app-dir` or `--vercel-project` is given, the app directory has a
   committed `vercel.json`, or a Vercel link (the app's `.vercel/project.json` or a root
   `.vercel/repo.json`) exists in this checkout, `--source`, or any worktree of the repository;
3. **`cloudflare`** when the app directory has a marker file (a regular file, not a directory or
   dangling link): `alchemy.run.ts` (`.mts`, `.js`) or `wrangler.toml` (`.json`, `.jsonc`).
   Dependencies are not evidence;
4. **`none`** otherwise (a library or tool).

An untracked `vercel.json` still counts as Vercel evidence, but not against a Cloudflare marker.
Otherwise Vercel evidence wins over Cloudflare evidence, so an app migrating from Vercel to Cloudflare stays
a Vercel app until its link and declarations go, or until it declares `"platform": "cloudflare"`.
With both and no `platform`, `env` prints a notice on stderr naming both and suggesting
`"platform"`.
A Cloudflare monorepo app that declares `provision.appDir` must also declare
`"platform": "cloudflare"`, since `appDir` alone declares a Vercel app.

**Cloudflare apps.** Deployed stages read their secrets at deploy or dev time (for example
Alchemy reading 1Password), and the repository's own `provision.setup` creates its local databases
(for example a Docker PostgreSQL per checkout). So `env` installs dependencies (a lockfile is
required), writes the development values of `provision.env` when declared, and runs
`provision.setup`. It never links or pulls Vercel, and ignores `--database` with an informational
line (exit 0; with `--skip-vercel` the run is install-only and the line says so);
`--check-vercel-link` exits 0. Label
what setup creates per checkout (containers, named volumes) with
`dev.checkout=<absolute canonical checkout path>` so [`provision retire`](#provision-retire)
removes it.

**Checkouts that are not apps.** For `none` there is nothing to link, pull from Vercel, or allocate:
`env` warns, skips steps 4–6 and their path checks, skips the install when there is no lockfile,
and still writes the values of `provision.env` (when declared) and runs `provision.setup`; `--check-vercel-link` exits 0. A Vercel app with none of the Vercel
evidence (no `vercel.json`, never linked on this machine) is treated the same way; declare
`provision.appDir` (`"."` for a single app) or `"platform": "vercel"` to make its link required.

**Adding a variable.** Vercel is the source of truth: each run rewrites the env files from it, so
add new variables to the Vercel project and pull again rather than editing `.env.local`:

```bash
vercel env add SOME_API_KEY development           # prompts for the value
vercel env add SOME_FLAG test --value on --yes     # the custom e2e environment
provision env --skip-install --skip-setup          # refresh .env.local and .env.test
```

## `provision retire`

```bash
provision retire --repo <absolute-worktree-path> [--skip-teardown] [--non-interactive] [--json]
```

Run it before deleting a linked worktree; it is the reverse of `provision env` for every platform.
Under the same per-checkout lock as `env` (and a standalone `provision db create`), in this order:

0. reads the checkout's lease records strictly (an unreadable record, or one whose file name does
   not match the worktree and lease it names, could be this checkout's: it refuses with
   `lease-records`; a record whose entry is deleted while it reads is skipped, but a dangling
   symlink in its place is not) and resolves the Neon profile that releases each lease: from its
   `.env.local`; else the profile an earlier run saved from it; else global auth, read only then,
   so global credentials (such as the macOS keychain) are never touched when a local or saved
   profile suffices (refuses with `lease-config` otherwise). Profiles read from `.env.local` are
   saved, mode `0600`, in the checkout's Git directory
   (`git rev-parse --git-path provision-retire.json`, outside the working tree), so a rerun can
   still release the leases after teardown removed `.env.local`; the file is deleted only once
   every lease is confirmed released, or when no lease is recorded (with any temporary copy an
   interrupted write left next to it);

1. runs `package.json` `provision.teardown` from the checkout root (through `$SHELL -lc`, like
   setup). It runs first, while everything still exists, so the repository can stop its own
   processes and services cleanly (a dev server, `docker compose down`) before anything is
   removed from under them. `--skip-teardown` skips it (an escape hatch for a broken teardown;
   reported as `skipped`), while steps 2 and 3 still run;
2. removes Docker containers (`docker rm --force --volumes`) and then named volumes
   (`docker volume rm`) labelled `dev.checkout=<checkout>`, one by one, so the report lists
   exactly what was removed. The label value must equal the checkout path exactly: a parent,
   sibling, or nested path never matches. This catches whatever teardown left, and covers
   repositories without one. Docker is `unchecked` (the run continues) only when it is
   unavailable: not installed, not runnable, or its daemon does not answer `docker version`. Once
   the daemon answers, a failed or unreadable listing, or any removal that fails, fails the run;
3. releases every `provision db` lease recorded for the checkout (any lease name, not only
   `default` and `test`), exactly like `provision db release`: the branch is re-verified and
   deleted, and its URLs are removed from the env file. Leases go last: they are remote, and their
   TTL bounds them if an earlier step stops the run. A final strict scan then fails the run if any
   lease of the checkout is left (for example one created by an older `provision` without the
   lock).

It fails closed. `--repo` is required and must be the absolute, canonical path (no symlinks, `..`,
or trailing slash) of a linked worktree's root: the repository's primary checkout, a missing or
non-Git path, and any other spelling are refused before anything changes. Configuration, lease
ownership, and the release profiles are established first, and the first failed step stops the
run. Every step is idempotent and the profiles survive teardown, so rerunning after a failure or an
interruption resumes, with or without `--skip-teardown`; retiring a clean checkout succeeds with
nothing to do. It never deletes the checkout or its branch: callers delete both right after
`retired`, since a `provision env` run in between would recreate resources that nothing retires.

**Stale lock.** The lock's holder records itself in an `owner.json` inside the lock directory
(`kind`: `env`, `retire`, `db-create`, `link-check`, or `factory`; its `pid` with the process's start time,
`host`, `startedAt`, and a random token naming this acquisition). Every later `env`, `retire`, or
`db create` on that checkout refuses (`locked` for `retire`) and says which state it found:

- **starting**: no holder is recorded yet (a run between creating the lock and recording itself):
  wait a moment and retry;
- **in use**: the holder is running (its pid is alive and started when recorded, so a reused pid
  does not count);
- **finishing**: the holder renamed `owner.json` to `releasing.json` while it releases the lock (no
  `db create` can join any more): wait and retry;
- **joined**: a `provision db create` started by `env`'s setup is still running (its
  `nested.<pid>.<start>.<random>` marker is checked for liveness the same way): wait and retry;
- **another host**: the holder recorded another host, which this one cannot check. The message
  names that host and prints the removal command (absolute path), to run only after verifying on
  that host that neither the holder nor a `db create` joined to it is running;
- **changed hands**: the holder record changed while it was being checked (the holder finished and
  another run took the lock): retry;
- **stale**: only when the recorded holder is no longer running on this host, no joined
  `db create` is, and the lock still records the same acquisition when checked again (for example
  after a SIGKILL or a crash). The message prints the command that removes the lock, with its
  absolute path; `provision` never removes it itself.

A run removes the lock only while `owner.json` still records its own acquisition; otherwise its
release fails (`unlock-failed` for `retire`) and leaves the lock. `env` waits for joined
`db create` runs at most 10 minutes; past that its release fails, leaves the lock (holder record in
`releasing.json`), and prints the pids to stop and the command that removes it. A lock that stays
**starting** (a run killed before it recorded itself, or one left by `provision` 0.8.0 or
earlier) is never called stale: when no `provision` process runs on the checkout, remove it by hand
and rerun:

```bash
rm -r "$(git -C <checkout> rev-parse --path-format=absolute --git-path provision-env.lock)"
```

**Moving a worktree.** Docker labels and lease records are keyed by the checkout's path, so run
`provision retire` before `git worktree move`, then `provision env` at the new path; otherwise the
old path's containers, volumes, and leases are orphaned (leases still expire with their TTL).

`--non-interactive` (implied under a coding agent) closes teardown's stdin. With `--json`, stdout
holds only the result object (progress and teardown output go to stderr), on success and on
failure:

```json
{
  "status": "retired",
  "checkout": "/home/acme/src/acme-app-feature",
  "teardown": { "status": "ran", "commands": 1 },
  "docker": {
    "status": "checked",
    "containers": [{ "id": "3f2a…", "name": "acme-app-dev-pg-1a2b3c" }],
    "volumes": ["acme-app-dev-pg-1a2b3c"]
  },
  "leases": {
    "status": "checked",
    "released": [
      { "lease": "default", "status": "released", "branch_name": "agent/…", "branch_id": "br-…" }
    ]
  }
}
```

| Field             | Values                                                                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`          | `retired` (delete the checkout now) or `failed` (keep it; `reason` and `error` say why)                                                                  |
| `teardown.status` | `ran`, `none` (no `provision.teardown`), `skipped` (`--skip-teardown`), `failed`, or `not-run`; `commands` counts the declared commands                  |
| `docker.status`   | `checked`, `unchecked` (Docker unavailable; `reason`), `failed` (`reason`), or `not-run`; `containers` and `volumes` list what was removed               |
| `leases.status`   | `checked`, `failed` (`reason`), or `not-run`; `released` lists each released lease (`status`: `released`, or `already-gone` when its branch had expired) |
| `reason`          | only when `failed`: a stable code (below)                                                                                                                |
| `error`           | only when `failed`: a human-readable message (not stable)                                                                                                |

Failure `reason`s (also in `provision contract` as `retireReasons`). Refusals changed nothing:

| Refusal          | Meaning                                                                                                                                                                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `missing`        | nothing exists at the path: the checkout is already gone                                                                                                                                                                                                                                   |
| `not-directory`  | the path is a file or cannot be resolved                                                                                                                                                                                                                                                   |
| `invalid-path`   | the path contains control characters                                                                                                                                                                                                                                                       |
| `relative`       | the path is not absolute                                                                                                                                                                                                                                                                   |
| `not-canonical`  | symlinks, `..`, or a trailing slash; `error` names the canonical path                                                                                                                                                                                                                      |
| `not-git`        | not inside a Git checkout                                                                                                                                                                                                                                                                  |
| `subdirectory`   | inside a checkout, but not its root                                                                                                                                                                                                                                                        |
| `primary`        | the repository's primary checkout; only linked worktrees are retired                                                                                                                                                                                                                       |
| `invalid-config` | `package.json` `provision` is invalid                                                                                                                                                                                                                                                      |
| `locked`         | `provision env`, another `retire`, `db create`, a link check, or a `provision factory` run holds the checkout (starting, in use, finishing, or a `db create` joined to setup still running), or a stale lock or one taken on another host remains; `error` says which and names the holder |
| `lock-failed`    | the checkout lock could not be created (for example permissions)                                                                                                                                                                                                                           |
| `lease-records`  | a lease record (or the lease directory) cannot be read, or is filed under another name than its worktree and lease, so ownership cannot be established                                                                                                                                     |
| `lease-config`   | a recorded lease's Neon profile (its `.env.local`, a saved profile, or global auth) cannot be resolved                                                                                                                                                                                     |

Failures stopped part way (the step reports say what already happened; rerun to resume):
`teardown-failed`, `docker-failed`, `leases-failed`, and `unlock-failed` (every step finished but
the checkout lock could not be removed, for example because it no longer records this run's
acquisition; it is left in place, see [Stale lock](#provision-retire)). When a step failed and
the lock could not be removed either, `reason` stays the step's and `error` also names the lock.

Exit codes: `0` retired (including Docker `unchecked`), `1` usage error (for example no `--repo`),
`2` refused or failed (one `provision retire: …` line on stderr, plus the result object with
`--json`).

## Development values from 1Password

Apps that are not on Vercel (Cloudflare apps, tools) can get their development values, such as
third-party API keys for local development, from one 1Password item per project and stage. One
read-only service account can serve every project in a vault, so adding a project never
needs a new service account. (Names below are placeholders: `acme-dev` vault, `acme-app-dev` item,
`acme-dev-values` service account.)

**Layout.** One vault for development values (`acme-dev`); in it one item per project and stage,
named `<project>-<stage>` (for example a Server item `acme-app-dev`, with a section
"Environment"). Every text or concealed field is a variable: the field's title is the variable
name (`[A-Za-z_][A-Za-z0-9_]*`). Notes, other field types, other titles, and empty fields are
ignored with a notice; two fields with the same name fail the run. The repository points at its
item:

```jsonc
"provision": { "env": "op://acme-dev/acme-app-dev" }
```

**Owner setup, once:**

1. In 1Password, create the vault (`acme-dev`), and in it one item per project and stage (above).
2. Create a service account (`acme-dev-values`) with read access to that vault only
   (1Password.com: Developer → Service accounts → New service account, or
   `op service-account create acme-dev-values --vault acme-dev:read_items`). Save the token in
   1Password outside the development vault. With a factory item, use a concealed field named
   `deploy.dev_op_service_account_token`. Keep `deploy.op_service_account_token` for production.
3. On each machine, store the token with `provision config dev-token set` (hidden prompt).
   For a named account, choose a local label and use `--account`:

   ```sh
   op read "op://<factory-vault>/provision/deploy/dev_op_service_account_token" |
     provision config dev-token set --account acme
   provision config dev-token status --account acme
   ```

   Status checks local storage only. Verify a successful `dev values:` pull with `provision env`.
   To rotate, use Developer → Service Accounts → Rotate Token in 1Password, save the replacement
   in the same field and repeat on each machine before the old token expires.

4. For each new project: add its item to the vault and `"env": "op://acme-dev/<item>"` to its
   `package.json`. No new service account. For a Cloudflare app, `provision factory` creates and
   fills the item `<repo>-dev` in the factory's `deploy.dev_vault` (see
   [Cloudflare apps](#cloudflare-apps)).

```bash
provision config dev-token set [--account acme]       # stdin or hidden prompt; human only
provision config dev-token status [--account acme] [--json]
provision config dev-token remove [--account acme]    # then revoke the token in 1Password
```

`status --json` prints one of (it never reads the token):

```jsonc
{ "auth": "environment" }                                                  // OP_SERVICE_ACCOUNT_TOKEN
{ "auth": "stored", "storage": "encrypted", "file": "…/dev-service-account.cred" } // or "plain", "…/dev-service-account.token"
{ "auth": "desktop", "account": "my.1password.com" }                       // macOS
{ "auth": "none" }
```

The development token is **not** protected by the provision passphrase, unlike factory tokens:
`provision env` must read it unattended (worktree tools, agents), and it can only read the
development vault, whose values end up in plain `.env.local` files on the same machine anyway. It
is stored under `${XDG_CONFIG_HOME:-~/.config}/provision/` (an empty or relative
`XDG_CONFIG_HOME` counts as unset; without an absolute `HOME` the command fails) with mode `0600`:
encrypted with `systemd-creds --user` where that is supported (`dev-service-account.cred`), and as
a plain file (`dev-service-account.token`) only when `systemd-creds` is not installed (macOS) or
rejects `--user` as an unrecognized option (systemd before 256). Any other `systemd-creds`
failure, the `--user --help` probe's included, stores nothing and leaves the stored token as it
was. Under a coding agent, `set` and `remove` change nothing and exit 4
with the command for the human (agents must never hold the token, and removing it breaks every
checkout's pull); `status` is open to agents.

**Multiple accounts.** Store each token with a distinct `--account` name. No repository changes
are needed. When named credentials exist, `provision env` lists their accessible vaults in parallel
and matches the vault from `provision.env` by ID first, then exact title. Only the matching account
reads the item. Missing or ambiguous vaults and unreadable accounts skip the pull with a warning.
There is no fallback to the unnamed token, environment or desktop in this mode.

Only if a vault needs disambiguation, use a vault ID or pin one account explicitly:

```json
{ "provision": { "env": "op://acme-dev/acme-app-dev", "envAccount": "acme" } }
```

Names match `^[a-z0-9][a-z0-9_-]{0,62}$` and are local labels. A named pull uses only
`dev-service-account-<name>.cred` or `.token`. Missing credentials skip the pull with a warning;
there is no fallback to another token or the desktop. `set` and `remove` affect only the selected
name. Without `--account` they manage the original, unnamed token.

Bare `status` lists discovered names. `status --json` preserves the unnamed slot's output unless
given `--account`, for example `status --account acme --json` reports `dev-service-account-acme.cred`
for the encrypted slot.

**Without named credentials or a pin**, in order: `OP_SERVICE_ACCOUNT_TOKEN` in the environment;
the stored token; on
macOS, the 1Password desktop app (account `OP_ACCOUNT`, default `my.1password.com`; enable
Settings → Developer → Integrate with other apps); otherwise none.

**What `provision env` does** (after installing dependencies, before `provision.setup`, so setup
sees the values): reads every field of the item with the 1Password SDK (giving up after 60
seconds) and writes the values into the app's `.env.local`.

- Right before reading and again right before writing `.env.local`, it checks that the checkout
  root and app directory still resolve to the canonical paths pinned before install (a root
  replaced by a symlink to another checkout fails), and that `.env.local` is still git-ignored,
  untracked, and reached without symlinks (lifecycle scripts run in between); otherwise the run
  fails and the file is left as it was.
- It parses the file as a whole (multi-line quoted values, `export`, inline comments, CRLF) and
  compares parsed values. It adds the item's new keys at the end (in the file's line-ending
  style) and updates changed ones at their effective (last) declaration, keeping `export` and an
  inline comment and removing earlier duplicates; every other line (keys the repository writes
  itself, such as a database port or a generated secret, and comments) stays byte for byte, and
  each reader below must read every other declaration exactly as before, or nothing is merged.
  This covers literal values: Vite expands `$KEY` and `${KEY}` references, so when another
  declaration's value (as dotenv parses it, in any form such as `OTHER: $KEY`; comments do not
  count) references a key the item adds or updates, `env` warns that its expanded value changes
  too.
- `--env-conflict` decides about keys `.env.local` already sets differently: `overwrite`
  (default) updates them, `preserve` keeps them, `error` stops before setup, `ask` asks (and fails
  without a terminal). Values that cannot be written (below) are set aside first, so they never
  count as conflicts.
- A value is written only in a form every dotenv reader reads back exactly: Node's
  `util.parseEnv` (`--env-file`) and the dotenv grammar (dotenv, Vite, Effect's
  `ConfigProvider.fromDotEnv` used by Alchemy). It is quoted only when needed (a `~` is always
  quoted, since a shell sourcing the file would expand it). A value with `$` (Vite expands it), a
  carriage return, or quotes no form can keep is left out with a warning naming the key, and the
  rest still applies; a merge that would change any other key is refused.
- `ALLOW_E2E_DATABASE_RESET` is never written to `.env.local`: in the item it is dropped with a
  warning, as everywhere else in `env`. An `.env.local` that already declares it in any form a
  reader sees (`export` included, but not a line inside a quoted multi-line value) fails the run
  before setup, even when the merge is refused and the file is left as it was.
- The file is written atomically with mode `0600`, and an existing `.env.local` is made `0600`
  even when no value changes or the merge is refused. Values are never printed; output names keys
  only.

Without credentials, or when 1Password cannot be read in time (offline, revoked token, missing
item), `env` warns (naming `provision config dev-token set`), changes nothing, still runs setup,
and exits 0, so repositories can fall back to their own defaults. Install-only runs
(`--skip-vercel`) skip the pull. Vercel apps get their development values from Vercel:
`provision.env` on a Vercel app fails before any change (declare `"platform": "cloudflare"` if the
app is not on Vercel).

## `provision db`

Disposable Neon branches for local checkouts, cloned from the sandbox parent branch (by default
the protected `baseline` branch of the factory-created `<repo>-dev` project).

```bash
provision db create  [--worktree <path>] [--lease <slot>] [--label <l>] [--ttl 7d] [--env-file .env.local]
                     [--config-env-file <file>] [--keys DATABASE_URL,DATABASE_URL_UNPOOLED]
                     [--force-new] [--no-wait] [--json]
provision db status  [--worktree <path>] [--lease <slot>] [--json]
provision db renew   [--worktree <path>] [--lease <slot>] [--ttl 7d] [--json]
provision db release [--worktree <path>] [--lease <slot>] [--keep-env] [--json]
provision db list    [--json]
provision db gc      [--dry-run] [--prune-expired] [--json]
provision db auth login [--project-id <id>] [--parent-branch <id>] [--token-stdin] [--json]
provision db auth status [--worktree <path>] [--json]
provision db auth logout [--json]
```

```bash
provision db status --lease default        # exit 1 when there is no lease
provision db renew --lease test --ttl 7d   # keep a database alive longer
provision db release --lease default       # one lease; `provision retire` releases them all
provision db gc --dry-run                  # find leftovers
```

- **Profile.** The worktree's `.env.local` (or `--config-env-file`) provides
  `SANDBOX_DB_NEON_API_KEY`, `SANDBOX_DB_NEON_PROJECT_ID`, and `SANDBOX_DB_PARENT_BRANCH_ID`
  (written there by the factory's `neon` step), all three or none. Without them, global auth
  (`db auth login`, or the `NEON_AGENTS_SANDBOX_*` environment variables) applies.
- **Branches** are named `agent/<repo>-<label>-<random>`, unprotected, with a mandatory TTL of at
  most 7 days. Connection URLs are written only to git-ignored, untracked env files (mode `0600`)
  and never printed.
- **Leases** (`default`, `test`, …) record identifiers and paths, never secrets. `create` reuses a
  compatible live lease and refreshes its TTL; `release` re-verifies the exact branch before
  deleting it. A standalone `create` holds the checkout lock (refused with "already using" while
  `provision env` or `retire` runs on the checkout), so it never races a retirement. Inside
  `provision.setup` it joins the `env` run that holds the lock instead (see
  [`provision env`](#provision-env), step 8).
- **Attestation.** When `package.json` declares `provision.factory.neon.sandboxParent:
  "empty-baseline"`, `create`, `renew`, and `release` first verify that the profile points at the
  `<repo>-dev` project and its protected default `baseline` branch.
- **Storage:** settings in `${XDG_CONFIG_HOME:-~/.config}/pi/sandbox-db.json`, the global key in the
  macOS keychain or `sandbox-db.env` next to it, leases and locks in
  `${XDG_STATE_HOME:-~/.local/state}/pi/sandbox-db/`.

## Agents

The repository ships an [agent skill](skills/provision/SKILL.md) that teaches coding agents the
workflows above and the approval boundary:

```bash
npx skills add magoz/provision            # this project
npx skills add magoz/provision -g         # all projects
```

The skill is also included in the npm package, under `skills/provision/`.

| Agents may run                                                                                        | Only a human runs, with the passphrase                          | Only a human runs, no passphrase                  |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------- |
| `env`, `retire`, `db`, `contract`, `config list`, `config op-token status`, `config dev-token status` | `factory`, `config add`, `config verify`, `config op-token set` | `config dev-token set`, `config dev-token remove` |

`provision` detects coding agents from the environment variables they set (`AI_AGENT`,
`CLAUDECODE`, `OPENCODE`, `CODEX_THREAD_ID`, `CURSOR_AGENT`, `GEMINI_CLI`, and others; the same
signals as `@vercel/detect-agent`). Under an agent:

- the human-only commands change nothing and exit 4 with the exact command for the human to run,
  from the same directory, as JSON on stderr:

  ```json
  {
    "status": "approval_required",
    "reason": "this command reads factory admin keys and needs the provision passphrase, typed by a human in a terminal; claude cannot approve it",
    "hint": "ask the human to run the next command in their own terminal and paste its output; never ask for the passphrase",
    "next": [
      "cd /home/acme/src && provision factory --checkout acme-app --domain app.acme.com --dry-run"
    ]
  }
  ```

- `provision env` never prompts, and `provision retire` gives teardown no terminal input, as with
  `--non-interactive`.

Detection only shapes the experience. What stops an agent from approving a factory run is the
passphrase read from the terminal: an agent that hides its variables still cannot type it.

## Contract and exit codes

`provision contract` prints the machine-readable contract other tools rely on:

```json
{
  "contractVersion": 1,
  "provisionVersion": "<the installed version>",
  "commands": ["contract", "config", "factory", "env", "db", "retire"],
  "repoConfig": ["appDir", "platform", "env", "envAccount", "setup", "teardown", "factory"],
  "platforms": ["vercel", "cloudflare", "none"],
  "retireReasons": {
    "refusals": [
      "missing",
      "not-directory",
      "invalid-path",
      "relative",
      "not-canonical",
      "not-git",
      "subdirectory",
      "primary",
      "invalid-config",
      "locked",
      "lock-failed",
      "lease-records",
      "lease-config"
    ],
    "failures": ["teardown-failed", "docker-failed", "leases-failed", "unlock-failed"]
  }
}
```

`contractVersion` changes only for breaking changes to commands, flags, JSON output, or exit codes.
Check `commands` for the capabilities you need, `repoConfig` for the `package.json` `provision`
keys this version reads, `platforms` for the app platforms `provision env`
detects (older versions lack the field and only know Vercel apps), and `retireReasons` for the
`reason` codes of a failed `provision retire --json` (see [`provision retire`](#provision-retire)).

| Code | Meaning                                                                                                                                                                                |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | success                                                                                                                                                                                |
| 1    | negative result: `db status` without a lease or branch, `db auth status` unauthenticated or invalid, `db gc` with inaccessible leases (unless `--prune-expired`), or a CLI usage error |
| 2    | expected failure, reported as one `provision <mode>: …` line on stderr (`retire` also prints its result object with `--json`)                                                          |
| 3    | `provision env`: Vercel link required (JSON on stderr)                                                                                                                                 |
| 4    | a coding agent ran a command only a human can approve; nothing changed (JSON with the command to run on stderr)                                                                        |

## Troubleshooting

| Message                                                             | Fix                                                                                                                 |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `vercel.team_id must be an immutable team_* identifier`             | use the team ID (`team_…`), not the slug or URL                                                                     |
| `manual: add a field labelled <NAME>` in the `shared` step          | add the field in a non-provider section (a provider section's field is never copied), then rerun                    |
| `manual: <NAME> labels more than one field …`                       | delete or relabel the fields in all but one of the sections named, then rerun `--only shared`                       |
| `…sharedEnv" names variables other factory steps write`             | drop the name from `sharedEnv`: its step writes it                                                                  |
| `--secret names variables … declares as shared`                     | drop the `--secret` (the `shared` step writes it) or remove the name from `sharedEnv`                               |
| `partial: also fill <field>` in `config add`                        | fill the missing fields, or clear the whole section if the factory does not use it                                  |
| `Resend domain … must be verified in the factory's Resend account`  | verify the domain in Resend, or pass `--email-from` with an already verified domain                                 |
| `factory … serves GitHub owner …, not …`                            | the checkout's `origin` belongs to another owner; pass `--factory` or fix the remote                                |
| `Vercel project … does not exist; run the vercel step first`        | run without `--only`, or include `vercel`                                                                           |
| `… already exists and prompting is unavailable; pass --on-existing` | run in a terminal, or choose `--on-existing reuse`                                                                  |
| `systemd-creds is unavailable`                                      | use `op signin` or `OP_SERVICE_ACCOUNT_TOKEN` instead of a stored token                                             |
| `env` exits 3                                                       | pass `--source <linked checkout>` or `--vercel-project <name>`                                                      |
| `….vercel/project.json is not git-ignored`                          | add `.vercel` to the app's `.gitignore`, then rerun                                                                 |
| `retire`: `checkout path is not canonical`                          | pass the printed canonical path (`realpath <path>`), without a trailing slash                                       |
| `retire`: `refusing the primary checkout`                           | only linked worktrees are retired; clean up a primary checkout by hand                                              |
| `warning: development values from op://… not pulled`                | a human runs `provision config dev-token set`; `provision config dev-token status` shows the auth in use            |
| `provision.env (op://…) is for apps not deployed on Vercel`         | remove `provision.env`, or declare `"platform": "cloudflare"` for an app not on Vercel                              |
| `--only r2: not for Cloudflare apps`                                | Alchemy owns a Cloudflare app's Cloudflare resources; leave the step out                                            |
| `resend.sending_domain must be a bare domain`                       | put only the domain (`mail.acme.com`) in the factory item's `resend.sending_domain`, then `provision config verify` |
| `… so its deploy secrets are withheld`                              | make the `production` environment deployable from `main` only (or rerun `--only github --on-existing overwrite`)    |
| `two producers would write the same variable`                       | drop the `--secret`, or leave the step out with `--only`                                                            |
| `--only github: for Cloudflare apps only`                           | the checkout was detected as a Vercel app; declare `"platform": "cloudflare"` if it is not                          |
| `… has no deploy.infra_cloudflare_api_token`                        | fill that field of the factory item (see Item fields), then rerun `--only cloudflare-infra`                         |
| `… has no node_modules: install its dependencies first`             | `provision env --repo <checkout>` (or the package manager's install), then rerun `--only cloudflare-infra`          |
| `NODE_DEBUG turns on Node's child_process debug log …`              | unset `NODE_DEBUG` (or leave `child_process` out of it), then rerun                                                 |
| `1Password item … does not exist, and the infrastructure command …` | run the full `provision factory` (its earlier steps create the items), then rerun `--only cloudflare-infra`         |
| `cloudflare-infra` `… exited with N (its output is above)`          | fix what the app's command printed, then rerun `--only cloudflare-infra`; the other steps already ran               |
| `Cloudflare apps need the deploy section …`                         | fill the factory item's `deploy` fields, then `provision config verify <name>`                                      |
| `cannot create 1Password item …` / `cannot write 1Password item …`  | give the factory's service account read and write on that vault (see Cloudflare apps), then `config op-token set`   |
| exit 4 `approval_required` in your own terminal                     | the shell inherited an agent's variables (for example started from an agent session); open a fresh terminal         |

## Development

```bash
pnpm install
pnpm dev --help     # run from source
pnpm verify         # format, typecheck, lint, test, build
```

## Releasing

Pushing a `v*` tag publishes to npm from GitHub Actions with provenance (npm trusted publishing).

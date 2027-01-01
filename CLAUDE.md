# CLAUDE.md

Project-specific guide. Kept terse — every line lives in every conversation's
context, so include something only if forgetting it would cause a real
mistake.

## What this is

Lightweight chat frontend for OpenAI-compatible backends. Self-hosted,
single-Node-process, SQLite. Officially multi-user: the setup-wizard user is
an `admin`; everyone else joins by an admin-issued invite (`/join/<token>`).
Still optimized for the small-team / household scale, not SaaS.

## Stack

SvelteKit 3 (adapter-node) · TypeScript · Tailwind v4 · Drizzle ORM (SQLite,
dialect-portable) · in-tree OAuth2 client (`auth/oauth/oauth2.ts`) +
@simplewebauthn (passkeys), custom Lucia-style session module · bits-ui
(headless) · markdown-it + shiki · Vitest + Playwright · pnpm.

## Layout

```
src/lib/server/       # server-only code (DB queries, auth, endpoints, media, streaming)
src/lib/              # client-safe code (greeting, markdown-live, types)
src/lib/components/   # Svelte components
src/routes/           # SvelteKit routes (pages + API)
drizzle/              # generated migration SQL
tests/unit/           # vitest (pure-logic + DB-backed via in-memory SQLite)
tests/component/      # vitest + @testing-library/svelte + happy-dom — see its README
tests/e2e/            # playwright (production-build webServer)
```

## Core directions (constraints, not preferences)

- **Lightweight and fast** is a hard constraint, not a "nice to have". Every
  architectural choice should pass "is this faster/leaner than the
  alternative?". No heavy component libraries. Markdown renders server-side
  with shiki and is cached on the message row (`content_html`). There is no
  fixed byte ceiling on the client bundle, but growth is never free: anything
  that adds to the chat route's initial load (the _entry + initial chunks_,
  not the sum of all chunks — shiki/markdown-it/pyodide are route-lazy, so
  the all-chunks total runs higher and isn't the metric) needs a reason,
  should be measured with `pnpm analyze`, and should go route-lazy if it can.
  `tests/e2e/bundle-budget.spec.ts` makes it visible: the chat/home initial
  load may not grow past `tests/e2e/fixtures/bundle-baseline.json` by more than
  5% (it also rejects the oniguruma WASM and extra client grammars). Raising
  the baseline (`UPDATE_BUNDLE_BASELINE=1`) is a deliberate commit with the
  reason, not a way to make CI green.
- **Develop against the OpenAI spec, not a specific upstream.** The bridge
  (`openai-api-bridge`) is one possible endpoint, not a hard dep. Per-vendor
  quirks live in `src/lib/server/streaming/normalizers.ts`, opted into via
  `provider_quirk` in `config.toml`.
- **Architecture-now-for-v2-later.** Schema is tree-shaped
  (`parent_message_id` + `active_leaf_message_id`) so branching UI lands in
  v2 with no migration. Every user-owned row carries `user_id` and queries
  scope by it (the multi-user isolation invariant — don't add an unscoped read
  of a user-owned table). The exception is `messages`, which hangs off a
  conversation and has no `user_id`: a messages read is scoped by resolving the
  conversation with `getConversationMeta(id, userId)` first, and nothing
  structural catches a caller that skips it. `MediaStore` interface so S3 swap is a single new file.
- **Self-hosted on the public internet is the deployment target.** Auth is
  OAuth (GitHub, Google, generic OIDC) + passkeys; access is gated per-user by `users.disabled_at`
  (toggled from `/settings/users`), NOT a config allowlist. Account creation
  is invite-only after the first (admin) user. Reverse proxy in front for
  TLS + HTTP/2.
- **The upstream payload is rent, and its prefix must be stable.** The system
  prompt and `tools[]` are re-sent on _every_ turn, so a sentence added to a
  tool description is charged per turn, forever (`tool-definition-budget.test.ts`
  holds the line — a failure there is a request to justify the growth, not a
  bug). Upstreams also reuse a KV cache for the longest common token _prefix_,
  so a payload that differs when nothing meaningful changed re-prefills the
  whole conversation — and when it's `tools[]`, the model's capabilities visibly
  blink in and out. What the **user** did may change the payload (saving a
  memory, enabling a skill, compacting); **timing** must not — a slow MCP
  handshake, a registration race, an `ORDER BY` with no tiebreak. Corollaries:
  send-time trims must be deterministic (same branch → same bytes; never
  age-based), and anything grown mid-conversation is _appended_ so it extends
  the suffix rather than reshuffling the prefix. `/api/conversations/:id/context`
  (the breakdown behind the context readout) prices what's actually being sent.

## Conventions

- Custom models are saved presets of (base model + system prompt + params).
  Materialized onto the conversation at create time — editing the preset
  doesn't retroactively change existing chats.
- Media is ref-counted via the `message_media` join table. Generated media
  is kept indefinitely; the background purger only reaps abandoned uploads,
  on a hardcoded cadence (see `src/lib/server/media/purger.ts`).
- Background sweepers (purger, embedding / topic / dimensions backfill,
  dreaming, conversation summaries, scheduled tasks, check-ins, expired
  sessions) mount through `createSweeper`
  (`server/util/sweeper.ts`) — don't hand-roll another recursive
  `setTimeout`. Five copies had drifted and two lacked the generation
  token, so a `stop()` landing during an in-flight sweep re-armed the
  worker (`clearTimeout` can't cancel a pending promise continuation) and
  a later `start()` left two live chains. Each `runXSweep` keeps its own
  `running` re-entrancy guard — those are exported and called directly by
  tests, so the guard is part of their contract, not the lifecycle's.
- **The gate — not the conversation in-flight registry — is the source of
  truth for endpoint occupancy** on `/settings/endpoints`: only the chat and
  media relays register in that registry, so every other `acquireEndpointSlot`
  path (titles, dreaming, summaries, compaction, enhancement…) would show
  as an occupied endpoint with nothing accounted against it. `work` (purpose +
  model id) is therefore REQUIRED on `AcquireOptions`; the queue-semantics tests
  name it once via a local `acquire` helper rather than at every call site.
  Corollary for the gate itself: every path that changes `gate.active` changes
  `gate.holders` with it — including the handover eviction's catch, where the
  slot is unwound before `makeSlot` is ever reached. A missed delete there is a
  phantom generation for the life of the process, and nothing but
  `endpoint-slot-work.test.ts` catches it. Records also carry a monotonic `id`:
  nothing describing the work identifies it, since `pump` grants several waiters
  in one synchronous pass and they share a timestamp. `gate.pending`
  (`declarePendingWork`) is a THIRD set and a display-only one — it takes no
  capacity and no place in line, and exists so a two-stage request (media
  enhancement, then generation on another endpoint) isn't invisible on the
  destination until the moment it queues. It is the one gate record with no
  self-cleaning path, so a declaration is passed to `acquireEndpointSlot` as
  `supersedes` AND settled from the caller's `finally`.
- Wire types live in `#lib/types/api.ts`, never in a `db/queries/*`
  module. A DTO imported from `#lib/server` by client-safe code
  type-checks and ships nothing, so neither the compiler nor the bundle
  notices — but it makes the browser's contract whatever a `SELECT` happens
  to project, with no boundary at which changing a query registers as
  changing an API. The media/gallery feature did exactly this. `pnpm lint`
  now refuses it: `noRestrictedImports` bans `#lib/server` from every file
  outside `src/lib/server`, `+server.ts`, `*.server.ts` and `app.d.ts`.
- Per-endpoint secrets use the `*_env` field convention in `config.toml`:
  the field stores the _name_ of an env var, never the secret itself.
- **`run_python` runs without approval only because its child is sandboxed**:
  `spawnInterpreterProcess` (`code-interpreter/spawn.ts`) forks it under
  `--permission` (fs reads only to its own paths), `--no-experimental-sqlite`
  (node:sqlite ignores the permission model and could open the app's DB) and
  an empty environment (no secrets). Loosening any of these reopens whether
  the tool needs an approval prompt; that is the owner's call, not a refactor.
- **Disabling an account stops its work as deleting it does**: the admin
  PATCH aborts its running and queued generations, and the background sweeps
  (summaries, memory consolidation, scheduled tasks, check-ins) skip a user
  whose `users.disabled_at` is set. Nobody can sign in to see the results. A
  new per-user background job filters on `disabled_at` too.
- **An unknown `config.toml` key warns; it never stops boot.** The known keys
  are a hand-kept table, `CONFIG_SECTIONS` in `config/toml.ts`: a new key goes
  there and in `config.toml.example` (`config-unknown-keys.test.ts` checks the
  two agree), or every deployment that sets it logs it as a typo.
- **Server env vars are read from `process.env`, never a Kit env module.**
  SvelteKit 3's `$app/env/private` (and the `$env/dynamic/private` alias)
  holds only names declared up front in `src/env.ts`; any other name reads as
  `undefined`, silently — and the `*_env` names above are only known at
  runtime. `vite.config.ts` loads `.env` into `process.env` for `pnpm dev`.
- **SvelteKit's options live in `sveltekit.config.ts`**, shared by
  `vite.config.ts` and both vitest configs. Kit 3 refuses a `svelte.config.js`,
  and a bare `sveltekit()` in a test config compiles without the app's `runes`
  option.
- **Every state-changing route lives under `/api/`.** Kit's CSRF origin check
  is off (`csrf.trustedOrigins: ['*']` — it 403'd every body-less DELETE over
  plain http or behind a proxy that rewrites Host), so the gate in
  `hooks.server.ts` is the only one, and it covers `/api/*` only. A mutating
  handler or form action anywhere else fails `csrf-gate-coverage.test.ts`.
- MCP servers are `auth = "global"` (one shared `api_key_env` token, the
  default) or `auth = "per_user"` (each user enters their own token in
  `/settings/mcp`, stored AES-256-GCM-encrypted, keyed `(serverId, userId)`).
  The encryption key is `MCP_SECRET_KEY`, which defaults to `AUTH_SECRET`
  (HKDF domain-separated, so reuse is safe) — set it only to rotate MCP
  encryption independently. Per-user tools can't ride the static tool registry —
  they register `isAvailable:false` and are appended per request by the
  message / tool-approval handlers (the same trick `activate_skill` uses).
  Per-user auth is HTTP-only.
- `await parent()` at the start of every `(app)` page server load. Without
  it the page's `locals.user!.id` deref races with the layout's
  redirect-on-no-auth and surfaces a 500 instead of a 302. **But it also
  couples the page to the layout's invalidation**: it sets SvelteKit's
  `uses.parent`, and a node whose parent re-ran is itself marked invalid — so
  a targeted `invalidate('app:conversations')` re-runs the page load too, and
  re-serializes everything it returns. A page with a big payload should
  instead guard with `requireUserPage(locals, url)` (`server/auth/guard.ts`),
  which reaches the layout's exact redirect from the layout's exact condition,
  so the race is benign. `chat/[id]` does this — it ships a window of the
  active branch with `content_html` (older messages come from
  `GET /api/conversations/:id/messages` as the reader scrolls up), and the
  coupling was making every completed turn _and_ every tab refocus refetch it
  — the entire conversation, before windowing (measured 35 KB → 4 KB
  on a 40-turn thread; megabytes on a long code-heavy one). Re-adding
  `await parent()` there regresses nothing visible; the `NO_PARENT` list in
  `route-auth-guard-sweep.test.ts` is what fails.
- **Module singletons under `#lib/*.svelte.ts` may only be written from
  effects, event handlers, or functions those call** — never at
  component-init depth. `toast`, `confirmDialog`, `searchModal`,
  `privateView`, `streamPresence`, the `generating` / `title-pending` sets
  and the snippet cache are one instance per _server process_, shared by
  every concurrent request. Component init _does_ run during SSR, so a write
  at init depth publishes one user's state into another user's render;
  effects don't run on the server, which is the only reason the SSR copies
  stay empty. Context would enforce this structurally but doesn't fit here:
  several are page→layout publication channels (context flows down, not up),
  and `toast` is called from plain `.ts` modules where `getContext` is
  unavailable.
- **`dependencies` holds only what can't be bundled**: packages that load
  files from their own directory at runtime — `sharp` (native binary),
  `pyodide` (WASM + stdlib), `shiki` and `@shikijs/langs`/`themes` — plus
  `@opentelemetry/api`, which the MCP client imports and SvelteKit's build
  always leaves external. Everything else, server libraries included
  (`drizzle-orm`, `markdown-it`, the MCP SDK…), is a `devDependency`:
  adapter-node bundles those into `build/server`, and the image's `--prod`
  install leaves them out. The esbuild'd operator scripts
  (`build` in package.json) carry the same list as `--external:` flags, so a
  new unbundleable package goes in both places. Getting it wrong passes unit
  and e2e, which run on the full dev install; only `tests/image-smoke` catches
  it. (SQLite needs no entry — it's the built-in `node:sqlite`.)
- **`@xiphux/pwa-kit` (web push and app updates) is our own library**, public at
  github.com/xiphux/pwa-kit, so we can change it. A bug or missing feature that
  belongs there is never worked around here: stop and propose the change to the
  owner — what is wrong or missing, why it belongs in the library, and the API
  or behavior you suggest — written to paste into a pwa-kit session.
  - It belongs there if any web app with push or updates could need it. Wording,
    UI, routes, storage and needs that only this app has stay here.
  - Don't change pwa-kit from this repo's sessions: a change there needs its own
    tests, docs and release.
  - It is public, so a proposal describes the need in general terms, without
    private details.
  - If a release can't be waited for, a temporary workaround is fine once the
    owner agrees, marked with a TODO naming the pwa-kit change that removes it.
- Test environment follows the directory (vitest `projects`):
  `tests/component/` runs in happy-dom, `tests/unit/` in `node`. A unit
  test that needs a DOM without being a component test opts in with a
  per-file `/* @vitest-environment happy-dom */` header. See
  `tests/component/README.md` for the bits-ui Portal + `data-state`
  gotchas; forgetting them surfaces as DOM queries silently missing
  portaled content.
- **Biome lints and formats; `pnpm check` does everything that needs types.**
  Both are at zero, so keep them there (`biome lint` fails on warnings,
  svelte-check runs with `--fail-on-warnings`). `biome.jsonc` takes bugs from
  the recommended sets and style rules one by one, each exception with its
  reason inline. Three things to know:
  - `scripts/check-promises.ts` is what catches a dropped promise, or one used
    as a condition (an async `.filter()` callback included) or spread: Biome's
    own rules see none in `.svelte` files, nor any from `node:*`, `svelte` or
    `$app/*`. Say `void f()` when dropping one is deliberate.
  - a11y belongs to the Svelte compiler (`pnpm check`), so Biome's a11y rules
    are off.
  - nothing tracks `any` spreading through the code. Annotate what comes out of
    `JSON.parse`, `res.json()` and untyped packages.
- **Annotate `$props()` in a page component.** A bare `let { data } = $props()`
  makes `data` `{}`, so every field read is an error. Prefer the generated
  `PageData` / `LayoutData` for new pages — it follows the load function
  instead of a hand-maintained duplicate — but the inline
  `$props<{ data: … }>()` shape in older ones is just as safe.
- **Throw-less `error()` / `redirect()`.** SvelteKit types both as
  `never` and throws internally — write `error(404, '…')`, not
  `throw error(404, '…')`. Control flow still narrows after the call.
- **Docs track user-facing features + config, not fixes.** `README.md` is a
  landing page — a pitch, not a manual; `docs/<topic>.md` are the per-topic
  guides (`chat`, `models`, `media` hold the user-side tour). Shipping a
  user-facing feature → the detail goes in its `docs/` page; the README gets
  at most a short bullet, and only if it's a selling point (otherwise
  nothing — not every feature belongs on the landing page). A README bullet
  that needs a second sentence of how-it-works belongs in `docs/` instead;
  the README once grew to 350 lines this way, mostly lone paragraphs that
  existed nowhere else. Needs configuration → also update the
  `config.toml.example` / `.env.example` annotations. Infra, CI, build, deps,
  and bugfixes get no doc change. (Same rule applies to operator-facing
  behavior changes — e.g. a new auth/onboarding flow updates the relevant
  `docs/` page, not just `CLAUDE.md`.)
- **`CHANGELOG.md` is part of the change, not part of the release.** A commit
  that adds, changes or fixes something a user can notice edits `## Unreleased`
  in the _same commit_. GitHub release notes are generated from that file and
  nothing else (the shared `changelog` action, in docker.yml), so an entry written
  later is an entry that was forgotten — and a version with no section fails the
  release outright.

  What earns a line: features, behaviour changes, bug fixes, and anything that
  changes what an operator configures. What does not: refactors, tests, deps
  (below), CI, docs, and internal work nobody can perceive. Nor **fixes to problems
  introduced earlier in the same unreleased version** — no release carried the
  bug, so to a user the fix is not a change. A feature built over ten commits
  gets _one_ entry, written from the user's side, not ten. If a commit's whole
  effect is invisible from outside, it gets no entry; that is the common case.

  Dependency updates get their entry at release instead, since Renovate merges
  them without one. If what the image ships changed since the last tag, the
  version commit adds a single line for all of it, naming only the serious
  vulnerabilities fixed: `- Updated dependencies, fixing a critical
  vulnerability in Node.js.` That line alone is enough for a release.

  Keep entries to a line or two: the changelog says what arrived, `docs/` says
  how it works. Subheadings are `### Breaking`, `### Added`, `### Changed`,
  `### Fixed`, `### Security`. `### Breaking` comes first and holds anything an
  operator must act on to upgrade (a chown, a config value the server now
  refuses), so it can't be missed; the entry says what to do, not just what
  changed.

  At release, a `## vX.Y.Z` heading is inserted directly BELOW `## Unreleased`,
  taking the entries that were under it, in the same `Version X.Y.Z` commit
  that bumps `package.json`. `## Unreleased` stays, now empty, so there is
  always somewhere to add the next entry:

  ```
  ## Unreleased

  ## v0.40.0

  ### Added
  - the thing this release shipped

  ## v0.39.0
  ```

  Don't name the version any earlier — whether a release ends up a patch or a
  minor depends on what lands before it. And note the corollary of the
  no-empty-released-section rule: a release with nothing to say cannot be cut,
  because the new section would be empty. That is deliberate. A release of
  dependency updates alone does have something to say: the line described above.

- **`release-due.yml` keeps a "Release due" issue open** while the released
  image lacks something `main` has: at once for a fixed vulnerability rated
  high or critical (or not rated, in an npm package), and after 30 days for any
  other change to the npm packages or the base image, or for entries waiting
  under `## Unreleased`. Lesser fixes in Alpine packages and a new
  `FFMPEG_VERSION` don't count. It runs on Mondays and after each release; the
  check lives in [xiphux/workflows](https://github.com/xiphux/workflows). A new
  `devDependency` that the build inlines goes in its `bundled` list, or this
  check misses its updates and advisories.

## Common commands

```
pnpm dev          # http://localhost:5173
pnpm check        # svelte-check (type + a11y)
pnpm knip         # unused files, exports and dependencies
pnpm test         # vitest unit tests (CI adds --coverage, with floors)
pnpm test:e2e     # playwright (auto-builds + boots production server)
pnpm db:generate  # generate a drizzle migration after schema edits
pnpm analyze      # production build with rollup-plugin-visualizer
pnpm gen:splash   # regenerate static/splash/ + app.html's iOS launch images
```

`gen:splash` is manual, not part of `pnpm build` — re-run it after editing
`static/icon.svg` or adding a device row. iOS synthesises no launch screen from
the manifest the way Chrome does (that assumption shipped a release of blank
white cold launches), so every panel size needs its own committed PNG and an
exact-match `apple-touch-startup-image` media query.

## Sharp edges

- **SQLite is the built-in `node:sqlite`, not better-sqlite3.** No native
  compile, so the Docker/CI stages need no C/C++ toolchain. Driver is
  `drizzle-orm/node-sqlite` (requires drizzle-orm v1, currently an RC).
  Pragmas are set via `db.exec('PRAGMA …')` (node:sqlite has no `.pragma()`
  helper). better-sqlite3 used to tag along as an unbuilt _optional peer_ of
  drizzle-orm; pnpm 11+ no longer pulls it in, so it's absent from the tree
  and the lockfile entirely.
- **pnpm + native modules**: install runs with `--ignore-scripts`, then
  the only package needing its build script run is esbuild (prebuilt Go
  binary, fetched not compiled): `pnpm install --frozen-lockfile
--ignore-scripts` then `pnpm rebuild esbuild`. sharp ships prebuilt musl
  binaries, so it needs no rebuild. Same in Docker; same in CI.
- **A git worktree needs its own install**: `pnpm install --frozen-lockfile
--ignore-scripts && pnpm rebuild esbuild && pnpm exec svelte-kit sync`.
  Never symlink the main checkout's `node_modules` into one and run pnpm
  there — pnpm reinstalls through the symlink and rewrites the main
  checkout's `node_modules`.
- **pnpm settings live in `pnpm-workspace.yaml`** (`allowBuilds`,
  `minimumReleaseAge`, any `overrides`), not package.json's `pnpm` field —
  pnpm stopped reading that field and _silently ignores_ it, which is how
  security overrides got disabled once already. It's not a monorepo; the
  file exists only to hold settings. Docker must `COPY` it alongside
  package.json/pnpm-lock.yaml or `--frozen-lockfile` fails on the
  settings mismatch. `.npmrc` is auth/registry-only since pnpm 11 and
  everything else in it is ignored, so settings go here, not there.
- **pnpm refuses packages younger than `minimumReleaseAge`** — 3 days here
  (`pnpm-workspace.yaml`; pnpm's own default is 24h). It's the "malicious
  version published twenty minutes ago" guard. So `pnpm update --latest` can
  resolve a version that then fails verification, and the error appears on
  every subsequent install because the check runs against the _lockfile_
  before resolution — which also means you can't fix it with another
  `pnpm add`/`update`. Lower the range in package.json, then
  `pnpm clean --lockfile && pnpm install`. Don't take pnpm's offer to
  auto-add the version to `minimumReleaseAgeExclude`; that's a permanent
  hole punched in the policy to dodge a problem that expires on its own. Only
  Renovate adds to it, one version at a time, in a security fix's pull request.
- **TypeScript 7 only, and svelte-check's support for it is experimental.** It
  reads `.svelte` files through `@sveltejs/ts-content-mapper`
  (`contentMappers` in tsconfig.json), and a bare `tsc` over them needs
  `--runExternalCode`. SvelteKit's route files are no longer typed implicitly:
  annotate `load`, `actions` and handlers from `./$types`. The old compiler API
  (`import ts from 'typescript'`) is gone; scripts use `typescript/sync` and
  `typescript/ast`, as `scripts/check-promises.ts` does. A tool that still
  needs the old one brings TypeScript 6 back into the tree.
- **node:sqlite won't auto-promote a nested `db.transaction()` to a
  SAVEPOINT** the way better-sqlite3 did. A helper that opens its own
  `getDb().transaction()` while a caller already holds one throws "cannot
  start a transaction within a transaction". Helpers that run inside another
  transaction must take the caller's `tx` (`Tx` in `db/client.ts`) and
  operate on it; only `tx.transaction()` (on the tx object) emits a savepoint.
- **drizzle-orm is upgraded by hand, along official RCs** (the `rc` dist-tag /
  GitHub releases). The updater ignores it (`renovate.json5`, and Dependabot
  before it): drizzle publishes snapshot builds of
  internal branches (`1.0.0-rc.5-<hash>`) that semver ranks above the real RC.
  Three behaviours (since rc.4/rc.6) to keep in mind:
  - **A bare `blob()` is JSON mode** — reads `JSON.parse`, writes
    `JSON.stringify`. Every byte column needs `blob(name, { mode: 'buffer' })`;
    without it, stored bytes decode to `[]` silently and new writes are
    corrupted. The mode changes no SQL, so `db:generate` won't flag it.
  - **SQLite errors arrive wrapped in `DrizzleQueryError`**: the message is the
    failed SQL (params only with the `paramsInErrors` constructor option, since
    rc.5), the driver error is on `.cause`. Never match
    constraint failures on message text — use `isUniqueViolation()`
    (`db/errors.ts`), which checks the SQLite `errcode` through the chain.
  - **An integer `sql` select field without `.mapWith(Number)` is a `bigint`**
    (rc.6), whatever its `sql<number>` says — arithmetic and `JSON.stringify`
    throw, `===` goes false. Column fields and raw `db.all`/`db.get` are
    unaffected. `sql-number-fields-mapped.test.ts` scans for unmapped ones.
- **drizzle-kit v1 emits column `.unique()` as an inline table constraint**,
  not a standalone `UNIQUE INDEX` like v0 did. On an existing DB that diff is
  a destructive table rebuild for a no-op. Declare uniqueness as an explicit
  `uniqueIndex('<existing_name>')` in the table's index callback instead, so
  generate stays clean. Migration folders are now per-migration dirs
  (`<ts>_<name>/migration.sql`), converted from the old flat layout by
  `drizzle-kit up`.
- **drizzle-kit v1 does NOT diff an index's column list.** Change which columns
  an `index()` covers and `pnpm db:generate` reports "No schema changes, nothing
  to migrate" — with `schema.ts` and the latest snapshot openly disagreeing, and
  `drizzle-kit check` still passing. So an index change can only arrive as a
  hand-authored `DROP INDEX` + `CREATE INDEX` (see
  `drizzle/*_gallery_index_carries_favorited_at`), and the latest snapshot's
  index entry has to be patched by hand too, or generate diffs against a lie
  forever. Nothing catches getting this wrong at runtime either: a missing
  trailing column just silently drops a query from a `COVERING INDEX` plan to a
  table lookup per row. `migrations-populated.test.ts` compares
  `PRAGMA index_info` against every declared plain-column index for that reason —
  it is the only thing holding the line, and it fails naming the index.
- **Never rename a migration directory once it has been released.** The
  migrator records each applied migration by its directory name, and startup
  (`assertNoNewerMigrations` in `db/client.ts`) refuses a database holding a name
  this build doesn't ship, so a rename makes every upgraded database refuse to
  start as "migrated by a newer version".
- **Hand-authored migrations (FTS5 virtual tables, triggers, data backfills)
  are SQL-only — a `<ts>_<name>/migration.sql` with NO `snapshot.json`.** The
  runtime migrator (`drizzle-orm/node-sqlite/migrator`) reads only `migration.sql`,
  sorted by dir name, so a snapshot-less dir applies fine and createTestDb picks
  it up too. Do NOT copy a neighbouring `snapshot.json` into it: these v1
  snapshots have no `prevId` chain and `drizzle-kit generate` keys off snapshot
  _content_, so a duplicated snapshot reads as two siblings and aborts generate
  with "Non-commutative migrations detected". Virtual tables aren't in `schema.ts`
  anyway, so there's nothing for a snapshot to track. See
  `drizzle/*_media_prompt_search` for the clean pattern. (The older
  `*_message_search_index` does carry a `snapshot.json` — added by the
  `drizzle-kit up` flat→per-dir conversion — so it's not an example of this.)
- **`$state.raw` only if nothing mutates an element in place.** `.raw` skips
  the per-element proxy, so `arr[i].foo = x` signals nothing and dependents
  recompute only on the next whole-array reassign — silently, one event behind.
  The collections declared `.raw` in the tree are all only ever reassigned.
  `ChatTurnController.inFlightSegments` looks like it qualifies and does not:
  the chat page's rAF markdown pump writes `s.html` in place on purpose, and
  reassigning there would re-trigger its own effect at 60Hz. Before converting
  a field, grep its _consumers_ (not just its declaring module) for
  element-level writes — the pump lives in the page, not the controller, which
  is how this got shipped once. `FanoutController.columns` is the same case:
  `#runBranch` streams each branch by writing its column in place. Nothing
  catches it: not `pnpm lint`, not `pnpm check`, and not a node-env test, since
  Svelte resolves to the SSR runtime there and effects never run.
  `tests/component/{InFlightSegments,FanoutColumns}Reactivity.test.ts` are the
  regression guards, and show the shape such a test needs (happy-dom +
  a real `$effect` subscriber; reading a `$derived` outside an effect owner
  recomputes eagerly and hides the bug).
- **Closing on navigation is `afterNavigate`, never an `$effect` on `page.url`.**
  Kit republishes `page.url` / `page.data` / `page.params` — all `$state.raw` —
  on every commit, `invalidate()` included, and dispatches `afterNavigate` only
  when something navigated. Neither implies the other, and both gaps have
  shipped bugs: an effect reading `page.url` fires on a commit that never
  navigated (the resume refresh closed the mobile drawer the user had just
  opened, re-applied `?model=` over a hand-picked model, re-toasted a finished
  `?link=`), while narrowing the dep to a URL-derived string misses a
  navigation to the href you are already on — `navigate()` assigns the nav's own
  `URL` object in before `root.$set`, so the object is fresh but the value is
  not. `afterNavigate` fires on enter too, and `_invalidate()` never dispatches
  it. Details at the three call sites;
  `tests/component/{MobileDrawerBackgroundRefresh,NewChatUrlModel,SettingsSecurityLinkToast}.test.ts`
  hold the line, and `tests/component/_helpers/kit-runtime-stub.svelte.ts` is
  what lets a test commit and navigate as two separate events.
- **An app resume is TWO events: `visibilitychange` AND a persisted
  `pageshow`.** iOS suspends a backgrounded standalone PWA and restores it from
  the bfcache, and that restore fires `pageshow` only — so anything wired to
  visibility alone silently skips the LONG background waits. That correlates
  perfectly with the work that cares: a completion notification is raised
  precisely because nothing was visible, and the generations slow enough to be
  worth notifying about (a multi-model avatar comparison: minutes on a shared
  GPU) are the ones that get suspended rather than merely hidden. It stranded a
  notification and its icon badge with the user staring at the thread they
  pointed at. The sites that pair the events: the `(app)` layout's app-lock
  check and conversation refresh, the root layout's badge backstop,
  `chat/[id]`'s notification acknowledgment, and `photo-develop-watch.ts`; the
  update check gets the pair from pwa-kit's `watchForUpdates`. A cold launch
  fires NEITHER, so state that only a resume re-derives also needs a mount call
  (the badge has one).
  `tests/component/AppResumeBadgeBackstop.test.ts` holds the line for the badge
  and `AppLockResumeCheck.test.ts` for the `(app)` layout's half.
- **Shiki on the client is route-lazy + grammar-subsetted only.** The
  full shiki bundle is ~500 KB and must stay server-side — that's where
  the persisted post-stream HTML gets its full-coverage highlighting.
  For the live in-flight render, the chat route lazy-loads a tiny
  subset (`shiki/core` + JS regex engine + the `python` and `markdown`
  grammars + the two github themes, ~72 KB gzip) via
  `src/lib/markdown-live-shiki.svelte.ts`. Languages outside those two
  still render as plain `<pre><code>` during streaming and pick up the
  server's full highlight when persistence swaps in. Do NOT pull the
  oniguruma WASM engine or any additional grammars into this client
  path — it costs 50–200 KB raw per grammar and the marginal value
  past Python tails off fast.
- **Don't compress _static assets_ at the reverse proxy.** adapter-node has
  `precompress: true`, so they ship as `.br` + `.gz` on disk and adapter-node
  negotiates via `Accept-Encoding`. Re-compressing at the proxy
  double-compresses. **This does not extend to dynamic responses** — SSR HTML
  and `__data.json` are generated per request and are never precompressed, and
  they're the big ones (a long chat's payload dwarfs the JS bundle). Something
  must compress them: `COMPRESS_DYNAMIC` (see `server/compression.ts`) does by
  default, and a proxy in front passes an already-encoded response through, so
  nothing is compressed twice. It used to default off on the assumption the
  proxy was doing it; read as blanket advice, this bullet once left both sides
  off.
- **Allowlist by numeric GitHub user ID, not username.** Usernames can be
  deleted and re-registered by someone else.
- **Anything `scripts/` reaches must load under plain `node`** — `schema.ts`
  included, which drizzle-kit and Playwright's `global-setup.ts` also load
  outside the Vite build. So: relative imports with a real `.ts` extension, no
  runtime `#lib/….js` (it names a file that only exists as `.ts`), no `$app`
  or `$lib`. The graph follows `import type` too, so it includes client
  modules like `chat-render.ts` that node never runs. `pnpm check` enforces it
  (`scripts/tsconfig.json` is nodenext, plus `scripts/check-node-imports.ts`).
- **A snippet passed to a component shadows a same-named script variable
  inside that component's markup.** `<SettingsPage>{#snippet description()}…`
  made a `bind:value={description}` in the same block bind to the snippet, and
  hydration threw `source.equals is not a function` (custom models page). Name
  the state something else.
- **Tailwind v4, not v3.** Three of v4's changes silently produce no CSS
  instead of erroring, and we've stepped on all three:
  - Important modifier moved from prefix to **suffix**: `mt-0!` is
    correct, `!mt-0` (v3) silently emits nothing.
  - `space-y-*` now sets `margin-block-end` on _every_ child (v3 set
    `margin-top` on subsequent siblings via `* + *`). Closing a gap
    between two specific siblings means overriding `mb-0!` on the
    upper child, not `mt-0!` on the lower one.
  - **`hover:` and `group-hover:` are wrapped in `@media (hover: hover)`.**
    So a control hidden by a bare `opacity-0` and revealed by
    `group-hover:opacity-100` is not "hard to reach" on touch — the reveal
    rule is never emitted, leaving it permanently invisible while it keeps
    its hit area. Hide it with the `can-hover:` variant (`app.css`) instead:
    visible by default, hidden only where a hover can restore it. A `sm:`
    breakpoint is not a fix — a tablet is `sm:`-and-up _and_ `hover: none`,
    which is how two already-"mobile-fixed" sites stayed broken on iPad.
    `tests/unit/hover-reveal-touch-reachable.test.ts` holds the line.
    When something visual doesn't apply, check the generated CSS in
    the inline `<style data-sveltekit>` to confirm Tailwind picked the
    class up — silent no-op is the failure mode here.

## Roadmap

`ROADMAP.md` lists v1.x + v2 items deliberately deferred, each with the
why. Check before starting a "wouldn't it be nice if…" — it's probably
already there with the rationale already worked out.

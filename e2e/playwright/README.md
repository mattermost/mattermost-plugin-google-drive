# Google Drive plugin e2e tests

Playwright tests for the Google Drive plugin. The same specs run against two Googles:

- **Fake Google** (default, every PR): `fake-google/` runs in the compose stack. Mattermost sends
  its outbound HTTPS through the fake's proxy, which answers for the Google hosts in
  `FAKE_GOOGLE_HOSTS` (`docker-compose.yml`) and refuses any other Google host. No accounts or
  secrets. Every request and response is checked against Google's published API specs, trimmed to
  the fields the suite uses; a violation fails the test that caused it (`lib/test.ts`).
- **Real Google** (`npm run test:real`): the test accounts in `.env.local`. Not in CI yet.

## Requirements

- Node 24 (`nvm use` picks it up from the repo's `.nvmrc`). `npm ci` refuses older versions.
- Docker. The Mattermost image is amd64 only; on Apple silicon turn on Docker Desktop's Rosetta
  emulation.
- The plugin bundle: run `make dist` in the repo root first.

## Running

```sh
nvm use
npm ci
npm run server:up        # Mattermost, Postgres and the fake Google on localhost:8065
npm test                 # fake-Google lane
npm run server:down
```

| Command | What it does |
|---|---|
| `npm test` | All specs against the fake Google, except `@visual` |
| `npm run test:real` | All specs against real Google (start the stack with `npm run server:up:real`). Tests whose credentials are missing skip locally and fail in CI |
| `npm run test:visual` | Screenshot baselines (`specs/visual/visual.spec.ts`) on their own pinned stack with a dockerized browser |
| `npm run test:visual-update-snapshots` | Regenerates the baselines; review and commit the PNGs |
| `npm run check` | Type check, ESLint, test-doc lint and the token encryption check |
| `npm run contract:check` | Reports changes in Google's published specs since `fake-google/contract/specs/` was updated (also runs daily in CI) |
| `npm run contract:update` | Regenerates `fake-google/contract/specs/` from Google and `fake-google/contract/operations.json` |
| `npm run google:auth -- owner` | Real lane only: gets a refresh token for a test account into `.env.local` |
| `npm run sweep` | Real lane only: lists leftover `e2e-` files in the test accounts' Drives; `npm run sweep -- --delete` moves them to the Drive trash |

Settings for external servers, real Google and the compose ports are in `.env.example`.

## When the contract fails

The specs in `fake-google/contract/specs/` are generated; don't edit them by hand. Change
`fake-google/contract/operations.json` (the methods, and per schema the fields the plugin sends or
the fake returns) and run `npm run contract:update`.

- **Has a field that Google does not document or `fields` does not list**: if Google documents it,
  add it to that schema's `fields`. Otherwise fix the fake (or the plugin).
- **Not covered by operations.json**: the plugin calls a new method. Add it to `methods` and
  implement it in `fake-google/server.ts`.
- **Mattermost called a host the fake does not answer for**: add the host to `FAKE_GOOGLE_HOSTS`
  in `docker-compose.yml` and route it in `fake-google/server.ts`, then recreate the stack
  (`npm run server:down && npm run server:up`) so the certificate covers it.

## Upgrade tests

Setting `E2E_UPGRADE_FROM` turns the run into an upgrade test: install an earlier release, create
data through it, upload the bundle in `dist/` over it, and check that the data still works. It
catches stored data the new build can no longer read, tokens that no longer decrypt, watch channels
that stop delivering, and settings lost in the upgrade. The specs live in `specs/upgrade/`; a
normal `npm test` never runs them, and an upgrade run runs nothing else. Fake Google only.

```sh
make dist                              # from the repo root (on macOS with GNU tar)
npm run server:up
E2E_UPGRADE_FROM=latest npm test       # or a release tag, e.g. E2E_UPGRADE_FROM=v2.0.0
```

**Which release.** `latest` is the newest published, non-prerelease release with the same major
version as the build and not newer than it (not GitHub's "Latest" flag, which can point at another
major). An explicit tag must meet the same rules, and its `min_server_version` must fit the test
server, or the run fails. The `linux-amd64` bundle is downloaded from GitHub into
`results/upgrade/`. Set `GH_TOKEN` or log in with `gh` to avoid the unauthenticated rate limit.

**Which version the build has.** `make dist` takes the version from git tags: a tagged commit gets
its tag, any other commit the latest reachable tag plus `+<hash>`. Semver ignores the hash, so on
master the build usually has the same version as the latest release (e.g. `2.0.0` →
`2.0.0+4e28988`). The run still replaces the release's code with the new code over the release's
data, and the report annotates it `relaxed`. A build tagged past the release is `strict`.

| Project | Does |
|---|---|
| `upgrade-seed` | Installs the release with the fake's OAuth client and non-default rate limits, and lets it generate the encryption key. Connects the owner through Google sign-in and consent (with a 5-second access token, so the new build has to refresh it), starts the owner's notifications and gets a comment DM through the watch channel, and starts connecting the collaborator without finishing. Writes what it created to `results/upgrade/upgrade-state.json`. |
| `upgrade-apply` | Uploads `dist/` over the release and enables it without touching the settings. Checks the running version is the `dist/` bundle's, in the same major and not older, and that the server logged no plugin errors during the upgrade (read from the `docker compose` logs). |
| `upgrade-verify` | `specs/upgrade/verify/`: the owner is still connected and creating a file works, with a refresh of the stored token; the collaborator's half-done connection completes; a new comment on the seeded file and a new share arrive through the release's watch channel, the seeded comment is not posted again, and replying works; the settings and the generated encryption key are unchanged; the bot and its DM channel are the same; the slash command and the upload post action work. |
| `upgrade-cleanup` | The seed's teardown, also after a failure: stops the owner's watch channel, disconnects both users and trashes the run's Drive files. |

The seed creates everything through the release's own flows, never with the KV helpers in
`lib/kv.ts` (they write the current format, which would hide a format change). It only uses them to
forget what an earlier run left and to read values back. `OnActivate` runs no data migrations; it
fills in unset settings (`EncryptionKey`, `QueriesPerMinute`, `BurstSize`) and ensures the bot,
which the settings and bot checks cover. If a change adds a migration, add a verify spec that checks
the migrated data.

The upgrade run reinstalls the plugin on the stack, so don't run it while another run uses the
same stack. To run it next to the normal stack, give it its own compose project and ports:

```sh
export COMPOSE_PROJECT_NAME=gdrive-plugin-e2e-upgrade MM_PORT=8067 FAKE_GOOGLE_PORT=8082 E2E_DB_PORT=5435
export PW_BASE_URL=http://localhost:8067 FAKE_GOOGLE_URL=http://127.0.0.1:8082 E2E_DATABASE_URL=postgres://mmuser:mostest@localhost:5435/mattermost_test
npm run server:up && E2E_UPGRADE_FROM=latest npm test
```

CI runs it in `.github/workflows/e2e-upgrade.yml`: daily, on demand (with a `from` input), and on
PRs that touch stored data or the suite. It doesn't block merges yet.

## Visual baselines

The committed baselines were rendered on arm64 (an Apple silicon Mac, because amd64 Chromium under
Docker Desktop's Rosetta emulation never finishes loading Mattermost). They match CI's amd64
renders with Playwright's default threshold (checked 2026-11-06). The `visual` job stays
`continue-on-error` until it has a longer track record. If it starts reporting anti-aliasing
diffs, regenerate the baselines on an amd64 machine and commit those PNGs.

## Writing tests

Follow the Mattermost Playwright conventions (mattermost-server `e2e-tests/playwright`):

- Import `test` and `expect` from `lib/test.ts`.
- No locators or raw clicks in specs: they go in page objects in `pages/`. ESLint enforces this.
- A JSDoc block with `@objective` (and `@precondition` when setup isn't the default) before each
  test, `// #` comments for actions and `// *` for checks, and `{tag: '@google_drive'}`.
  `npm run lint:test-docs` enforces this.
- Name Google files with `e2eFileName()` so cleanup finds them.

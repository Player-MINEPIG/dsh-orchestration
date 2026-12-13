# Current product verification

Follow the [development and release workflow](DEVELOPMENT.md). Daily feature PRs target `dev` and require `PR checks` and `PR flow`, with an up-to-date head. `PR flow` rejects PR releases to `main` and branches from other repositories.

Ordinary device deployment follows the [deployment procedure](DEVELOPMENT.md#deploy-to-devices). Reuse a suitable verified GitHub package. If a package artifact is missing, build and check its public package entries from committed source with `node scripts/ci/deployment-package.mjs` in a matching dev workflow context. Version preparation and full release verification are not automatic deployment prerequisites. The current manual `verify` workflow runs the complete suite described below.

A non-documentation push to `dev` runs `Deployment package`: build, pack task-system/JEV, verify public entries are shipped, and preserve archives plus source SHA/version/SHA-256 records in `deployment-package-<SHA>-<run ID>-<attempt>` for 30 days. Documentation-only pushes do not run packaging. This workflow does not deploy devices. Package and release verification use separate concurrency groups.

`PR checks` always runs the CI routing, selection and release safety contracts without installing dependencies. It selects related Linux suites from the complete merge-base diff (including deletions/renames). Documentation and CI-controller changes need only these lightweight contracts; registered test edits select their suite; UI source selects UI/browser; backend source selects core/native/official; JEV, dashboard, task-pack and management changes select their own suites. Explicit shared dependency/build changes conservatively select the product Linux suites and installed-package acceptance. Unmapped paths use a build smoke check and are listed for review of any additional applicable verification. Runtime prompt Markdown under source is treated as product behavior. Known UI clients select corresponding browser groups; JEV/dashboard select their active-surface browser group. The selected plan is printed in the job summary. CI-controller edits must also be reviewed and exercised against their affected routing/package behavior.

Changes to retained plugin source, package manifests or the runtime installer also select the fixed RC1 and alpha.3 host checks. Documentation, unrelated consumers and CI-controller edits do not select it. The smoke has its own changed-path selection test.

Manual `verify` on an exact dev head runs complete Linux/macOS core and native checks, UTC browser/UI and installed-package acceptance, including both host checks. Only after all pass and the candidate artifact is uploaded does the workflow write `Full CI` to that commit. `release-candidate-<SHA>-<run ID>-<attempt>` preserves `candidate.json`, successful receipts and the exact installed tarballs with SHA-256 hashes; repeated task-system packs must have identical bytes.

Manual `promote` must run trusted `main` code and reuse that successful verification artifact. It accepts a short summary, plain-text device record and actual user confirmation evidence. The controller adds candidate/package/operator metadata, uploads the detailed record and exact short tag text, and verifies that artifact before writing `Release approved` and atomically fast-forwarding main with a version tag derived from the tested package. The tag body contains only the summary and Full CI link; each promotion attempt retains its detailed artifact for 90 days. These are commit statuses bound to GitHub Actions, distinct from job names. CI cannot independently prove physical-device testing or a user's external confirmation. No workflow deploys packages or changes device configuration. See the release workflow for version preparation before full CI, text input limits, and the narrowly scoped owner fallback if GitHub denies bot pushes of workflow changes.

The Ubuntu UI job uses the runner's [preinstalled Google Chrome](https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2404-Readme.md) through Playwright's [Chrome channel](https://playwright.dev/docs/browsers#google-chrome--microsoft-edge). It verifies the executable and saves its version to `browser-version.txt` in the job artifacts. CI does not download Chromium or run `apt` for browser dependencies. Chrome follows the runner image version, so it is not the same pinned binary as Playwright's bundled Chromium. All browser scenarios run in UTC and fail if Chrome is missing or incompatible.

Local commands below use bundled Chromium by default. To use an installed Google Chrome locally, set `DSH_BROWSER_CHANNEL=chrome` for `npm run test:browser`; skip the browser-install command in that case. npm dependency installation remains necessary, and `setup-node` already caches npm downloads. Official DSH runtime and installed-package checks retain their existing installation steps.

Use Node 24.22.3 and OpenSSL. RC1 requires Node `^24.22.3 || >=26.13.1`. Start with `npm ci --ignore-scripts`.

| Entry | Required behavior |
|---|---|
| `npm run test:core` | Durable tasks, runs and reports; project/workflow/schedule state; registration; exact authority, claims, recovery, workspace grants and authenticated transport |
| `npm run test:native` | Real Loader, AgentLoop, native presets and tools; executor model policy; project context, task returns and cancellation boundaries |
| `npm run test:ui` | Settings codecs/CAS and permissions; planner/executor views; task and workflow pages; local reminder metadata |
| `npm run test:official` | Pinned official PTC, permission/profile, workspace registry and Remote/Typert contracts |
| `npm run test:browser` | Real React settings, isolated service-backed reminder confirmation/withdrawal, and unchanged text selection during polling |
| `npm run test:distribution` | Core package tarball install, persistent three-role boot, offline native use, uninstall and retained ledger/recovery data |
| `npm run test:hosts` | Official RC1 and alpha.3 tarball installation and WebHost boot; core native execution, finite permissions, responsible-session returns/checks, cold session titles, per-message media model selection, JEV service/tool/settings and missing optional Codex isolation |
| `npm run test:jev`, `test:dashboard`, `test:task-pack`, `test:management` | Current model service and shipped consumers/task-pack exports |

`npm run check` builds and runs every row except browser, distribution and the host checks. PR checks use only the related Linux suites above. Manual release verification runs core and native independently on Linux and macOS, browser/UI in UTC, and installed-package acceptance on Linux. All jobs are required for a successful workflow; there is no deployment job.

UTC is the routine UI environment. Core tests still explicitly exercise IANA time zones, including Asia/Shanghai day boundaries and Australia/Melbourne daylight-saving schedules in `schedule-window.test.mjs` and `scheduled-plans.test.mjs`. This does not verify every non-UTC browser display; use a focused browser check or real-device acceptance for those cases.

To reproduce product coverage on a local OS (release verification additionally runs core/native on both Linux and macOS):

```sh
npm ci --ignore-scripts
npm run check
npx playwright install --with-deps chromium
TZ=UTC npm run test:ui
TZ=UTC npm run test:browser
npm run test:distribution
npm run test:hosts
```

For an optional non-UTC UI/browser check, run `TZ=Australia/Melbourne npm run test:ui` and `TZ=Australia/Melbourne npm run test:browser` after the same preparation.

For a focused suite, first run `npm run build && npm run build:fixtures`. The official entry prepares its pinned runtime automatically. `npm run setup:runtime` prepares it explicitly. `DSH_CI_RUNTIME_ROOT` selects an isolated installation directory; the default is `.runtime/official-dsh-0.2.1-rc.2`. It contains both the official CLI and web application presets/services. Tests do not use a personal DSH profile or CLI path.

`npm run test:host-smoke` defaults to 0.3.0-rc.1. CI runs it for both RC1 and alpha.3 via `npm run test:hosts`. Each host caches its own installation at `$RUNNER_TEMP/dsh-official-host-smoke/<version>` in CI, or `~/.cache/dsh-official-host-smoke/<version>` locally. This keeps workspace development dependencies out of module lookup and the executable runtime outside Linux sandbox private `/tmp` mounts. Runtime and plugin dependency preparation can download packages. The official plugin manager then removes and reinstalls the same tarballs offline before the host starts. All model operations use the registered offline adapter. Set `DSH_SMOKE_RUNTIME_ROOT` to an existing installation to reuse its runtime. To test one older runtime, use the matching version and installation.

```sh
DSH_SMOKE_VERSION=0.2.3-alpha.3 npm run test:host-smoke
DSH_SMOKE_VERSION=0.2.1-rc.2 DSH_SMOKE_RUNTIME_ROOT=/absolute/path/to/rc2-installation npm run test:host-smoke
```

The receipt records runtime version, package SHA-256 values and completed stages in `.runtime/ci-results/core-host-smoke-<version>.json`. Every host uses a disposable DSH home and deterministic model adapter. Optional external Codex execution needs a compatible official provider package; missing packages leave ordinary tasks available and keep the configured backend bindings unavailable. A restored root-only PTC capability snapshot grants no additional SDK bindings after a preset or plugin change. Result reception can complete as text; new tool work needs a current authorized scope. Legacy finite capability masks and expired parent leases remain enforced.

`tests/ci/suites.json` assigns every `.test.mjs` in the task package, its remote tests, `tests/dsh` and `tests/settings` exactly once. The runner rejects missing, duplicate and removed entries, so new tests cannot be silently omitted. It limits concurrent test files to four. Fixtures publish and refresh synthetic model catalogs through the actual catalog protocol, configure explicit execution roots/presets, and retain the production permission and admission checks.

Eight old settings tests that manually emulated React hook indices were replaced by real browser actions against the current staged-save and local-workspace-grant UI. Pure codec, CAS, identity and permission tests remain. String-backed task-page tests use a renderer stand-in for presentation assertions; the mandatory browser suite separately verifies DOM identity and native selection. Old automatic-default-workspace and heartbeat-model-list fixtures are migrated to managed execution directories and the model catalog/default policy. Historical persisted-run compatibility is tested explicitly where still supported. The old `test:settings:official` name now aliases the current official suite.

`node --test tests/ci/*.test.mjs` verifies PR routing, release input/receipt validation and actual local Git atomic-push behavior. These tests always run in `PR checks`, and in the Core job during full release verification.

Logs and JSON receipts are written under `.runtime/ci-results` and uploaded even after failure. Browser fixtures include failure screenshots and per-group results. Set `DSH_BROWSER_OUTPUT` to override the browser output path, or `DSH_CI_RESULTS_DIR` for distribution receipts. Only synthetic data belongs in these artifacts.

The repository no longer builds, installs or distributes a channel adapter. Generic channel contracts and delivery evidence remain covered by the task suite. The test-only policy helpers in `tests/fixtures/decision-engine` compile into ignored test output and are not installed by the current packages.

# DSH Orchestration

Configurable task management mounted inside DeepSeek Harness. A stable task keeps multiple runs, sessions, reports, revisions and artifacts. User-defined templates and schedules use the same ledger and lifecycle. Planner, executor and combined roles compose through explicit permissions and authenticated peer protocols.

The core plugins support **DeepSeek Harness 0.2.1-rc.2, 0.2.3-alpha.3 and the 0.3.0 RC series**. [RC4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4) requires Node `^24.22.3 || >=26.13.1`. Other DSH versions are not verified. The TLS fixture test also uses the system OpenSSL executable. All plugins attach to a DSH host; an external supervisor may keep that host alive. The plugins do not install their own OS services or manage platform updates.

## Core plugins

| Package | Independent use inside DSH |
|---|---|
| [Task and Remote Execution Suite](packages/task-system/README.md) | Durable task configuration, history, execution, observation, scheduling and optional authenticated remote peers; useful without decisions or channels |
| [JEV shared model service](packages/jev/README.md) | Provider/model management and typed calls for any consumer; System One APIs and ordinary models through DSH |
| [WebUI](dashboard/README.md) | Portable read-only consumer of the same TaskLedger, with timestamped private snapshot export |

The active installation packages are `dsh-jev-plugin` and `@dsh-task/task-system`; the task suite is useful without a model service. Remote coordination ships inside the task suite and is explicitly mounted through its `/remote` export. Channel integrations use the public `/channels` contracts; this repository ships no channel transport adapter. See the [boundary and upstream reuse assessment](docs/PLUGIN-BOUNDARIES.zh-CN.md) and [JEV replacement migration](docs/JEV-MIGRATION.zh-CN.md).

Role profiles, protocol types, task templates and the WebUI are not presented as extra dependency-only runtime plugins. Plugin independence means useful installation and lifecycle within a host, not a separate daemon.

## Build and verify

Develop on a feature branch from `dev`, then open a PR to `dev`. After an update passes applicable gates and enters `dev`, automatically attempt [ordinary deployment](docs/DEVELOPMENT.md#deploy-to-devices) to `aws-vps` and `MBP`, which follow `dev`, unless the user excludes it. `PC_AU` follows formally promoted `main`. Documentation, rules and CI-process changes require no device deployment. Skip busy nodes and report them. Ordinary deployment reuses an exact GitHub package without automatic version preparation or formal release. For a user-requested formal release, verify a fixed dev SHA with full CI, test its retained packages on real devices, and obtain explicit user confirmation. Prepare package versions once per formal release before testing; ordinary feature PRs do not each bump versions. The release workflow fast-forwards `main` to the tested SHA and derives its version tag. Detailed acceptance stays in Actions artifacts; the tag contains a short summary and CI link. Follow the [development and release workflow](docs/DEVELOPMENT.md) before changing code or integrating a PR.

Use Node 24.22.3 and the system OpenSSL executable:

```sh
npm ci --ignore-scripts
npm run check
npx playwright install --with-deps chromium
npm run test:browser
npm run test:distribution
npm run test:host-smoke
```

`check` builds the task suite and runs the core ledger/protocol, native DSH integration, UI contracts, official runtime, JEV, read-only dashboard, shipped task packs and management tests. It prepares an isolated pinned DSH 0.2.1-rc.2 installation for the official tests. The mandatory browser checks exercise real React settings, executor reminders and polling text selection; distribution checks install, boot and remove the built core packages while verifying retained data. Daily PRs run lightweight CI safety contracts plus suites selected by changed paths. Non-documentation dev pushes produce ordinary deployment archives after build/package checks. Full release verification runs every suite, Linux/macOS core and native checks, and UTC browser coverage. See [CI coverage and commands](docs/CI.md).

Tests use disposable local records, credentials and deterministic model fixtures. They do not require live channel/JEV/model calls or production machines. No CI job deploys to a device.

`test:host-smoke` installs the built task-system and JEV tarballs in a disposable official 0.3.0-rc.4 host. It verifies default plugin activation, offline native execution, finite tool permissions, result delivery, manual checks, session titles, per-message media model selection, live JEV settings and missing optional Codex handling. To reuse an installed runtime, run `DSH_SMOKE_RUNTIME_ROOT=/absolute/path/to/dsh-installation npm run test:host-smoke`. The directory must contain `package.json` and `node_modules`; personal profiles are not read. See [CI commands](docs/CI.md) for previous host versions and compatibility limits.

For a runnable offline native example, see [the DSH integration guide](docs/dsh-integration.md) and `tests/dsh/demo-local.mjs`. It uses a deterministic model fixture, visibly labeled as such.

Pack each built plugin directory with `npm pack` and install the tarball using `dsh plugin --profile <profile> add <tarball>`. The native task profile is base-backed and persistent; the shipped headless runner is a different, one-shot composition. Follow package setup for real model adapters, existing credentials, node scopes and optional channels.

The optional trusted-network mode supports an explicit exact-IP snapshot and scoped peer permissions without separate signing keys. It is disabled by default; see the remote plugin configuration and security model.

## One ledger and explicit evidence

Point both `DSH_TASK_DATABASE` and the WebUI `--ledger` setting at the intended database. The private development instance uses `.runtime/tasks.sqlite`, excluded from Git and package artifacts. Static exports carry their observation cutoff and stale status; they do not claim to synchronize all internal agents automatically.

Observed work is captured before admission and never dispatched merely because it was observed. A separately authorized new request can continue an existing objective while retaining its prior evidence. Task results, report validity, partial-review status, finalized artifacts and message delivery remain distinct.

Cancelling a run does not cancel other runs of the same task. Cancellation resources remain held until actual quiescence is acknowledged. Uncertain effects require reconciliation; restart never blindly resends a workload. Similar reports remain separate records, while exact operation replay returns the original receipt.

## Configure and extend

[Example task types](examples/README.md) show daily review, game-daily and a third unrelated workflow using one template/schema contract. Define source adapters, normalization, validation and presentation through reviewed host code; task configuration selects capabilities but does not grant credentials or executable permissions.

[Workspace provisioning](packages/task-system/README.md) creates actual directories under explicit roots. Model answers can recommend reuse or creation, but physical provisioning and final execution policy remain deterministic host responsibilities. [Host delegation](examples/host-delegation.AGENTS.md) illustrates optional local specialist/Codex delegation without a dedicated backend or self-maintenance plugin.

## Review material

- [中文评阅入口](docs/RELEASE-REVIEW.zh-CN.md)
- [Current 0.2.0 validation](docs/validation/0.2.0-checks.json)
- [Security boundaries](docs/SECURITY.md)
- [Migration](docs/MIGRATION.md)
- [Requirement correspondence](docs/PARITY.md)
- [Architecture comparison and validation limits](docs/architecture/README.md)
- [DSH runtime integration and verification](docs/dsh-integration.md)
- [Optional Cloudflare Tunnel Web and signed node access](docs/cloudflare-tunnel.md)
- [Responsible-session task check-ins and transitions](docs/task-checkins.md)
- [Open-source and awesome-list preparation](docs/AWESOME-CHECKLIST.md)

The deliverable is private. Public repository visibility, npm publishing and awesome-list submission are separate actions. Real-browser visual checks, live integrations, remote GitHub CI and OS deployment are reported separately from local code tests; a passing local suite does not imply those checks passed.

Historical policy/planning regression helpers live only in `tests/fixtures/decision-engine`; they are compiled into ignored test output and cannot be installed as a plugin. Retired decision UI and prototype entrypoints have been removed. Version validation records remain historical evidence.

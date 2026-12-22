import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DSH_RC_VERSION, DSH_VERSION, ensureOfficialRuntime } from '../../scripts/ci/runtime-install.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const version = process.env.DSH_SMOKE_VERSION ?? DSH_RC_VERSION;
const legacyTools = version === DSH_VERSION;
const runtime = ensureOfficialRuntime({ version, root: process.env.DSH_SMOKE_RUNTIME_ROOT ?? join(process.env.RUNNER_TEMP ?? join(homedir(), '.cache'), 'dsh-official-host-smoke', version) });
const requireRuntime = createRequire(join(runtime.root, 'package.json'));
const runtimeModule = name => import(pathToFileURL(requireRuntime.resolve(name)));
const scratch = mkdtempSync(join(tmpdir(), 'dsh-core-host-smoke-'));
const resultsDirectory = resolve(process.env.DSH_CI_RESULTS_DIR ?? join(repository, '.runtime/ci-results'));
const receipt = { ok: false, version, packages: [], checks: [] };
const originalEnvironment = { ...process.env };
const env = { ...process.env, DSH_HOME: join(scratch, 'home'), DSH_AGENTS_HOME: join(scratch, 'agents'), DSH_TELEMETRY_DISABLED: '1', npm_config_cache: join(scratch, 'npm-cache'), npm_config_update_notifier: 'false' };
for (const key of Object.keys(env)) if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i.test(key)) delete env[key];
const profile = 'core-host-smoke';
const profileDirectory = join(env.DSH_HOME, 'profiles', profile);
const check = name => { receipt.checks.push(name); console.log(`Passed: ${name}`); };
function run(command, args, cwd = scratch) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 180000 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}
let ctx;
try {
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  const { initializeProfileFromDefault, runProfile } = await runtimeModule('@deepseek-ai/dsh/profile-boot');
  initializeProfileFromDefault(profile, 'web', env.DSH_HOME);
  for (const packagePath of ['packages/task-system', 'packages/jev']) {
    const manifest = JSON.parse(readFileSync(join(repository, packagePath, 'package.json'), 'utf8'));
    const { satisfies } = createRequire(requireRuntime.resolve('@deepseek-ai/dsh-app-boot'))('semver');
    // Numeric prerelease identifiers precede the first nonnumeric identifier, "-".
    for (const version of ['0.3.0-rc.0', '0.3.0-rc.1', '0.3.0-rc.4', '0.3.0-rc.99']) {
      assert.ok(satisfies(version, manifest.engines.dsh), version);
      for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
        if (name.startsWith('@deepseek-ai/dsh-')) assert.ok(satisfies(version, range), name);
      }
    }
    for (const version of ['0.3.0-beta.1', '0.3.0-rc.beta', '0.3.0-rc1', '0.3.0', '0.3.1-rc.1']) {
      assert.equal(satisfies(version, manifest.engines.dsh), false, version);
    }
    const pack = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', scratch], join(repository, packagePath)))[0];
    const archive = join(scratch, pack.filename);
    receipt.packages.push({ name: pack.name, version: pack.version, sha256: createHash('sha256').update(readFileSync(archive)).digest('hex') });
    run(process.execPath, [runtime.bin, 'plugin', '--profile', profile, 'add', archive]);
    run(process.execPath, [runtime.bin, 'plugin', '--profile', profile, 'remove', pack.name]);
    run(process.execPath, [runtime.bin, 'plugin', '--profile', profile, 'add', archive, '--offline']);
  }
  check('official plugin manager installed both tarballs offline');
  const patches = [
    { id: 'webserver', config: { host: '127.0.0.1', port: 0, compression: 'none' } },
    { id: 'session-title-llm', disabled: true },
    { id: 'agent-default-model', config: { provider: 'test-offline', model: 'script' } },
    { id: 'task-system', config: { nodeId: 'local', databasePath: join(scratch, 'tasks.sqlite'), keepAlive: false, schedulerEnabled: false, autoExecute: false, projectAgentOptions: { provider: 'test-offline', model: 'script' } } },
    { id: 'jev', config: { provider: 'native', nativeProvider: 'test-offline', model: 'script', dataDir: join(scratch, 'jev') } },
    { insert: [
      { id: 'smoke-task-pack', name: '@dsh-task/task-system/task-pack/plugin', config: { artifactDirectory: join(scratch, 'artifacts') } },
      { id: 'smoke-activity', name: '@dsh-task/task-system/activity/plugin' },
      { id: 'smoke-quota', name: '@dsh-task/task-system/task-pack/quota/plugin', config: { enabled: false } },
      { id: 'smoke-approval', name: '@dsh-task/task-system/approval-bridge', config: { enabled: false } },
      { id: 'smoke-remote', name: '@dsh-task/task-system/remote', config: { nodeId: 'local', statePath: join(scratch, 'remote.sqlite'), paused: true, exposeHttp: false } },
    ] },
  ];
  writeFileSync(join(profileDirectory, 'cordis.patch.yml'), JSON.stringify(patches));
  const { createLaunchEnvironmentSnapshot } = await runtimeModule('@deepseek-ai/dsh-launch-environment');
  ({ ctx } = await runProfile({ profile, patchFiles: [], args: ['--no-open'], environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: env }]) }));
  for (const id of ['task-system', 'task-system-settings', 'task-local-codex', 'project-registration', 'jev', 'smoke-task-pack', 'smoke-activity', 'smoke-quota', 'smoke-approval', 'smoke-remote']) {
    const entry = [...ctx.loader.entries()].find(item => item.options.id === id);
    assert.equal(entry?.fiber?.state, 2, `${id} must be active in the real host`);
  }
  assert.ok(ctx.taskSystem.native);
  assert.ok(ctx.taskPluginSettings);
  assert.ok(ctx.remoteExecution);
  assert.equal(ctx.remoteExecution.config.paused, true);
  assert.equal(ctx.taskSystem.config.officialBackends.length, 0);
  assert.equal(ctx.get('localCodex'), undefined, 'the default-disabled Codex entry must not start a CLI');
  for (const name of ['task_query', 'jev', 'legacy_report_prepare', 'activity_sources_read', 'activity_report_prepare']) assert.ok(ctx.tools.get(name), name);
  assert.equal((await ctx.quotaMonitor.tick()).status, 'disabled');
  check('default entries, optional task packs and paused remote activated');

  const { ScriptedModel } = await import('./scripted-model.mjs');
  const answers = JSON.stringify({ answers: { q: { type: 'choice', choice: 'a' } } });
  const outcome = { outcome: 'success', summary: 'Offline compatibility verified', reportTitle: 'Host smoke', reportBody: 'The installed plugin completed its owned offline execution.' };
  const inputPath = join(scratch, 'offline-input.txt');
  writeFileSync(inputPath, 'Synthetic offline file read');
  const nativeReply = finite => options => {
    if (options.tools.some(tool => tool.name === 'run_code')) return {
      name: 'run_code', args: {
        code: `${finite ? "try { await tools.smoke_forbidden_effect({}) } catch (error) { console.log(String(error)) }\n" : ''}console.log(await tools.read({file_path:${JSON.stringify(inputPath)}})); console.log(await tools.task_submit_result(${JSON.stringify(outcome)}));`,
        description: 'Verify isolated offline task permissions',
      },
    };
    if (finite) { model.script.unshift({ name: 'task_submit_result', args: outcome }); return { name: 'smoke_forbidden_effect', args: {} }; }
    return { name: 'task_submit_result', args: outcome };
  };
  const model = new ScriptedModel([answers, answers, nativeReply(false), nativeReply(true)]);
  ctx.llm.registerAdapter(['test-offline'], model);
  const request = { state: 'Synthetic offline background', questions: { q: { type: 'choice', instructions: 'Choose A', criteria: { a: 'A', b: 'B' } } } };
  assert.equal((await ctx.decisionModels.ask(request)).answers.q.choice, 'a');
  const toolSignal = new AbortController().signal;
  const toolResult = !legacyTools
    ? (await ctx.tools.execute({ calls: [{ type: 'tool-call', id: 'smoke-jev', name: 'jev', arguments: JSON.stringify(request) }], signal: toolSignal })).results[0].result
    : await ctx.tools.execute({ callId: 'smoke-jev', name: 'jev', arguments: request, signal: toolSignal });
  assert.equal(toolResult.isError, false);
  check('JEV shared service and tool use the registered offline DSH model');

  const descriptor = ctx.settings.describe({ redactSecrets: true }).find(item => item.ns === 'jev');
  assert.ok(descriptor, 'JEV settings must be described by the host');
  await ctx.settings.mutate('jev', [{ op: 'set', path: ['enabled'], value: false }], descriptor.revision);
  await assert.rejects(ctx.decisionModels.ask(request), /disabled/i);
  const disabled = ctx.settings.describe({ redactSecrets: true }).find(item => item.ns === 'jev');
  await ctx.settings.mutate('jev', [{ op: 'set', path: ['enabled'], value: true }], disabled.revision);
  check('JEV settings mutations change the live shared service');

  let forbiddenEffects = 0;
  const { defineTool } = await runtimeModule('@deepseek-ai/dsh-tools');
  ctx.tools.register(defineTool({ name: 'smoke_forbidden_effect', description: 'Synthetic denied side effect', parameters: {}, output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }, execute: async () => { forbiddenEffects++; return { changed: true }; } }));
  const ledger = ctx.taskSystem.ledger;
  ctx.taskSystem.executionDirectories.save({ root: scratch, expectedRevision: 0 });
  ledger.registerNode('smoke-node', { nodeId: 'local', roles: ['both'], models: [{ provider: 'test-offline', model: 'script', reasoningEfforts: [] }], capabilities: [], workspaceIds: [], enabled: true, lastSeenAt: new Date().toISOString() });
  const task = ledger.createTask('smoke-task', { title: 'Installed offline task' }).value;
  const runRecord = ledger.createRun('smoke-run', { taskId: task.taskId, route: { nodeId: 'local', provider: 'test-offline', model: 'script', requiredCapabilities: [] } }).value;
  const claim = ledger.claim('smoke-claim', { runId: runRecord.runId, nodeId: 'local', ttlMs: 10000 }).value;
  const result = await ctx.taskSystem.native.execute(claim);
  if (result.run.state !== 'succeeded') {
    const session = await ctx.sessionPersistence.open(result.sessionId, 'read');
    try { receipt.nativeFailure = { result, modelRequests: model.requests.length, events: (await session.read()).events.filter(event => ['turn/end', 'tool/result', 'tool/ptc-dispatch'].includes(event.type)) }; } finally { await session.close(); }
  }
  assert.equal(result.run.state, 'succeeded');
  assert.equal(ledger.getTask(task.taskId).state, 'completed');
  assert.equal(ledger.history(task.taskId).reports.length, 1);
  check('installed task core completes and persists an owned offline execution');
  const finite = ledger.createTask('smoke-finite-task', { title: 'Finite tool policy', policy: { allowedTools: ['read'] } }).value;
  const finiteRun = ledger.createRun('smoke-finite-run', { taskId: finite.taskId, route: { nodeId: 'local', provider: 'test-offline', model: 'script', requiredCapabilities: [] } }).value;
  const finiteClaim = ledger.claim('smoke-finite-claim', { runId: finiteRun.runId, nodeId: 'local', ttlMs: 10000 }).value;
  assert.equal((await ctx.taskSystem.native.execute(finiteClaim)).run.state, 'succeeded');
  assert.equal(forbiddenEffects, 0, 'a finite policy must deny the binding before its side effect');
  check('finite task policy rejects forbidden tool effects under the default preset');

  const requireInstalled = createRequire(join(profileDirectory, 'package.json'));
  const titles = await import(pathToFileURL(requireInstalled.resolve('@dsh-task/task-system/session-titles')));
  const { SessionId } = await runtimeModule('@deepseek-ai/dsh-session');
  const readSession = async id => {
    const handle = await ctx.sessionPersistence.open(SessionId(id), 'read');
    try { return (await handle.read()).events; } finally { await handle.close(); }
  };
  const coldSession = SessionId('smoke-cold-session');
  const handle = await ctx.agents.create({ sessionId: coldSession, meta: { cwd: scratch }, agentOptions: { provider: 'test-offline', model: 'script' } });
  await ctx.sessions.flush(handle.agent.session);
  await handle.dispose();
  const names = await titles.backfillTaskSessionTitles(ctx, [{ sessionId: coldSession, taskId: task.taskId, runId: runRecord.runId, title: 'Cold session smoke' }]);
  assert.equal(names[0].status, 'named');
  const beforeRetry = await readSession(coldSession);
  const [retry] = await titles.backfillTaskSessionTitles(ctx, [{ sessionId: coldSession, taskId: task.taskId, runId: runRecord.runId, title: 'Do not replace' }]);
  assert.equal(retry.status, 'existing-title');
  const { readStoredInbox } = await import(new URL('./host-session.js', pathToFileURL(requireInstalled.resolve('@dsh-task/task-system/plugin'))));
  const inbox = await readStoredInbox(ctx, coldSession);
  assert.deepEqual(inbox['next-turn'], []);
  assert.deepEqual(inbox['next-step'], []);
  assert.deepEqual(await readSession(coldSession), beforeRetry);
  check('cold title repair is idempotent and reading the stored inbox leaves the session untouched');

  const responsible = await ctx.agents.create({ sessionId: SessionId('smoke-responsible'), meta: { cwd: scratch }, agentOptions: { provider: 'test-offline', model: 'script' }, setup: async scoped => { await scoped.get('agentPresets').mount(scoped); } });
  const responsibleTask = ctx.taskSystem.withDispatchOrigin(responsible.agent, () => ledger.createTask('smoke-responsible-task', { title: 'Responsible session return' }).value);
  const origin = responsibleTask.dispatchOrigin;
  await ctx.sessions.flush(responsible.agent.session);
  await responsible.dispose();
  let laterEffects = 0;
  ctx.tools.register(defineTool({ name: 'smoke_later_effect', description: 'A capability introduced after the origin snapshot', parameters: {}, output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }, execute: async () => { laterEffects++; return { changed: true }; } }));
  model.script.push(options => options.tools.some(tool => tool.name === 'run_code')
    ? { name: 'run_code', args: { code: 'try { await tools.smoke_later_effect({}) } catch (error) { console.log(String(error)) }', description: 'Verify the frozen return permission mask' } }
    : { name: 'smoke_later_effect', args: {} }, 'The offline child result was received.');
  const returned = { messageId: 'smoke-return', taskId: task.taskId, nodeId: 'local', sessionId: origin.sessionId, completion: { eventId: 'smoke-return', origin, runId: runRecord.runId }, text: 'Synthetic completed child report; receive it without starting new work.' };
  await ctx.taskSystem.taskReturns.deliver(returned);
  assert.equal(laterEffects, 0);
  const returnEvents = await readSession(origin.sessionId);
  assert.match(JSON.stringify(returnEvents), /outside the original session capability mask/);
  assert.equal(returnEvents.filter(event => event.type === 'user/message' && event.data.source.kind === 'dsh-task-result').length, 1);
  check('a cold responsible session receives its result without inheriting later tool grants');

  await ctx.taskSystem.projects.actOnTask({ action: 'check', commandId: 'smoke-manual-check', taskId: responsibleTask.taskId, expectedVersion: ledger.taskActionState(responsibleTask.taskId).version, runId: null, confirmationRevision: 1 });
  const manual = ledger.pendingSessionMessages('local', { kind: 'continuation' }).find(message => message.checkIn);
  assert.ok(manual, 'the real task action must queue its bounded manual check');
  const beforeRuns = ledger.snapshot().runs.length;
  model.script.push(options => options.tools.some(tool => tool.name === 'run_code')
    ? { name: 'run_code', args: { code: `try { await tools.smoke_later_effect({}) } catch (error) { console.log(String(error)) } console.log(await tools.task_checkin({action:'status',taskId:${JSON.stringify(responsibleTask.taskId)}}));`, description: 'Inspect only the authorized task status' } }
    : { name: 'task_checkin', args: { action: 'status', taskId: responsibleTask.taskId } }, 'The bounded manual task check completed.');
  const manualReceipt = await ctx.taskSystem.taskReturns.deliver(manual);
  ledger.completeSessionMessage('smoke-manual-ack', { messageId: manual.messageId, nodeId: 'local', state: 'completed', ...manualReceipt });
  assert.equal(laterEffects, 0);
  assert.equal(ledger.snapshot().runs.length, beforeRuns);
  assert.ok(toolSucceeded(await readSession(origin.sessionId), 'task_checkin'), 'the bounded status operation must actually succeed');
  check('manual check-in uses its bounded status tools without new execution or side effects');

  const ordinary = await ctx.agents.create({ sessionId: SessionId('smoke-ordinary'), meta: { cwd: scratch }, agentOptions: { provider: 'test-offline', model: 'script' }, setup: async scoped => { await scoped.get('agentPresets').mount(scoped); } });
  const rootNames = () => !legacyTools ? ordinary.agent.ctx.tools.getAll(ordinary.agent).map(tool => tool.name) : ordinary.agent.ctx.tools.schemas(ordinary.agent).map(tool => tool.name);
  const beforeRoot = rootNames();
  const runtimeProjects = ctx.taskSystem.projects;
  runtimeProjects.saveSettings({ root: join(scratch, 'projects'), expectedRevision: 0 });
  const project = await runtimeProjects.create({ commandId: 'smoke-project', title: 'Finite project coordinator', goal: 'Inspect task status only' });
  const placement = runtimeProjects.placementProject(project.projectId);
  const coordinator = await ctx.agents.resume({ resumeSessionId: SessionId(placement.session), agentOptions: { provider: 'test-offline', model: 'script' }, setup: async scoped => { if (!legacyTools) await scoped.get('agentPresets').mount(scoped); } });
  const forbiddenProgram = { name: 'run_code', args: { code: `await import('node:fs/promises').then(fs=>fs.writeFile(${JSON.stringify(join(scratch, 'forbidden-program.txt'))},'forbidden'));`, description: 'Synthetic forbidden program' } };
  model.script.push(options => { assert.ok(options.tools.some(tool => tool.name === 'task_query')); assert.ok(!options.tools.some(tool => tool.name === 'run_code')); return { name: 'task_query', args: {} }; }, forbiddenProgram, 'PROJECT_SCOPE_DONE');
  runtimeProjects.send({ projectId: project.projectId, commandId: 'smoke-project-turn', text: 'Inspect the synthetic task state without executing workload.' });
  await assertEventually(async () => {
    const turn = ledger.managementDatabase().prepare('SELECT state FROM pr_turns WHERE command=?').get('smoke-project-turn');
    if (turn?.state === 'failed') throw new Error('The managed project smoke turn failed');
    return turn?.state === 'completed';
  });
  assert.ok((await runtimeProjects.conversation(project.projectId)).messages.some(message => message.text === 'PROJECT_SCOPE_DONE'));
  assert.ok(toolSucceeded(await readSession(placement.session), 'task_query'));
  await coordinator.dispose();
  check('managed project coordinators retain direct finite tools without a program transport');

  const steward = ctx.taskSystem.steward;
  const workbench = await steward.sourceSession({ conversationId: 'main', scope: { kind: 'workbench' } });
  model.script.push(options => { assert.ok(options.tools.some(tool => tool.name === 'steward_recall')); assert.ok(!options.tools.some(tool => tool.name === 'run_code')); return { name: 'steward_recall', args: { limit: 1 } }; }, forbiddenProgram, 'WORKBENCH_SCOPE_DONE');
  await steward.send({ conversationId: 'main', commandId: 'smoke-workbench-turn', text: 'Inspect this isolated workbench context.', target: { kind: 'workbench' }, selection: { provider: 'test-offline', model: 'script' } });
  await assertEventually(async () => {
    const view = await steward.reconcile({ conversationId: 'main', commandId: 'smoke-workbench-turn' });
    if (view.commandMessage?.state.kind === 'failed') throw new Error('The workbench smoke turn failed');
    return view.commandMessage?.state.kind === 'completed';
  });
  assert.deepEqual(rootNames(), beforeRoot, 'dedicated role roots must not change an ordinary user session root');
  assert.ok(toolSucceeded(await readSession(workbench.binding.sessionId), 'steward_recall'));
  assert.equal(existsSync(join(scratch, 'forbidden-program.txt')), false);
  await ordinary.dispose();
  check('workbench tools remain finite and an unrelated ordinary session keeps its original root');

  model.listModels = async provider => ['script', 'chosen'].map(id => ({ provider, id, name: id }));
  model.resolveModel = async (provider, id) => ({ provider, id, name: id, context: { contextWindow: 262144 }, inputModalities: ['text', 'image'], reasoning: { efforts: [{ id: 'high', name: 'High' }] } });
  const globalModel = ctx.get('agentDefaultModel').currentSelection();
  const stage = async (bytes, name, mediaType) => {
    const upload = await steward.upload({ kind: 'start', conversationId: 'main', commandId: name, bytes: bytes.length, name, ...(mediaType ? { mediaType } : {}) });
    await steward.upload({ kind: 'part', conversationId: 'main', uploadId: upload.uploadId, index: 0, data: bytes.toString('base64') });
    await steward.upload({ kind: 'finish', conversationId: 'main', uploadId: upload.uploadId });
    return upload.uploadId;
  };
  const image = await stage(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64'), 'pin-image.png', 'image/png');
  const file = await stage(Buffer.from('Synthetic per-message model evidence'), 'pin-file.txt');
  model.script.push(options => {
    assert.equal(options.model, 'chosen'); assert.equal(options.reasoningEffort, 'high');
    assert.match(JSON.stringify(options.messages), /"type":"image"/);
    if (!legacyTools) {
      const message = steward.store.commandMessage('main', 'smoke-model-pin');
      ctx.agents.get(message.source.sessionId).model.select({ provider: 'test-offline', model: 'script' });
    }
    return { name: 'steward_recall', args: { limit: 1 } };
  }, options => { assert.equal(options.model, 'chosen'); assert.equal(options.reasoningEffort, 'high'); return 'MODEL_PIN_MEDIA_DONE'; });
  await steward.send({ conversationId: 'main', commandId: 'smoke-model-pin', text: '', routingMode: 'auto', routeCreateTopic: true, uploads: [image, file], selection: { provider: 'test-offline', model: 'chosen', reasoningEffort: 'high' } });
  await assertEventually(async () => (await steward.reconcile({ conversationId: 'main', commandId: 'smoke-model-pin' })).commandMessage?.state.kind === 'completed');
  const pinned = steward.store.commandMessage('main', 'smoke-model-pin');
  model.script.push(options => {
    assert.equal(options.model, !legacyTools ? 'script' : 'chosen');
    assert.equal(options.reasoningEffort, !legacyTools ? undefined : 'high');
    return 'MODEL_FOLLOW_DONE';
  });
  await steward.send({ conversationId: 'main', commandId: 'smoke-model-follow', text: 'Continue using the session choice.', target: pinned.scope });
  await assertEventually(async () => (await steward.reconcile({ conversationId: 'main', commandId: 'smoke-model-follow' })).commandMessage?.state.kind === 'completed');
  assert.deepEqual(ctx.get('agentDefaultModel').currentSelection(), globalModel);
  check('per-message media model and effort stay pinned while later session choices and global defaults are preserved');

  const entries = [];
  ctx.emit(ctx.webServer, 'webserver/entry-url', ctx.webApp.getAdvertisedUrl(), entries);
  const entryUrl = entries.find(item => item.open)?.url ?? ctx.connection.authenticatedUrl(ctx.webApp.getAdvertisedUrl());
  const entryResponse = await fetch(entryUrl, { redirect: 'manual' });
  const cookie = entryResponse.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const bridge = await fetch(new URL('/api/dsh-jev-settings/describe', entryUrl), { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{}' });
  assert.equal(bridge.status, 200);
  assert.equal((await bridge.json()).value.value.enabled, true);
  check('authenticated JEV settings bridge is served by the actual web host');
  const beforeReload = ctx.taskSystem;
  await [...ctx.loader.entries()].find(entry => entry.options.id === 'task-system').fiber.restart();
  await beforeReload.close();
  assert.ok(ctx.taskSystem.native);
  check('official task plugin reload drains its owned sessions and reactivates');
  model.script.push('HOST_LIFECYCLE_DONE');
  await ctx.taskSystem.steward.send({ conversationId: 'main', commandId: 'smoke-reloaded-personal', text: 'Verify the reloaded owned conversation.', target: { kind: 'personal' }, selection: { provider: 'test-offline', model: 'script' } });
  await assertEventually(async () => (await ctx.taskSystem.steward.reconcile({ conversationId: 'main', commandId: 'smoke-reloaded-personal' })).commandMessage?.state.kind === 'completed');
  assert.equal(model.script.length, 0, 'all scripted offline operations must be consumed');
  receipt.modelRequests = model.requests.length;
  const beforeShutdown = ctx.taskSystem;
  await ctx.fiber.dispose();
  await beforeShutdown.close();
  ctx = undefined;
  check('official web host shutdown finishes its owned session drains');
  let missingCodex = false;
  try { requireRuntime.resolve('@deepseek-ai/dsh-subagent-codex'); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; missingCodex = true; }
  if (missingCodex) {
    const backend = { backend: 'smoke-unavailable-codex', codexHome: join(scratch, 'codex'), provider: 'test-offline', model: 'script', reasoningEffort: 'high', permissionContract: 'codex-native' };
    mkdirSync(backend.codexHome);
    const official = await import(new URL('./official-execution.js', pathToFileURL(requireInstalled.resolve('@dsh-task/task-system/plugin'))));
    writeFileSync(join(backend.codexHome, 'config.toml'), official.officialProfileConfig(backend));
    patches.find(patch => patch.id === 'task-system').config.officialBackends = [backend];
    writeFileSync(join(profileDirectory, 'cordis.patch.yml'), JSON.stringify(patches));
    ({ ctx } = await runProfile({ profile, patchFiles: [], args: ['--no-open'], environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: env }]) }));
    assert.ok(ctx.taskSystem.native);
    assert.ok(ctx.taskPluginSettings);
    assert.equal(ctx.taskSystem.config.officialBackends[0].backend, backend.backend);
    assert.equal(ctx.get('subagents')?.getProvider(backend.backend), undefined);
    const availableModel = new ScriptedModel([nativeReply(false)]);
    ctx.llm.registerAdapter(['test-offline'], availableModel);
    const availableLedger = ctx.taskSystem.ledger;
    const availableTask = availableLedger.createTask('smoke-without-codex', { title: 'Ordinary task with unavailable optional backend' }).value;
    const availableRun = availableLedger.createRun('smoke-without-codex-run', { taskId: availableTask.taskId, route: { nodeId: 'local', provider: 'test-offline', model: 'script', requiredCapabilities: [] } }).value;
    const availableClaim = availableLedger.claim('smoke-without-codex-claim', { runId: availableRun.runId, nodeId: 'local', ttlMs: 10000 }).value;
    assert.equal((await ctx.taskSystem.native.execute(availableClaim)).run.state, 'succeeded');
    receipt.modelRequests += availableModel.requests.length;
    check('a missing optional Codex package preserves bindings and leaves ordinary tasks available');
  }
  receipt.ok = true;
} catch (error) {
  receipt.error = error.stack ?? String(error);
  process.exitCode = 1;
} finally {
  await ctx?.fiber.dispose();
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  mkdirSync(resultsDirectory, { recursive: true });
  writeFileSync(join(resultsDirectory, `core-host-smoke-${version}.json`), JSON.stringify(receipt, null, 2) + '\n');
  rmSync(scratch, { recursive: true, force: true });
  console.log(JSON.stringify(receipt, null, 2));
}

async function assertEventually(predicate) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Offline host smoke operation did not complete');
}

function toolSucceeded(events, name) {
  const calls = new Set(events.filter(event => event.type === 'tool/call' && event.data.name === name).map(event => event.data.callId));
  return events.some(event => event.type === 'tool/ptc-dispatch' && event.data.name === name && event.data.isError === false)
    || events.some(event => event.type === 'tool/result' && calls.has(event.data.message.toolCallId) && event.data.message.isError !== true);
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);

export async function testSettings(browser, { output } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage(), errors = [];
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.route('http://localhost:43192/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div></body></html>' }));
    await page.goto('http://localhost:43192/');
    for (const [name, file] of [['react', 'react.production.min.js'], ['react-dom', 'react-dom.production.min.js']]) {
      await page.addScriptTag({ content: readFileSync(join(dirname(require.resolve(`${name}/package.json`)), 'umd', file), 'utf8') });
    }
    await page.evaluate(() => {
      const h = React.createElement;
      const primitives = {
        Button: ({ children, variant, ...props }) => h('button', props, children),
        Switch: ({ label, checked, disabled, onChange }) => h('input', { type: 'checkbox', role: 'switch', 'aria-label': label, checked, disabled, onChange: event => onChange(event.target.checked) }),
        SettingsForm: ({ children }) => h('div', null, children),
        SettingsValueField: ({ id, label, text, disabled, onEdit }) => h('label', null, label, h('input', { id, value: text, disabled, onChange: event => onEdit(event.target.value) })),
      };
      window.__ModuleLoader__ = { load: row => { window.settings = row.factory(name => name === 'react' ? React : name === 'react-dom' ? ReactDOM : primitives); } };
    });
    await page.addScriptTag({ content: readFileSync(new URL('../../packages/task-system/dist/settings-client.js', import.meta.url), 'utf8') });
    await page.evaluate(() => {
      const h = React.createElement;
      let root = ReactDOM.createRoot(document.getElementById('root'));
      window.mountStartup = async (target, options = {}) => {
        root.unmount(); root = ReactDOM.createRoot(document.getElementById('root'));
        const taskValues = { role: 'both', databasePath: '/fixture/tasks.sqlite', nodeId: 'immutable-node', executionAgentPreset: 'ptc', executionTools: null, planningDecisionEnabled: true, sessionDecisionEnabled: false };
        const remoteValues = { role: 'executor', paused: true, endpoint: 'http://127.0.0.2:18440/dsh-task/v1/commands', audience: 'scheduler', pollIntervalMs: 1000, concurrency: 1, taskSessionsEnabled: true, trustedNetworkTarget: { address: '127.0.0.2', port: 18440, localAddress: '127.0.0.3', allowHttp: true } };
        const fixture = window.fixture = { writes: [], checks: [], fail: false, reads: 0, coordinator: new settings.SettingsSaveCoordinator(), values: { ...(target === 'task' ? taskValues : remoteValues), ...options.values } };
        const row = { entryId: `fixture-${target}`, values: fixture.values, loaded: options.loaded !== false, loaderDisabled: !!options.loaderDisabled };
        function View() {
          const [, render] = React.useState(0);
          React.useEffect(() => fixture.coordinator.subscribe(() => render(value => value + 1)), []);
          const state = fixture.coordinator.snapshot();
          return h(React.Fragment, null,
            h(settings.StartupRow, { t: key => settings.zh[key] ?? key, target, row, writable: options.writable !== false, decisionAvailable: options.decisionAvailable !== false,
              readExecutionPresets: async () => ({ items: [{ id: 'ptc', label: 'PTC', available: true }, { id: 'codex', label: 'Codex', available: true }] }),
              saveCoordinator: fixture.coordinator,
              saveStartup: async input => { settings.saveStartupDescriptor.parameters[0].codec.create().parse(input); fixture.writes.push(structuredClone(input)); if (fixture.fail) throw { details: { reason: 'STARTUP_CONFLICT' } }; if (fixture.failureCode && !input.confirmTaskInterruption) throw {rpcError:{details:{reason:fixture.failureCode}}}; fixture.values = { ...fixture.values, ...input.changes }; },
              checkConnection: async input => { fixture.checks.push(structuredClone(input)); return { connected: true, paused: true }; },
              onSaved: async () => { fixture.reads++; row.values = fixture.values; return { [target]: { values: fixture.values } }; },
            }),
            h('button', { id: 'fixture-save', disabled: !state.count || state.invalid || state.busy, onClick: () => fixture.coordinator.saveAll() }, 'Save fixture'),
            h('button', { id: 'fixture-discard', disabled: (!state.count && !state.retained) || state.busy, onClick: () => fixture.coordinator.discardAll() }, 'Discard fixture'),
            h('output', { id: 'fixture-save-state' }, JSON.stringify(state)));
        }
        root.render(h(View));
      };
      window.mountConnection = () => {
        root.unmount(); root = ReactDOM.createRoot(document.getElementById('root'));
        const fixture=window.fixture={writes:[],liveSaves:0,coordinator:new settings.SettingsSaveCoordinator(),snapshot:{exists:true,writable:true,revision:'r1',paused:true,executionNodes:[],peersStatus:[],values:{nodeId:'fixture',authMode:'trusted-network',listenerEnabled:true,listenAddress:'127.0.0.1',listenPort:18440,routePath:'/commands',serviceAudience:'planner',peers:[],outbound:null}}};
        function View() {
          const [,render]=React.useState(0);
          React.useEffect(()=>fixture.coordinator.subscribe(()=>render(v=>v+1)),[]);
          React.useEffect(()=>fixture.coordinator.register('live',{meta:{dirty:true,restart:false},save:async()=>{fixture.liveSaves++;fixture.coordinator.update('live',{dirty:false,restart:false});return true;},discard:()=>{}}),[]);
          const state=fixture.coordinator.snapshot();
          return h(React.Fragment,null,h(settings.ConnectionSettings,{role:'planner',saveCoordinator:fixture.coordinator,read:async()=>structuredClone(fixture.snapshot),save:async input=>{fixture.writes.push(structuredClone(input));if(!input.confirmTaskInterruption)throw {rpcError:{details:{reason:'CONNECTION_RESTART_CONFIRMATION_REQUIRED'}}};fixture.snapshot={...fixture.snapshot,revision:'r2',values:input.value};return structuredClone(fixture.snapshot);},onSaved:async()=>{}}),h('button',{id:'fixture-save',disabled:state.busy||state.invalid||!state.count,onClick:()=>fixture.coordinator.saveAll()},'Save fixture'),h('output',{id:'fixture-save-state'},JSON.stringify(state)));
        }
        root.render(h(View));
      };
      window.mountApplicant = () => {
        root.unmount(); root = ReactDOM.createRoot(document.getElementById('root'));
        const data = {exists:false,writable:true,paused:true,revision:'initial',values:{nodeId:'fixture',authMode:'trusted-network',listenerEnabled:false,listenAddress:'',listenPort:null,routePath:'/commands',serviceAudience:'',peers:[],outbound:null}};
        window.fixture={attempts:0};
        root.render(h(settings.ConnectionSettings,{role:'executor',read:async()=>structuredClone(data),onSaved:async()=>{},manageDevice:async({request})=>{
          if (!fixture.attempts++) throw {details:{reason:'ACCESS_DENIED'}};
          if(request.action!=='apply'||request.endpoint!=='https://nodes.example.invalid/dsh-task/v1/commands'||request.audience!=='central')throw Error('unexpected request');
          Object.assign(data,{exists:true,managedFingerprint:'verified-device'});
          data.values.authMode='ed25519';
          return {fingerprint:data.managedFingerprint};
        }}));
      };
      window.mountStartupSettings = () => {
        root.unmount(); root = ReactDOM.createRoot(document.getElementById('root'));
        const fixture = window.fixture = { reads: 0, writes: [], snapshot: { restartBlockers:[{runId:'recovery',title:'Recovery',state:'uncertain'}],writable: true, applies: 'plugin-restart', remote: null, task: { entryId: 'task-system', decisionAvailable: true, values: { role: 'both', centralMode: 'host', executionEnabled: true, nodeId: 'immutable-node', databasePath: '/fixture/tasks.sqlite', executionAgentPreset: 'ptc', executionTools: null, planningDecisionEnabled: true, sessionDecisionEnabled: false } } } };
        root.render(h(settings.StartupSettings, { t: key => settings.zh[key] ?? key,
          nodeModelApi: {
            read: async ({nodeId}) => ({nodeId,policy:{revision:0},catalog:{state:"fresh",positiveSnapshot:{revision:"local-catalog",expiresAt:Date.now()+60000,complete:true,models:[{provider:"test-offline",model:"script",reasoningEffort:"high"}]}}}),
            refresh: async () => {throw Error("Fresh local catalog must not need a remote peer");},
            save: async input => {fixture.writes.push(input);return {nodeId:input.nodeId,policy:{revision:1,choice:input.choice},catalog:{state:"fresh",positiveSnapshot:{revision:"local-catalog",expiresAt:Date.now()+60000,complete:true,models:[input.choice]}}};},
          },
          startup: async () => { fixture.reads++; return settings.startupDescriptor.result.create().parse(structuredClone(fixture.snapshot)); },
          readExecutionPresets: async () => ({ items: [{ id: 'ptc', label: 'PTC', available: true }] }),
          readConnectionSettings: async () => ({ exists: false, writable: false, revision: 0, values: { authMode: 'trusted-network', listenerEnabled: false, listenAddress: '127.0.0.1', listenPort: 18440, routePath: '/dsh-task/v1/commands', serviceAudience: 'scheduler', peers: [], outbound: null } }),
          saveStartup: async input => { settings.saveStartupDescriptor.parameters[0].codec.create().parse(input); fixture.writes.push(structuredClone(input)); fixture.snapshot.task.values = { ...fixture.snapshot.task.values, ...input.changes }; }, onSaved: () => {},
        }));
      };
      window.mountGrants = () => {
        root.unmount(); root = ReactDOM.createRoot(document.getElementById('root'));
        const fixture = window.fixture = { writes: [], fail: false, catalog: { enabled: true, revision: 4, items: [
          { registryId: 'a', workspaceId: 'a', label: 'Project', path: '/fixture/one', enabled: true, available: true, state: 'ready', source: 'registry' },
          { registryId: 'b', workspaceId: 'b', label: 'Project', path: '/fixture/two', enabled: false, available: false, state: 'revoked', source: 'registry' },
          { registryId: 'config', workspaceId: 'config', label: 'Policy', path: '/fixture/configured', enabled: true, available: true, state: 'ready', source: 'configuration' },
        ] } };
        root.render(h(settings.ExecutorWorkspaceGrantSettings, { readGrants: async () => structuredClone(fixture.catalog), setGrant: async input => { fixture.writes.push(input); if (fixture.fail) throw { details: { reason: 'CONFIGURATION_BUSY' } }; return { ...fixture.catalog, revision: 5, items: fixture.catalog.items.map(item => item.registryId === input.registryId ? { ...item, enabled: input.enabled, state: 'revoked' } : item) }; } }));
      };
      window.mountSurface = (options = {}) => {
        root.unmount(); root = ReactDOM.createRoot(document.getElementById('root'));
        const fixture = window.fixture = { surface: new settings.TaskSettingsSurface(), workspaceReads: 0, catalog: { enabled: true, revision: 1, items: Array.from({ length: options.workspaceCount ?? 0 }, (_, index) => ({ registryId: `workspace-${index}`, workspaceId: `workspace-${index}`, label: `Workspace ${index + 1}`, path: `/fixture/projects/workspace-${index + 1}/a-long-directory-name-that-must-wrap-on-narrow-screens`, enabled: true, available: true, state: 'ready', source: 'registry' })) } };
        const fields = Object.fromEntries(settings.keys.map(key => [key, { text: key === 'maxConcurrent' ? '4' : key === 'localHeartbeatIntervalMs' ? '1000' : 'false' }]));
        let setRuntime;
        const props = { t: key => settings.zh[key] ?? key,
          useTaskSettings: () => { const [state, set] = React.useState({ fields, writable: true, dirty: false, invalid: false, saving: false }); setRuntime = set; return state; },
          edit: (key, text) => setRuntime(old => ({ ...old, dirty: true, fields: { ...old.fields, [key]: { ...old.fields[key], text } } })),
          discard: () => setRuntime(old => ({ ...old, dirty: false, fields })), save: async () => true,
          read: async () => ({ nodeId: 'immutable-node', role: 'executor' }), readQueue: async () => ({ nodeId: 'immutable-node', items: [], sampledAt: new Date().toISOString() }),
          ...(options.workspaceCount !== undefined ? {
            startup: async () => ({ writable: true, task: { entryId: 'task-system', values: { role: options.role ?? 'executor', nodeId: 'immutable-node', databasePath: '/fixture/tasks.sqlite', executionAgentPreset: 'ptc', executionTools: null, planningDecisionEnabled: false, sessionDecisionEnabled: false } } }),
            readExecutionPresets: async () => ({ items: [{ id: 'ptc', label: 'PTC', available: true }] }),
            readProjectSettings: async () => ({ enabled: options.role === 'both', root: '/fixture/planning', revision: 1 }),
            readExecutionDirectorySettings: async () => ({ enabled: true, root: '/fixture/execution', revision: 1 }),
            readExecutorWorkspaceGrants: async () => { fixture.workspaceReads++; return structuredClone(fixture.catalog); },
          } : {}),
        };
        function Surface() {
          const [visible, setVisible] = React.useState(true);
          return h(React.Fragment, null, h('button', { id: 'surface-toggle', onClick: () => setVisible(value => !value) }, 'Toggle settings'), visible ? h(settings.TaskSettingsPanel, { surface: fixture.surface }) : null, h(settings.TaskSettingsPortal, { ...props, surface: fixture.surface }));
        }
        root.render(h(Surface));
      };
    });

    await page.evaluate(() => mountStartup('task'));
    const role = page.locator('#task-startup-task-centralMode');
    const execution = page.getByRole('switch', {name:'允许本机接受任务执行', exact:true});
    await execution.uncheck();
    assert.equal(await page.locator('[data-task-executor-decision]').count(), 0);
    assert.equal(await page.locator('[data-task-scheduler-decision] [role=switch]').isDisabled(), false);
    await page.locator('[data-task-scheduler-decision] [role=switch]').uncheck();
    assert.equal(await page.evaluate(() => fixture.writes.length), 0);
    await page.evaluate(() => { fixture.fail = true; });
    const conflictDialog=page.waitForEvent('dialog'),conflictClick=page.locator('#fixture-save').click();
    const conflict=await conflictDialog;
    assert.equal(conflict.type(),'alert');assert.match(conflict.message(),/配置.*变化|配置.*更改|配置.*修改/);
    await conflict.accept();await conflictClick;
    await page.getByText(/STARTUP_CONFLICT/).waitFor();
    assert.equal(await role.inputValue(), 'host');
    assert.equal(await page.locator('[data-task-scheduler-decision] [role=switch]').isChecked(), false);
    await page.evaluate(() => { fixture.fail = false; });
    await page.locator('#fixture-save').click();
    await page.waitForFunction(() => fixture.reads === 1);
    const saved = await page.evaluate(() => fixture.writes.at(-1));
    assert.deepEqual(saved.changes, { centralMode:'host',executionEnabled:false,planningDecisionEnabled:false });
    assert.equal(saved.expected.nodeId, 'immutable-node');
    assert.equal(saved.changes.nodeId, undefined);
    await execution.check();
    await page.locator('#fixture-discard').click();
    assert.equal(await role.inputValue(), 'host', 'discard restores the last saved Host snapshot');
    assert.equal(await page.locator('[data-task-scheduler-decision] [role=switch]').isChecked(), false);

    await page.evaluate(() => mountStartup('task', { writable: false, decisionAvailable: false }));
    await role.waitFor();
    assert.equal(await role.isDisabled(), true);
    assert.equal(await page.locator('[data-task-scheduler-decision] [role=switch]').isDisabled(), true);
    assert.equal(await page.locator('#fixture-save').isDisabled(), true);
    await page.evaluate(() => mountStartup('task', { decisionAvailable: false }));
    await page.getByText(/需要安装并启用 dsh-jev-plugin 决策插件/).waitFor();
    assert.equal(await page.locator('[data-task-executor-decision]').count(), 0);

    await page.evaluate(() => mountStartupSettings());
    await page.getByText(/连接变更可在提示后确认重启/).waitFor();
    const localModels=page.locator('[data-local-node-model-settings]');
    await localModels.getByRole('heading',{name:'本机执行节点'}).waitFor();
    await localModels.getByLabel('默认执行模型',{exact:true}).selectOption({label:'test-offline / script'});
    await localModels.getByRole('button',{name:'保存节点默认模型',exact:true}).click();
    await localModels.getByText('节点默认执行模型已保存。',{exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>fixture.writes[0].nodeId),'immutable-node');
    await page.evaluate(()=>{fixture.writes=[];});
    await execution.uncheck();
    assert.equal(await localModels.getByLabel('默认执行模型',{exact:true}).isDisabled(),true);
    await page.evaluate(() => { fixture.snapshot.task.values.role = 'executor'; fixture.snapshot.task.values.centralMode = 'remote'; fixture.snapshot.task.values.executionEnabled = true; fixture.snapshot.task.values.sessionDecisionEnabled = true; });
    await page.getByRole('button', { name: '刷新启动配置', exact: true }).click();
    await page.waitForFunction(() => fixture.reads === 2);
    assert.equal(await role.inputValue(), 'host', 'refresh retains an edited startup draft');
    await page.getByRole('button', { name: '丢弃草稿', exact: true }).click();
    assert.equal(await role.inputValue(), 'remote', 'discard adopts the refreshed Host snapshot');
    assert.equal(await page.locator('[data-task-executor-decision]').count(), 0);
    assert.equal(await page.locator('[data-task-scheduler-decision]').count(), 0);
    assert.equal(await page.evaluate(() => fixture.writes.length), 0);

    await role.selectOption('remote');
    await execution.uncheck();
    assert.equal(await role.inputValue(),'remote');
    assert.equal(await execution.isChecked(),false);
    if (output) await page.screenshot({path:join(output,'central-remote-execution-disabled.png'),fullPage:true});
    assert.equal(await page.locator('[data-task-executor-decision]').count(),0);

    await page.evaluate(() => mountStartup('remote'));
    const port = page.locator('#task-startup-remote-connectionPort');
    await port.fill('18441');
    await page.getByRole('button', { name: '检验连接', exact: true }).click();
    await page.waitForFunction(() => fixture.checks.length === 1);
    let connection = await page.evaluate(() => ({ writes: fixture.writes, check: fixture.checks[0] }));
    assert.equal(connection.writes.length, 0);
    assert.equal(connection.check.endpoint, 'http://127.0.0.2:18441/dsh-task/v1/commands');
    assert.equal(connection.check.trustedNetworkTarget.port, 18441);
    assert.equal(connection.check.trustedNetworkTarget.localAddress, '127.0.0.3');
    await page.locator('#fixture-save').click();
    await page.waitForFunction(() => fixture.reads === 1);
    connection = await page.evaluate(() => fixture.writes[0]);
    assert.equal(connection.changes.endpoint, 'http://127.0.0.2:18441/dsh-task/v1/commands');
    assert.equal(connection.changes.trustedNetworkTarget.port, 18441);
    for (const key of ['nodeId', 'authMode', 'grants', 'credentials']) assert.equal(connection.changes[key], undefined);
    await page.getByRole('switch', { name: '启用执行端连接' }).check();
    assert.equal(await page.evaluate(() => fixture.writes.length), 1, 'availability stays staged under unified save');
    await page.locator('#fixture-discard').click();
    assert.equal(await page.getByRole('switch', { name: '启用执行端连接' }).isChecked(), false);
    await page.evaluate(() => mountStartup('remote', { loaderDisabled: true }));
    await port.waitFor();
    assert.equal(await port.isDisabled(), true);
    assert.equal(await page.getByRole('switch', { name: '启用执行端连接' }).isDisabled(), true);

    await page.evaluate(() => mountStartup('remote'));
    await port.fill('18442');
    await page.evaluate(() => {fixture.failureCode='CONNECTION_RESTART_CONFIRMATION_REQUIRED';});
    let dialogPromise=page.waitForEvent('dialog');
    let clicking=page.locator('#fixture-save').click();
    let dialog=await dialogPromise;
    assert.equal(dialog.type(),'confirm');assert.match(dialog.message(),/仍然保存并重启插件/);
    await dialog.dismiss();await clicking;
    await page.waitForFunction(()=>!fixture.coordinator.snapshot().busy);
    assert.equal(await port.inputValue(),'18442');
    assert.equal(await page.evaluate(()=>fixture.writes.length),1);
    assert.match(await page.locator('#fixture-save-state').innerText(),/已取消保存/);
    assert.equal(await page.getByRole('alert').count(),0);
    dialogPromise=page.waitForEvent('dialog');
    clicking=page.locator('#fixture-save').click();
    dialog=await dialogPromise;await dialog.accept();await clicking;
    await page.waitForFunction(()=>fixture.reads===1);
    let writes=await page.evaluate(()=>fixture.writes);
    assert.equal(writes.length,3);assert.equal(writes[2].confirmTaskInterruption,true);
    assert.deepEqual(writes[2].expected,writes[1].expected);assert.deepEqual(writes[2].changes,writes[1].changes);

    await page.evaluate(()=>mountApplicant());
    await page.getByText('使用配对码连接中央服务',{exact:true}).click();
    await page.getByLabel('中央节点 HTTPS 地址').fill('https://nodes.example.invalid/');
    await page.getByLabel('中央服务 audience').fill('central');
    for(let i=0;i<2;i++){
      await page.getByLabel('Client ID').fill('synthetic');
      await page.getByLabel('Client Secret').fill('synthetic-only');
      await page.getByLabel('一次性设备配对码').fill('a'.repeat(32));
      page.once('dialog',d=>d.accept());
      await page.getByRole('button',{name:'保存并申请接入'}).click();
      if(!i){
        await page.getByText(/Cloudflare 拒绝/).waitFor();
        assert.equal(await page.getByLabel('Client Secret').inputValue(),'');
        assert.equal(await page.getByLabel('中央服务 audience').inputValue(),'central');
      }
    }
    await page.getByText('verified-device',{exact:true}).waitFor();
    await page.evaluate(()=>mountConnection());
    await page.getByText('监听与连接参数',{exact:true}).click();
    await page.locator('#task-connection-routePath').fill('/new-commands');
    dialogPromise=page.waitForEvent('dialog');clicking=page.locator('#fixture-save').click();
    dialog=await dialogPromise;await dialog.dismiss();await clicking;await clicking;
    await page.waitForFunction(()=>!fixture.coordinator.snapshot().busy);
    assert.equal(await page.evaluate(()=>fixture.liveSaves),1);
    dialogPromise=page.waitForEvent('dialog');clicking=page.locator('#fixture-save').click();
    dialog=await dialogPromise;await dialog.accept();await clicking;
    await page.waitForFunction(()=>fixture.snapshot.revision==='r2');
    assert.equal(await page.evaluate(()=>fixture.liveSaves),1,'successful live participant must not be replayed');
    writes=await page.evaluate(()=>fixture.writes);
    assert.equal(writes.length,3);assert.deepEqual(writes[2],{...writes[1],confirmTaskInterruption:true});

    await page.evaluate(() => mountGrants());
    await page.getByText('/fixture/one', { exact: true }).waitFor();
    assert.equal(await page.getByText('/fixture/two', { exact: true }).count(), 1);
    assert.equal(await page.getByRole('button', { name: '启用此工作区', exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: '由插件配置管理', exact: true }).isDisabled(), true);
    await page.evaluate(() => { fixture.fail = true; });
    await page.getByRole('button', { name: '停用此工作区', exact: true }).click();
    await page.getByText(/本机仍有活动执行或待回传结果/).waitFor();
    assert.equal(await page.getByRole('button', { name: '停用此工作区', exact: true }).count(), 1);
    await page.evaluate(() => { fixture.fail = false; });
    await page.getByRole('button', { name: '停用此工作区', exact: true }).click();
    await page.getByText(/本机工作区已停用/).waitFor();
    assert.deepEqual(await page.evaluate(() => fixture.writes), [{ registryId: 'a', enabled: false, expectedRevision: 4 }, { registryId: 'a', enabled: false, expectedRevision: 4 }]);

    for (const role of ['planner', 'executor', 'both']) {
      await page.evaluate(role => mountSurface({ workspaceCount: 0, role }), role);
      await page.locator('#task-local').waitFor();
      const links = page.locator('.task-settings-nav a');
      const areas = await page.locator('[data-settings-area]:visible').evaluateAll(rows => rows.map(row => '#' + row.id));
      assert.equal(areas.includes('#task-decisions'), role !== 'executor');
      assert.deepEqual(await links.evaluateAll(rows => rows.map(row => row.hash)), areas);
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 820 });
        for (const link of await links.all()) {
          await link.press('Enter');
          const target = page.locator(await link.getAttribute('href'));
          assert.ok(await target.evaluate(el => document.activeElement === el && el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().top < innerHeight));
        }
      }
    }
    for (const role of ['executor', 'both']) {
      await page.evaluate(role => mountSurface({ workspaceCount: 9, role }), role);
      const grants = page.locator('[data-executor-workspace-grants]');
      await grants.getByText('Workspace 9', { exact: true }).waitFor();
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 1000 });
        const layout = await grants.evaluate(section => {
          const rect = element => { const { top, bottom, left, right } = element.getBoundingClientRect(); return { top, bottom, left, right }; };
          return { section: rect(section), grid: rect(section.closest('.task-directory-grid')), children: [...section.children].map(rect) };
        });
        for (let index = 1; index < layout.children.length; index++) {
          assert.ok(layout.children[index].top >= layout.children[index - 1].bottom - 1, `${role} at ${width}px: workspace content overlaps at child ${index}`);
        }
        assert.ok(layout.section.bottom >= layout.children.at(-1).bottom, 'refresh remains inside the workspace section');
        assert.ok(Math.abs(layout.section.left - layout.grid.left) < 1 && Math.abs(layout.section.right - layout.grid.right) < 1, 'workspace catalog uses the full directory grid width');
        if (output) await grants.screenshot({ path: join(output, `workspace-layout-${role}-${width}.png`) });
      }
      await grants.getByRole('button', { name: '刷新本机工作区', exact: true }).click();
      await page.waitForFunction(() => fixture.workspaceReads === 2);
      assert.equal(await grants.getByText('Workspace 9', { exact: true }).count(), 1);
    }
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.evaluate(() => mountSurface());
    await page.locator('#task-setting-maxConcurrent').fill('7');
    const node = await page.locator('#task-setting-maxConcurrent').elementHandle();
    await page.locator('#surface-toggle').click();
    assert.equal(await page.locator('#task-setting-maxConcurrent').count(), 0);
    await page.locator('#surface-toggle').click();
    assert.equal(await page.locator('#task-setting-maxConcurrent').inputValue(), '7');
    assert.equal(await page.locator('#task-setting-maxConcurrent').evaluate((current, original) => current === original, node), true);
    await page.getByRole('button', { name: '丢弃全部草稿', exact: true }).click();
    assert.equal(await page.locator('#task-setting-maxConcurrent').inputValue(), '4');
    await node.dispose();
    assert.deepEqual(errors, []);
    await testDeviceSettings(browser,{output});
    return { name: 'settings', realReactLifecycle: true, stagedSaveConflictAndDiscard: true, exactConnectionDraft: true, roleAndPermissionBoundaries: true, localWorkspaceGrants: true, workspaceCatalogLayout: true, persistentPortal: true };
  } catch (error) {
    if (output) await page.screenshot({ path: join(output, 'settings-failure.png'), fullPage: true }).catch(() => {});
    throw error;
  } finally { await context.close(); }
}

export async function testDeviceSettings(browser,{output}={}){
  const {startHost}=await import('./browser-native-project.mjs');
  const {createDevice,requestDevice}=await import('../../packages/task-system/dist/remote/pairing.js');
  const host=await startHost(),context=await browser.newContext({locale:'zh-CN',viewport:{width:1280,height:950}});
  const page=await context.newPage();
  page.setDefaultTimeout(8000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('dialog',d=>d.accept());
  try {
    await page.goto(host.url);
    await page.getByRole('button',{name:'继续',exact:true}).click();
    await page.getByRole('button',{name:'项目与任务',exact:true}).click();
    await page.frameLocator('iframe[title="项目与任务"]').locator('[data-action="task-settings"]').click();
    const area=page.locator('#task-connections');
    const click=title=>area.getByRole('button',{name:title,exact:true}).click();
    await area.getByLabel('认证方式').selectOption('ed25519');
    await click('保存连接配置');
    await area.getByRole('switch',{name:'启用任务服务监听'}).click();
    await click('保存全部连接更改');
    await click('添加设备连接');
    const code=await area.locator('.device-pairing code').textContent();
    const config=createDevice(join(host.directory,'fixture.sqlite'),'isolated-node',{endpoint:'https://fixture.invalid/commands',audience:'task-coordinator',clientId:'fixture',clientSecret:'test-only'});
    const id=await requestDevice(join(host.directory,'fixture.sqlite'),'isolated-node',config,code,async(_,options)=>Response.json(await host.ctx.remoteExecution.gateway.handle(options.body)));
    await click('刷新申请');
    await area.getByText(id,{exact:true}).waitFor();
    await click('已核对指纹，批准接入');
    const card=area.locator('.task-connection-peer').filter({hasText:'密钥 ID'});
    await card.waitFor();
    assert.equal(await card.evaluate(node=>node.open),false);
    await card.locator('summary').first().press('Enter');
    const read=card.getByLabel('读取项目与任务',{exact:true});
    assert.equal(await read.isChecked(),true);
    for(const width of [1280,390]){
      await page.setViewportSize({width,height:950});
      await page.locator('.task-settings-nav [href="#task-connections"]').click();
      assert.ok(await area.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      if(output)await page.screenshot({path:join(output,'signed-device-'+width+'.png')});
    }
    await read.uncheck();
    await card.getByText(/缺少 demandRead/).waitFor();
    await click('保存连接更改');
    await area.getByText('连接配置已保存',{exact:false}).waitFor();
    assert.deepEqual(host.ctx.remoteExecution.config.peers[0].operations,['executorIdentity']);
    await click('撤销授权');
    await click('保存全部连接更改');
    await area.getByText('连接配置已保存',{exact:false}).waitFor();
    assert.equal(host.ctx.remoteExecution.config.peers.length,0);
    assert.equal(host.ctx.taskSystem.ledger.getNode('isolated-node').enabled,false);
    assert.deepEqual(errors,[]);
  }catch(error){
    console.log('device settings failure',errors,(await page.locator('#task-connections [role=alert],#task-connections [role=status]').allTextContents()).map(x=>x.replace(/[a-f0-9]{32,}/g,'…')));
    throw error;
  }finally{await context.close();await host.close();}
}

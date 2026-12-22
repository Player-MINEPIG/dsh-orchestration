function createStewardClient(React) {
  const h = React.createElement;
  const TopicOverview = createTopicOverview(React);
  const scopeKey = scope => scope?.kind === "project" ? `project:${scope.projectId}` : scope?.kind === "workbench" ? scope.topicId ? `workbench:${scope.topicId}` : "workbench" : "personal";
  const fromKey = key => key.startsWith("project:") ? { kind: "project", projectId: key.slice(8) } : key.startsWith("workbench:") ? { kind: "workbench", topicId: key.slice(10) } : key === "workbench" ? { kind: "workbench" } : { kind: "personal" };
  const stateKind = state => typeof state === "string" ? state : state?.kind ?? "unknown";
  const stateLabels = { queued: "已排队", accepted: "已登记", admitted: "会话已接收", completed: "本轮已回复", stopped: "本轮已中断", released: "已结束等待 · 原结果未知", unknown: "未核实", "needs-reconciliation": "发送结果待核实", rejected: "未接收", failed: "处理失败", pending: "等待回复" };
  const failureText = failure => failure.details?.detail ?? failure.message ?? String(failure);
  function MemoryControls({ invoke, conversationId, scope }) {
    const [config,setConfig] = React.useState(null), [error,setError] = React.useState(""), [working,setWorking] = React.useState(false);
    const [preset,setPreset] = React.useState(""), [initialize,setInitialize] = React.useState(false), [inherit,setInherit] = React.useState(false);
    const identity = scopeKey(scope);
    const acceptConfig = value => { setConfig(value); setPreset(value.currentPresetId ?? value.presets?.[0]?.id ?? ""); setInherit(value.inheritAuthorized); };
    async function read() { setWorking(true); try { acceptConfig(await invoke("stewardMemoryRead",{conversationId,scope}));setError(""); }catch(failure){setError(failureText(failure));}finally{setWorking(false);} }
    React.useEffect(()=>{setConfig(null);setError("");setInitialize(false);},[conversationId,identity]);
    async function configure(mode, original) {
      setWorking(true);setError("");
      try { acceptConfig(await invoke("stewardMemoryConfigure", original ?? {conversationId,scope,commandId:crypto.randomUUID(),expectedRevision:config.revision,expectedSelectionHash:config.selectionHash,mode,
        ...(mode==="manager"?{presetId:preset,initializeMissingRules:initialize,inheritProjectGenerations:inherit}:{}),
        ...(mode==="native"&&config.pendingChange?{endPendingCommandId:config.pendingChange.commandId,confirmEndPending:true}:{})})); }
      catch(failure){const message=failureText(failure);await read();setError(message);}finally{setWorking(false);}
    }
    return h("details",null,h("summary",null,"当前对话的记忆与人格来源"),
      h("p",null,"按个人或当前项目分别设置。来源规则、原生预设与实际请求观测分别核对；安装插件本身不会授权共享历史。"),
      h("button",{type:"button",disabled:working,onClick:read},config?"刷新记忆设置":"读取记忆设置"),
      error&&h("p",{role:"alert"},error),config&&h("div",null,
        h("p",null,`当前：${config.mode==="manager"?"Manager / Assembler":"原生人格段"} · 第 ${config.session.generation} 代`),
        config.diagnostics?.map((item,index)=>h("p",{key:index},item)),
        config.missingResourceIds?.length>0&&h("p",null,`缺少资源规则：${config.missingResourceIds.join("、")}`),
        h("label",null,"原生装配预设 ",h("select",{"aria-label":"记忆装配预设",value:preset,disabled:working||config.readOnly||!config.available,onChange:event=>setPreset(event.target.value)},h("option",{value:""},"请选择预设"),config.presets?.map(item=>h("option",{key:item.id,value:item.id},item.name)))),
        h("p",null,h("label",null,h("input",{type:"checkbox",checked:initialize,disabled:working||config.readOnly,onChange:event=>setInitialize(event.target.checked)})," 为缺失项建立默认读取规则；保留已有允许、拒绝与条件")),
        scope.kind==="project"&&h("p",null,h("label",null,h("input",{type:"checkbox",checked:inherit,disabled:working||config.readOnly,onChange:event=>setInherit(event.target.checked)})," 同项目换代时沿用此已批准预设；不覆盖新会话已有选择")),
        config.pendingChange&&h("div",{className:"steward-alert"},"有一项配置结果尚未确认。可重试原操作，或明确结束此配置并恢复原生人格；不会撤销已保存的规则或覆盖实际预设。",h("button",{disabled:working,onClick:()=>configure(null,config.pendingChange.request)},"重试原配置")),
        h("button",{disabled:working||config.readOnly||!config.available||!preset||!!config.pendingChange,onClick:()=>configure("manager")},"明确启用此范围的资源装配")," ",
        h("button",{disabled:working||config.readOnly,onClick:()=>configure("native")},config.pendingChange?"结束待核实配置并恢复原生人格":"明确使用原生人格段")));
  }
  function GateControls({ invoke,conversationId,projectId,projectTitle,authorityId,onSnapshot,noticeCandidate }) {
    const [view,setView]=React.useState(null),[error,setError]=React.useState(""),[working,setWorking]=React.useState(false),[pending,setPendingAction]=React.useState(null);
    const [rootTask,setRootTask]=React.useState(""),[repairs,setRepairs]=React.useState(""),[downstream,setDownstream]=React.useState(""),[instruction,setInstruction]=React.useState("修复完成后等待我验收，再开始后续规划。"),[nextText,setNextText]=React.useState("人工已核对并验收当前修复结果。请按原先已授权的下一步继续；沿用原任务，遇到范围不明确时先澄清。");
    const [amendGate,setAmendGate]=React.useState(null),[amendTitle,setAmendTitle]=React.useState(""),[amendDescription,setAmendDescription]=React.useState("");
    const [independentTitle,setIndependentTitle]=React.useState(""),[independentDescription,setIndependentDescription]=React.useState(""),[independentBacklog,setIndependentBacklog]=React.useState("");
    const storageKey=authorityId?`dsh-steward-gate-action:${encodeURIComponent(authorityId)}:${conversationId}:${encodeURIComponent(projectId)}`:null;
    const saveAction=value=>{setPendingAction(value);try{if(storageKey){if(value)localStorage.setItem(storageKey,JSON.stringify(value));else localStorage.removeItem(storageKey);}}catch{}};
    React.useEffect(()=>{try{const value=JSON.parse(localStorage.getItem(storageKey)??"null");if(value?.input?.conversationId===conversationId&&typeof value.method==="string")setPendingAction(value);}catch{}},[storageKey]);
    async function read(latest=false,beforeRowId){if(!projectId)return;setWorking(true);try{const value=await invoke("stewardGateRead",{conversationId,projectId,...(!latest&&noticeCandidate?.gateId?{gateId:noticeCandidate.gateId}:{}),...(beforeRowId?{beforeRowId}:{})});setView(value);setIndependentBacklog(previous=>previous||value.backlogs?.[0]?.id||"");setError("");}catch(failure){setError(failureText(failure));}finally{setWorking(false);}}
    React.useEffect(()=>{setView(null);setError("");setRootTask("");setRepairs("");setDownstream("");setIndependentBacklog("");if(projectId)void read();},[projectId,conversationId,noticeCandidate?.gateId]);
    async function run(method,input){const original={method,input};saveAction(original);setWorking(true);setError("");try{const result=await invoke(method,input);if(result.snapshot)onSnapshot(result.snapshot);else if(result.messages)onSnapshot(result);saveAction(null);setAmendGate(null);await read();}catch(failure){if(failure.details?.actionOutcome==="not-applied"){saveAction(null);setError(`此操作未应用：${failureText(failure)}。请刷新并修改后再确认。`);}else setError(`操作结果待核实：${failureText(failure)}。可刷新状态或显式重试原操作。`);}finally{setWorking(false);}}
    const ids=value=>[...new Set(value.split(/[\s,，]+/).filter(Boolean))];
    return h("section",{"aria-label":"阶段验收",className:"steward-alert",style:{maxHeight:"45vh",overflow:"auto"}},h("strong",null,`${projectTitle} · 修复与阶段验收`),h("p",null,"执行成功会提醒你核对报告，只有这里的人工决定能释放验收点。已准入的执行不会因后来修订而被自动取消。"),
      h("button",{disabled:working,onClick:()=>read()},"刷新验收状态")," ",h("button",{disabled:working,onClick:()=>read(true)},"查看最近验收点"),error&&h("p",{role:"alert"},error),
      pending&&h("div",{role:"status"},"有一项操作尚未确认；不会自动重发。",h("button",{disabled:working,onClick:()=>run(pending.method,pending.input)},"重试原验收操作")),
      view?.notice&&h("small",null,view.notice),
      view?.page&&h("p",null,`当前页 ${view.gates.length} 项，共 ${view.page.total} 个验收点。`,view.page.hasMore&&h("button",{disabled:working,onClick:()=>read(true,view.page.nextBeforeRowId)},"较早验收点")),
      view?.gates?.map(gate=>h("article",{key:gate.gateId,"data-gate-id":gate.gateId},h("h3",null,({repairing:"等待修复结果","awaiting-acceptance":"待你验收 · 下游尚未开始",released:"已验收，可继续已授权后续工作"})[gate.state]),
        noticeCandidate?.gateId===gate.gateId&&noticeCandidate.candidateDigest!==gate.candidate.digest&&h("p",{role:"status"},"通知后的候选已有更新，下面显示当前结果，请重新核对。"),
        h("p",null,`修复任务 ${gate.candidate.taskIds.length} 项 · 执行 ${gate.candidate.runCount} 次 · 结果报告 ${gate.candidate.reportCount} 份`),
        gate.candidate.reports.map(report=>h("details",{key:report.reportId},h("summary",null,report.title),h("pre",null,report.body))),
        gate.lastDecision&&h("p",null,`上次人工决定：${gate.lastDecision.decision==="accept"?"验收通过":"需要继续修复"} · ${gate.lastDecision.at}`),
        h("label",null,"后续请求（确认后按此内容继续）",h("textarea",{"aria-label":`后续请求 ${gate.gateId}`,value:nextText,disabled:working||!!pending,onChange:event=>setNextText(event.target.value)})),
        h("button",{disabled:working||!!pending||!gate.candidate.ready,onClick:()=>run("stewardGateDecide",{conversationId,commandId:crypto.randomUUID(),gateId:gate.gateId,expectedRevision:gate.revision,candidateDigest:gate.candidate.digest,decision:"accept",comment:"验收通过，继续等待人工下一步。"})},"通过验收，继续等待")," ",
        h("button",{disabled:working||!!pending||!gate.candidate.ready||!nextText.trim(),onClick:()=>run("stewardGateAcceptContinue",{conversationId,commandId:crypto.randomUUID(),gateId:gate.gateId,expectedRevision:gate.revision,candidateDigest:gate.candidate.digest,text:nextText,comment:"验收并继续卡片中显示的后续请求。"})},"验收并继续此请求")," ",
        h("button",{disabled:working||!!pending||!gate.candidate.ready,onClick:()=>run("stewardGateDecide",{conversationId,commandId:crypto.randomUUID(),gateId:gate.gateId,expectedRevision:gate.revision,candidateDigest:gate.candidate.digest,decision:"request-repair",comment:"需要继续修复，未授权下游开始。"})},"需要继续修复")," ",
        gate.state==="released"&&h("button",{disabled:working||!!pending||!nextText.trim(),onClick:()=>run("stewardGateContinue",{conversationId,commandId:crypto.randomUUID(),gateId:gate.gateId,expectedRevision:gate.revision,candidateDigest:gate.candidate.digest,text:nextText})},"继续卡片中的后续请求")," ",
        h("button",{disabled:working||!!pending,onClick:()=>{setAmendGate(gate);setAmendTitle("");setAmendDescription("");}},"修订修复任务"),
        (gate.invocationCount>0||gate.downstreamRunCount>0)&&h("p",null,`已有后续规划准入 ${gate.invocationCount} 次、下游 Run ${gate.downstreamRunCount} 个；修订不会撤销这些历史效果。`),
        h("details",null,h("summary",null,"本次候选与准入依据"),h("pre",null,JSON.stringify({gateId:gate.gateId,revision:gate.revision,candidateDigest:gate.candidate.digest,invocations:gate.invocations,downstreamRuns:gate.downstreamRuns},null,2))))),
      amendGate&&h("div",{className:"steward-alert"},h("p",null,"修订会使先前验收失效，后续需要重新核对结果。此处明确新增一项修复任务；不会自动执行或取消旧任务。"),h("input",{"aria-label":"新修复任务名称",value:amendTitle,onChange:event=>setAmendTitle(event.target.value)}),h("textarea",{"aria-label":"新修复任务说明",value:amendDescription,onChange:event=>setAmendDescription(event.target.value)}),h("button",{disabled:working||!!pending||!amendTitle.trim(),onClick:()=>{const taskId=crypto.randomUUID();void run("stewardGateAmend",{conversationId,commandId:crypto.randomUUID(),comment:amendDescription||amendTitle,change:{gateId:amendGate.gateId,expectedRevision:amendGate.revision,upstreamTaskIds:[...amendGate.upstreamTaskIds,taskId],newRepairTasks:[{taskId,title:amendTitle,description:amendDescription}],repairEdits:[]}});}},"确认新增修复任务并重新等待")," ",h("button",{onClick:()=>setAmendGate(null)},"取消修订")),
      h("details",null,h("summary",null,"新建独立工作"),h("p",null,"明确在本项目另开独立任务，不把它伪装成当前修复，也不释放已有验收点。确认后将登记原任务并交给本机 PM 沿用。"),
        h("label",null,"独立工作名称",h("input",{"aria-label":"独立工作名称",value:independentTitle,onChange:event=>setIndependentTitle(event.target.value)})),
        h("label",null,"工作说明",h("textarea",{"aria-label":"独立工作说明",value:independentDescription,onChange:event=>setIndependentDescription(event.target.value)})),
        h("label",null,"项目任务列表",h("select",{"aria-label":"独立工作任务列表",value:independentBacklog,onChange:event=>setIndependentBacklog(event.target.value)},h("option",{value:""},"请选择"),view?.backlogs?.map(item=>h("option",{key:item.id,value:item.id},item.title)))),
        h("button",{disabled:working||!!pending||!independentTitle.trim()||!independentBacklog||!view?.revisionSnapshot?.independentAvailable,onClick:()=>run("stewardGateIndependent",{conversationId,commandId:crypto.randomUUID(),projectId,backlogId:independentBacklog,title:independentTitle,description:independentDescription,gateSnapshotDigest:view.revisionSnapshot.digest})},"明确授权此独立工作并继续")),
      h("details",null,h("summary",null,"设置新的验收点"),h("p",null,"绑定已有工作流任务与修复任务。普通消息不会被自动当成人工验收。任务 ID 可从任务中心复制；同一工作流范围的未声明工作会被阻止。"),
        h("label",null,"工作流根任务 ID",h("input",{"aria-label":"验收根任务ID",value:rootTask,onChange:event=>setRootTask(event.target.value)})),h("label",null,"修复任务 ID（逗号或换行分隔）",h("input",{"aria-label":"修复任务ID",value:repairs,onChange:event=>setRepairs(event.target.value)})),h("label",null,"已声明后续任务 ID（可空）",h("input",{"aria-label":"后续任务ID",value:downstream,onChange:event=>setDownstream(event.target.value)})),h("label",null,"验收要求",h("textarea",{"aria-label":"验收要求",value:instruction,onChange:event=>setInstruction(event.target.value)})),
        h("button",{disabled:working||!!pending||!rootTask.trim()||!ids(repairs).length||!instruction.trim(),onClick:()=>run("stewardGateArm",{conversationId,commandId:crypto.randomUUID(),instruction,gate:{gateId:crypto.randomUUID(),projectId,workstreamTaskId:rootTask.trim(),upstreamTaskIds:ids(repairs),downstreamTaskIds:ids(downstream),upstreamSteps:[],downstreamSteps:[]}})},"确认设置验收点")));
  }
  const styles = ".steward-message-header{display:flex;flex-direction:column;gap:6px;max-width:100%;min-width:0}.steward-message-header[data-align=right]{align-items:flex-end}.steward-message-header[data-align=left]{align-items:flex-start}.steward-message-header[data-align=left] .steward-header-strip{margin-left:-6px}.steward-message-header[data-align=right] .steward-header-strip{margin-right:-6px}.steward-header-strip{display:inline-flex;align-items:center;gap:6px;max-width:100%;min-width:0;height:24px;padding:0 8px 0 6px;border:1px solid transparent;border-radius:999px;background:transparent;color:var(--dsw-alias-label-tertiary,#8c909c);font:12px/20px inherit;white-space:nowrap;overflow:hidden;cursor:pointer;text-align:left;transition:background 120ms ease,color 120ms ease,border-color 120ms ease}.steward-header-strip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.06));color:var(--dsw-alias-label-secondary,#c4c8d2)}.steward-header-strip[aria-expanded=true]{background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.05));border-color:var(--dsw-alias-border-l3,rgba(255,255,255,.1));color:var(--dsw-alias-label-secondary,#c4c8d2)}.steward-header-strip:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#7aaaff);outline-offset:2px}.steward-message-scope{display:inline-flex;align-items:center;gap:5px;min-width:0;flex:0 1 auto;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:12px;color:inherit}.steward-topic-pill{display:inline-block;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex-shrink:0;font-weight:500;color:var(--dsw-alias-label-secondary,#c4c8d2)}.steward-scope-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;color:var(--dsw-alias-label-tertiary,#8c909c)}.steward-header-ref-inline{display:inline-flex;align-items:center;gap:4px;min-width:0;flex:0 1 auto;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;padding-left:7px;border-left:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.14));color:var(--dsw-alias-label-secondary,#aeb2be)}.steward-header-ref-icon{flex-shrink:0;display:inline-flex;align-items:center;opacity:.8}.steward-header-ref-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}.steward-header-chevron{flex-shrink:0;display:inline-flex;align-items:center;opacity:.65;transition:transform 140ms ease,opacity 140ms ease}.steward-header-strip[aria-expanded=true] .steward-header-chevron{transform:rotate(180deg);opacity:1}.steward-header-detail{box-sizing:border-box;width:fit-content;max-width:min(560px,100%);min-width:min(240px,100%);padding:10px 12px;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.04));border:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.1));display:flex;flex-direction:column;gap:8px;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#c4c8d2);text-align:left}.steward-header-detail-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;color:var(--dsw-alias-label-tertiary,#8c909c)}.steward-header-detail-meta strong{color:var(--dsw-alias-label-primary,#eceef2);font-weight:500}.steward-detail-link{border:0;background:transparent;color:var(--dsw-alias-text-brand,#6d96f0);padding:0;font:inherit;cursor:pointer;text-decoration:none}.steward-detail-link:hover{text-decoration:underline;text-underline-offset:2px}.steward-ref-card{padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-base,rgba(0,0,0,.18));border-left:2px solid var(--dsw-alias-text-brand,#6d96f0);display:flex;flex-direction:column;gap:4px;min-width:0}.steward-ref-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8c909c)}.steward-ref-card-body{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto;color:var(--dsw-alias-label-primary,#dde0e8);font-size:12.5px;line-height:1.55}.steward-provenance-details{border-top:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.08));padding-top:6px;font-size:12px;color:var(--dsw-alias-label-tertiary,#8c909c)}.steward-provenance-details summary{cursor:pointer;user-select:none;width:fit-content;color:var(--dsw-alias-label-secondary,#b6bac6)}.steward-provenance-details p{margin:4px 0}.steward-provenance-details pre{margin:6px 0 0;padding:8px;border-radius:6px;background:var(--dsw-alias-bg-base,rgba(0,0,0,.22));font-size:11.5px;max-height:180px;overflow:auto}.steward-icon-row{display:flex;align-items:center;gap:4px;min-height:28px}.steward-icon-row[data-align=right]{justify-content:flex-end;margin-right:-6px}.steward-icon-row[data-align=left]{justify-content:flex-start;margin-left:-6px}.steward-icon-button{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-tertiary,#8c909c);cursor:pointer;border-radius:var(--dsw-radius-sm,6px);transition:background 100ms ease,color 100ms ease}.steward-icon-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));color:var(--dsw-alias-label-primary,#eceef2)}.steward-icon-button:disabled{opacity:.4;cursor:default}.steward-icon-button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#7aaaff);outline-offset:2px}.steward-icon-button[data-copied=true]{color:#4cc38a}.steward-context-menu{position:fixed;z-index:1200;min-width:192px;max-width:260px;padding:5px;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-2,#232429);border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));box-shadow:var(--dsw-elevation-medium,0 12px 32px rgba(0,0,0,.42));display:flex;flex-direction:column;gap:2px;font:13px/1.4 system-ui,-apple-system,BlinkMacSystemFont,sans-serif;color:var(--dsw-alias-label-primary,#eceef2);user-select:none}.steward-menu-item{display:flex;align-items:center;gap:9px;width:100%;padding:7px 10px;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background 90ms ease}.steward-menu-item:hover:not(:disabled),.steward-menu-item:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));outline:none}.steward-menu-item:disabled{opacity:.45;cursor:default}.steward-menu-item svg{flex-shrink:0;color:var(--dsw-alias-label-tertiary,#9aa0ae)}.steward-menu-sep{height:1px;margin:3px 6px;background:var(--dsw-alias-border-l3,rgba(255,255,255,.09))}.steward-composer-context{font-size:12px;color:var(--dsw-alias-label-secondary,#aeb2be);display:flex;flex-direction:column;gap:6px}.steward-context-chip{display:flex;flex-direction:column;gap:6px;padding:6px 10px;border-radius:10px;background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.05));border:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.09))}.steward-context-chip-row{display:flex;align-items:center;gap:8px;min-width:0;height:22px}.steward-context-chip-toggle{flex:1 1 auto;min-width:0;display:inline-flex;align-items:center;gap:6px;border:0;background:transparent;color:inherit;font:inherit;padding:0;cursor:pointer;text-align:left;white-space:nowrap;overflow:hidden}.steward-context-chip-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1 1 auto}.steward-context-chip-close{flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,#8c909c);cursor:pointer;font-size:15px;line-height:1}.steward-context-chip-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));color:var(--dsw-alias-label-primary,#eceef2)}.steward-context-chip-body{padding-top:6px;border-top:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.08));display:flex;flex-direction:column;gap:6px}.steward-context-chip-body p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;max-height:140px;overflow:auto;color:var(--dsw-alias-label-primary,#dde0e8)}.steward-context-chip-body textarea{width:100%;box-sizing:border-box;min-height:68px;max-height:150px;resize:vertical;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));background:var(--dsw-alias-bg-base,rgba(0,0,0,.2));color:var(--dsw-alias-label-primary,#eceef2);font:inherit}.steward-message-flash{animation:stewardFlash 1.4s ease}@keyframes stewardFlash{0%{box-shadow:0 0 0 2px var(--dsw-alias-text-brand,#6d96f0)}100%{box-shadow:0 0 0 0 transparent}}.steward{height:100%;box-sizing:border-box;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base,#161618);color:var(--dsw-alias-label-primary,#eceef2);font:14.5px/1.65 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}.steward *{box-sizing:border-box}.steward-topbar{flex-shrink:0;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 24px;min-height:52px;border-bottom:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.08));background:var(--dsw-alias-bg-base,#161618);position:relative;z-index:10}.steward-topbar-left{display:flex;align-items:center;gap:10px;min-width:0;flex-wrap:wrap}.steward h1{font-size:16px;font-weight:600;letter-spacing:-.01em;margin:0;color:var(--dsw-alias-label-primary,#f0f2f6)}.steward-status-pill{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#aeb2be);background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.05));border:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.08));white-space:nowrap}.steward-status-dot{width:6px;height:6px;border-radius:999px;background:#3fb984;flex-shrink:0}.steward-topbar-right{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end}.steward-topbar-popover{position:relative}.steward-topbar-popover summary{list-style:none;display:inline-flex;align-items:center;gap:5px;padding:5px 10px;border-radius:8px;font-size:12.5px;color:var(--dsw-alias-label-secondary,#aeb2be);cursor:pointer;border:1px solid transparent;transition:background 120ms ease,color 120ms ease}.steward-topbar-popover summary::-webkit-details-marker{display:none}.steward-topbar-popover summary:hover,.steward-topbar-popover[open] summary{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.07));color:var(--dsw-alias-label-primary,#eceef2)}.steward-topbar-popover-card{position:absolute;right:0;top:calc(100% + 6px);width:min(380px,calc(100vw - 32px));max-height:60vh;overflow:auto;padding:14px 16px;border-radius:12px;background:var(--dsw-alias-bg-layer-2,#222328);border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));box-shadow:var(--dsw-elevation-medium,0 12px 32px rgba(0,0,0,.4));z-index:50;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#c4c8d2)}.steward-topbar-popover-card p{margin:5px 0}.steward-pill-btn{display:inline-flex;align-items:center;gap:6px;padding:5px 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.12));background:transparent;color:var(--dsw-alias-label-secondary,#c4c8d2);font:12.5px/1.4 inherit;cursor:pointer;transition:background 120ms ease,color 120ms ease}.steward-pill-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.07));color:var(--dsw-alias-label-primary,#eceef2)}.steward-pill-btn:disabled{opacity:.45;cursor:default}.steward-aux-bar{max-width:min(var(--dsh-chat-content-width,760px),100%);width:100%;margin:0 auto;padding:0 24px}.steward-aux-bar details{margin:6px 0;font-size:12.5px;color:var(--dsw-alias-label-secondary,#b6bac6)}.steward-aux-bar details summary{cursor:pointer;width:fit-content;padding:3px 0}.steward-aux-bar button,.steward-alert button{font:12.5px/1.4 inherit;color:var(--dsw-alias-label-primary,#eceef2);background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.07));border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));border-radius:8px;padding:5px 11px;cursor:pointer}.steward-aux-bar button:hover:not(:disabled),.steward-alert button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.12))}.steward-aux-bar select,.steward-aux-bar input[type=text],.steward-aux-bar textarea,.steward-alert select,.steward-alert input,.steward-alert textarea{font:inherit;color:inherit;background:var(--dsw-alias-bg-base,#18191d);border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.15));border-radius:8px;padding:6px 10px}.steward-alert{padding:10px 14px;border:1px solid rgba(208,162,92,.4);border-radius:10px;margin:8px 0;background:rgba(208,162,92,.09);font-size:13px;line-height:1.55}.steward-alert p{margin:4px 0}.steward-log{flex:1;min-height:160px;overflow-y:auto;overflow-x:hidden;padding:12px 0 24px}.steward-stream{max-width:min(var(--dsh-chat-content-width,760px),100%);width:100%;margin:0 auto;padding:0 24px;display:flex;flex-direction:column;gap:20px}.steward-load-older{display:flex;justify-content:center;padding:4px 0}.steward-empty{padding:56px 16px;text-align:center;color:var(--dsw-alias-label-tertiary,#8c909c);font-size:14px}.steward-empty strong{display:block;font-size:18px;font-weight:500;color:var(--dsw-alias-label-primary,#e2e5ed);margin-bottom:6px}.steward-message{display:flex;flex-direction:column;gap:6px;min-width:0;overflow-wrap:anywhere;border-radius:14px}.steward-message[data-role=user]{align-items:flex-end}.steward-message[data-role=assistant]{align-items:flex-start}.steward-message[data-role=notification]{align-items:stretch}@media (hover:hover){.steward-message[data-actions-reveal=hover] .steward-icon-row{opacity:0;transition:opacity 100ms ease}.steward-message[data-actions-reveal=hover]:hover .steward-icon-row,.steward-message[data-actions-reveal=hover]:focus-within .steward-icon-row{opacity:1}}.steward-bubble-user{max-width:min(calc(var(--dsh-chat-content-width,748px) * .702),82%);padding:10px 16px;border-radius:var(--dsw-radius-xl,18px);background:var(--dsw-specific-bubble,var(--dsw-alias-bg-layer-1,rgba(255,255,255,.075)));color:var(--dsw-alias-label-primary,#f0f2f6)}.steward-bubble-user p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:14.5px;line-height:1.65}.steward-bubble-assistant{width:100%;max-width:100%;padding:2px 0;color:var(--dsw-alias-label-primary,#e8ebf2);font-size:14.5px;line-height:1.72}.steward-bubble-notification{width:100%;padding:12px 15px;border-radius:12px;background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.04));border:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.08));border-left:3px solid #c9a45c;color:var(--dsw-alias-label-primary,#e8ebf2);font-size:14px;line-height:1.65}.steward-para{margin:0 0 10px;white-space:pre-wrap;overflow-wrap:anywhere}.steward-para:last-child{margin-bottom:0}.steward-md-heading{margin:12px 0 6px;font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary,#f3f5f9)}.steward-md-heading:first-child{margin-top:0}.steward-md-list{margin:6px 0 10px;padding-left:20px}.steward-md-list:last-child{margin-bottom:0}.steward-md-list li{margin:3px 0}.steward-inline-code{padding:1px 5px;border-radius:5px;background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.08));font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9em}.steward-code-block{margin:8px 0 10px;padding:12px 14px;border-radius:10px;background:var(--dsw-alias-bg-layer-1,rgba(0,0,0,.28));border:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.08));overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;line-height:1.55}.steward-code-block:last-child{margin-bottom:0}.steward-msg-note{margin:2px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary,#8c909c)}.steward-jump-latest{display:flex;justify-content:center;padding:6px 0}.steward-composer-shell{flex-shrink:0;padding:8px 24px 18px;background:linear-gradient(to top,var(--dsw-alias-bg-base,#161618) 82%,transparent)}.steward-composer-form{max-width:min(var(--dsh-chat-content-width,760px),100%);width:100%;margin:0 auto;display:flex;flex-direction:column;gap:0;border-radius:var(--dsw-radius-panel,18px);background:var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-1,#1f2025));border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));box-shadow:var(--dsw-elevation-soft,0 6px 24px rgba(0,0,0,.22));transition:border-color 140ms ease,box-shadow 140ms ease}.steward-composer-form:focus-within{border-color:var(--dsw-alias-border-l1,rgba(255,255,255,.22))}.steward-composer-dock{padding:8px 12px 0}.steward-composer-input{width:100%;min-height:46px;max-height:200px;padding:12px 16px 6px;border:0;background:transparent;color:var(--dsw-alias-label-primary,#f0f2f6);font:14.5px/1.6 inherit;resize:none;outline:none}.steward-composer-input::placeholder{color:var(--dsw-alias-label-tertiary,#7d8290)}.steward-composer-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 10px 9px 12px}.steward-composer-left{display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 auto}.steward-topic-select{max-width:240px;min-width:0;height:30px;padding:0 10px;border-radius:8px;border:1px solid transparent;background:var(--dsw-alias-bg-base,rgba(255,255,255,.04));color:var(--dsw-alias-label-secondary,#c4c8d2);font:12.5px/1 inherit;cursor:pointer;outline:none;transition:background 120ms ease,border-color 120ms ease,color 120ms ease}.steward-topic-select:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));color:var(--dsw-alias-label-primary,#f0f2f6)}.steward-topic-select:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#7aaaff);outline-offset:2px}.steward-topic-select:disabled{opacity:.55;cursor:default}.steward-composer-hint{font-size:12px;color:var(--dsw-alias-label-tertiary,#7d8290);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.steward-send-btn{flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:0;border-radius:999px;background:var(--dsw-alias-button-info-fill,#4d6bfe);color:#fff;cursor:pointer;transition:opacity 120ms ease,transform 100ms ease}.steward-send-btn:hover:not(:disabled){opacity:.92}.steward-send-btn:active:not(:disabled){transform:scale(.96)}.steward-send-btn:disabled{opacity:.35;cursor:default}.steward-send-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#7aaaff);outline-offset:2px}.steward pre{white-space:pre-wrap;overflow-wrap:anywhere}@media(max-width:640px){.steward-topbar{padding:10px 14px}.steward-stream,.steward-aux-bar{padding:0 14px}.steward-composer-shell{padding:8px 14px 14px}.steward-bubble-user{max-width:92%}.steward-composer-hint{display:none}}";
  const nativeStyles = ".steward-message-header{display:flex;flex-direction:column;gap:6px;max-width:100%;min-width:0}.steward-message-header[data-align=right]{align-items:flex-end}.steward-message-header[data-align=left]{align-items:flex-start}.steward-message-header[data-align=left] .steward-header-strip{margin-left:-6px}.steward-message-header[data-align=right] .steward-header-strip{margin-right:-6px}.steward-header-strip{display:inline-flex;align-items:center;gap:6px;max-width:100%;min-width:0;height:24px;padding:0 8px 0 6px;border:1px solid transparent;border-radius:999px;background:transparent;color:var(--dsw-alias-label-tertiary,#8c909c);font:12px/20px inherit;white-space:nowrap;overflow:hidden;cursor:pointer;text-align:left;transition:background 120ms ease,color 120ms ease,border-color 120ms ease}.steward-header-strip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.06));color:var(--dsw-alias-label-secondary,#c4c8d2)}.steward-header-strip[aria-expanded=true]{background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.05));border-color:var(--dsw-alias-border-l3,rgba(255,255,255,.1));color:var(--dsw-alias-label-secondary,#c4c8d2)}.steward-header-strip:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#7aaaff);outline-offset:2px}.steward-message-scope{display:inline-flex;align-items:center;gap:5px;min-width:0;flex:0 1 auto;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:12px;color:inherit}.steward-topic-pill{display:inline-block;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex-shrink:0;font-weight:500;color:var(--dsw-alias-label-secondary,#c4c8d2)}.steward-scope-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;color:var(--dsw-alias-label-tertiary,#8c909c)}.steward-header-ref-inline{display:inline-flex;align-items:center;gap:4px;min-width:0;flex:0 1 auto;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;padding-left:7px;border-left:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.14));color:var(--dsw-alias-label-secondary,#aeb2be)}.steward-header-ref-icon{flex-shrink:0;display:inline-flex;align-items:center;opacity:.8}.steward-header-ref-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}.steward-header-chevron{flex-shrink:0;display:inline-flex;align-items:center;opacity:.65;transition:transform 140ms ease,opacity 140ms ease}.steward-header-strip[aria-expanded=true] .steward-header-chevron{transform:rotate(180deg);opacity:1}.steward-header-detail{box-sizing:border-box;width:fit-content;max-width:min(560px,100%);min-width:min(240px,100%);padding:10px 12px;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.04));border:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.1));display:flex;flex-direction:column;gap:8px;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#c4c8d2);text-align:left}.steward-header-detail-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;color:var(--dsw-alias-label-tertiary,#8c909c)}.steward-header-detail-meta strong{color:var(--dsw-alias-label-primary,#eceef2);font-weight:500}.steward-detail-link{border:0;background:transparent;color:var(--dsw-alias-text-brand,#6d96f0);padding:0;font:inherit;cursor:pointer;text-decoration:none}.steward-detail-link:hover{text-decoration:underline;text-underline-offset:2px}.steward-ref-card{padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-base,rgba(0,0,0,.18));border-left:2px solid var(--dsw-alias-text-brand,#6d96f0);display:flex;flex-direction:column;gap:4px;min-width:0}.steward-ref-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8c909c)}.steward-ref-card-body{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto;color:var(--dsw-alias-label-primary,#dde0e8);font-size:12.5px;line-height:1.55}.steward-provenance-details{border-top:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.08));padding-top:6px;font-size:12px;color:var(--dsw-alias-label-tertiary,#8c909c)}.steward-provenance-details summary{cursor:pointer;user-select:none;width:fit-content;color:var(--dsw-alias-label-secondary,#b6bac6)}.steward-provenance-details p{margin:4px 0}.steward-provenance-details pre{margin:6px 0 0;padding:8px;border-radius:6px;background:var(--dsw-alias-bg-base,rgba(0,0,0,.22));font-size:11.5px;max-height:180px;overflow:auto}.steward-icon-row{display:flex;align-items:center;gap:4px;min-height:28px}.steward-icon-row[data-align=right]{justify-content:flex-end;margin-right:-6px}.steward-icon-row[data-align=left]{justify-content:flex-start;margin-left:-6px}.steward-icon-button{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-tertiary,#8c909c);cursor:pointer;border-radius:var(--dsw-radius-sm,6px);transition:background 100ms ease,color 100ms ease}.steward-icon-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));color:var(--dsw-alias-label-primary,#eceef2)}.steward-icon-button:disabled{opacity:.4;cursor:default}.steward-icon-button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#7aaaff);outline-offset:2px}.steward-icon-button[data-copied=true]{color:#4cc38a}.steward-context-menu{position:fixed;z-index:1200;min-width:192px;max-width:260px;padding:5px;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-2,#232429);border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));box-shadow:var(--dsw-elevation-medium,0 12px 32px rgba(0,0,0,.42));display:flex;flex-direction:column;gap:2px;font:13px/1.4 system-ui,-apple-system,BlinkMacSystemFont,sans-serif;color:var(--dsw-alias-label-primary,#eceef2);user-select:none}.steward-menu-item{display:flex;align-items:center;gap:9px;width:100%;padding:7px 10px;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background 90ms ease}.steward-menu-item:hover:not(:disabled),.steward-menu-item:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));outline:none}.steward-menu-item:disabled{opacity:.45;cursor:default}.steward-menu-item svg{flex-shrink:0;color:var(--dsw-alias-label-tertiary,#9aa0ae)}.steward-menu-sep{height:1px;margin:3px 6px;background:var(--dsw-alias-border-l3,rgba(255,255,255,.09))}.steward-composer-context{font-size:12px;color:var(--dsw-alias-label-secondary,#aeb2be);display:flex;flex-direction:column;gap:6px}.steward-context-chip{display:flex;flex-direction:column;gap:6px;padding:6px 10px;border-radius:10px;background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.05));border:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.09))}.steward-context-chip-row{display:flex;align-items:center;gap:8px;min-width:0;height:22px}.steward-context-chip-toggle{flex:1 1 auto;min-width:0;display:inline-flex;align-items:center;gap:6px;border:0;background:transparent;color:inherit;font:inherit;padding:0;cursor:pointer;text-align:left;white-space:nowrap;overflow:hidden}.steward-context-chip-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1 1 auto}.steward-context-chip-close{flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,#8c909c);cursor:pointer;font-size:15px;line-height:1}.steward-context-chip-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));color:var(--dsw-alias-label-primary,#eceef2)}.steward-context-chip-body{padding-top:6px;border-top:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.08));display:flex;flex-direction:column;gap:6px}.steward-context-chip-body p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;max-height:140px;overflow:auto;color:var(--dsw-alias-label-primary,#dde0e8)}.steward-context-chip-body textarea{width:100%;box-sizing:border-box;min-height:68px;max-height:150px;resize:vertical;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));background:var(--dsw-alias-bg-base,rgba(0,0,0,.2));color:var(--dsw-alias-label-primary,#eceef2);font:inherit}.steward-message-flash{animation:stewardFlash 1.4s ease}@keyframes stewardFlash{0%{box-shadow:0 0 0 2px var(--dsw-alias-text-brand,#6d96f0)}100%{box-shadow:0 0 0 0 transparent}}.steward-session [data-steward-router-composer] [data-conversation-content],.steward-session [data-steward-router-composer] [data-conversation-content]>div{overflow:visible}.steward-session{color:var(--dsw-alias-label-primary);font:14px/1.6 system-ui,-apple-system,BlinkMacSystemFont,sans-serif}.steward-native-title-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.steward-settings-button{font:13px/1.4 inherit;color:var(--dsw-alias-label-secondary,#b6bac6);min-height:32px;padding:4px 10px;background:transparent;border:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.12));border-radius:8px;cursor:pointer;transition:background 120ms ease,color 120ms ease}.steward-settings-button:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));color:var(--dsw-alias-label-primary,#eceef2)}.steward-settings-button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#7aaaff);outline-offset:3px}.steward-native-title-row>.steward-sidebar-toggle{margin-left:auto;flex-shrink:0}.steward-native-heading [role=tablist]{display:flex;gap:22px;padding-top:10px}.steward-native-heading [role=tab]{font:13.5px/1.4 inherit;background:transparent;border:0;padding:0 0 9px;color:var(--dsw-alias-label-caption,#8c909c);cursor:pointer;transition:color 120ms ease}.steward-native-heading [role=tab]:hover{color:var(--dsw-alias-label-primary,#eceef2)}.steward-native-heading [role=tab][aria-selected=true]{color:var(--dsw-alias-text-brand,#618be8);border-bottom:2px solid currentColor;font-weight:500}.steward-native-heading{padding:12px 24px 0;border-bottom:1px solid var(--dsw-alias-border-l3)}.steward-scope-caption{font-size:12px;color:var(--dsw-alias-label-caption)}.steward-native-user{align-self:stretch;margin:14px 0;display:flex;flex-direction:column;align-items:stretch;gap:6px}.steward-native-user>.steward-icon-row{justify-content:flex-end}.steward-native-assistant-header{align-self:stretch;display:flex;flex-direction:column;align-items:flex-start;min-width:0;max-width:100%}.steward-session [data-chat-flow-kind=steward-assistant-header]{margin-bottom:0!important}.steward-session [data-chat-flow-kind=steward-assistant-header]+[data-chat-flow-kind=assistant-step]{margin-top:6px!important}@media (hover:hover){.steward-native-user[data-actions-reveal=hover] .steward-icon-row{opacity:0;transition:opacity 80ms}.steward-native-user[data-actions-reveal=hover]:hover .steward-icon-row,.steward-native-user[data-actions-reveal=hover]:focus-within .steward-icon-row{opacity:1;transition:none}}.steward-routing-row{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-caption);padding:10px 0}.steward-routing-recovery{margin:12px 0;color:var(--dsw-alias-label-caption)}.steward-recovery-actions{display:flex;gap:12px;flex-wrap:wrap}.steward-recovery-actions button{border:0;background:transparent;color:inherit;cursor:pointer;font:inherit}.steward-routing-recovery:has(.steward-route-clarification){color:var(--dsw-alias-label-primary,#ddd)}.steward-route-clarification{display:flex;flex-direction:column;align-items:flex-start;gap:12px;min-width:0}.steward-route-clarification .steward-route-note{display:block;margin:0;color:var(--dsw-alias-label-secondary,#b3b6bb);font-size:12px;line-height:1.6}.steward-route-clarification p{margin:0}.steward-route-options{display:flex;flex-wrap:wrap;gap:10px;max-width:100%;min-width:0}.steward-session .steward-route-clarification button{box-sizing:border-box;min-height:44px;max-width:100%;padding:9px 14px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary,#ddd) 50%,var(--dsw-alias-bg-base,#151517));border-radius:8px;background:var(--dsw-alias-bg-layer-1,#232324);color:var(--dsw-alias-label-primary,#ddd);font:inherit;font-weight:500;line-height:1.5;text-align:left;white-space:normal;overflow-wrap:anywhere;cursor:pointer}.steward-session .steward-route-clarification button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid,#353638);border-color:var(--dsw-alias-label-primary,#ddd)}.steward-session .steward-route-clarification button:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,#ffffff24)}.steward-session .steward-route-clarification button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#7aaaff);outline-offset:3px}.steward-session .steward-route-clarification button:disabled{color:var(--dsw-alias-label-secondary,#b3b6bb);border-color:var(--dsw-alias-border-l4,#555);background:var(--dsw-alias-bg-base,#151517);cursor:default}.steward-session .steward-route-clarification .steward-route-explain{background:transparent;font-weight:400}.steward-route-free-answer{display:flex;flex-wrap:wrap;align-items:center;gap:10px;color:var(--dsw-alias-label-secondary,#b3b6bb);font-size:12px}.steward-session [data-chat-flow-kind=steward-routing]:empty{display:none}.steward-send-topic,.steward-browse-control button{font:13px/1.4 inherit;background:transparent;color:var(--dsw-alias-label-secondary,#c4c8d2);border:0;border-radius:7px;padding:4px 8px;cursor:pointer;transition:background 100ms ease,color 100ms ease}.steward-send-topic:hover,.steward-browse-control button:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.07));color:var(--dsw-alias-label-primary,#eceef2)}.steward-browse-control{display:flex;align-items:center;gap:4px}.steward-latest{font-size:11px;color:#388c73}.steward-pending{padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px}.steward-pending p{margin:4px 0}.steward-session [data-steward-unified-chat]{padding:0 16px}";
  function renderInlineText(text, keyPrefix) {
    if (!/`|\*\*/.test(text)) return text;
    const parts = [];
    const regex = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
    let last = 0, match, idx = 0;
    while ((match = regex.exec(text)) !== null) {
      if (match.index > last) parts.push(text.slice(last, match.index));
      const token = match[0];
      if (token.startsWith('`')) parts.push(h('code', { key: `${keyPrefix}-c${idx++}`, className: 'steward-inline-code' }, token.slice(1, -1)));
      else parts.push(h('strong', { key: `${keyPrefix}-b${idx++}` }, token.slice(2, -2)));
      last = match.index + token.length;
    }
    if (last < text.length) parts.push(text.slice(last));
    return parts.length === 1 ? parts[0] : parts;
  }
  function renderRichText(text) {
    const raw = String(text ?? '');
    if (!raw) return null;
    if (!/(```|\n\n|^\s*(?:#{1,3}\s|[-*]\s|\d+\.\s)|`[^`\n]+`|\*\*[^*\n]+\*\*)/m.test(raw)) {
      return h('p', { className: 'steward-para' }, raw);
    }
    const blocks = [];
    const fence = /```[^\n]*\n([\s\S]*?)```/g;
    let cursor = 0, match, key = 0;
    const pushText = chunk => {
      for (const part of chunk.split(/\n{2,}/)) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const lines = trimmed.split('\n');
        if (lines.length === 1 && /^#{1,3}\s+/.test(trimmed)) {
          const level = trimmed.match(/^(#{1,3})\s+/)[1].length;
          blocks.push(h(`h${level + 2}`, { key: `b-${key++}`, className: 'steward-md-heading' }, renderInlineText(trimmed.slice(level + 1), `h${key}`)));
        } else if (lines.every(line => /^\s*[-*]\s+/.test(line))) {
          blocks.push(h('ul', { key: `b-${key++}`, className: 'steward-md-list' }, lines.map((line, i) => h('li', { key: i }, renderInlineText(line.replace(/^\s*[-*]\s+/, ''), `u${key}-${i}`)))));
        } else if (lines.every(line => /^\s*\d+\.\s+/.test(line))) {
          blocks.push(h('ol', { key: `b-${key++}`, className: 'steward-md-list' }, lines.map((line, i) => h('li', { key: i }, renderInlineText(line.replace(/^\s*\d+\.\s+/, ''), `o${key}-${i}`)))));
        } else {
          blocks.push(h('p', { key: `b-${key++}`, className: 'steward-para' }, renderInlineText(trimmed, `p${key}`)));
        }
      }
    };
    while ((match = fence.exec(raw)) !== null) {
      if (match.index > cursor) pushText(raw.slice(cursor, match.index));
      blocks.push(h('pre', { key: `b-${key++}`, className: 'steward-code-block' }, h('code', null, match[1].replace(/\n$/, ''))));
      cursor = match.index + match[0].length;
    }
    if (cursor < raw.length) pushText(raw.slice(cursor));
    return blocks.length ? blocks : h('p', { className: 'steward-para' }, raw);
  }
  function StewardContextMenu({ menu, onClose, items }) {
    const ref = React.useRef(null);
    const [pos, setPos] = React.useState({ left: menu.x, top: menu.y });
    React.useLayoutEffect(() => {
      setPos({ left: menu.x, top: menu.y });
      const el = ref.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const pad = 8;
      const left = Math.max(pad, Math.min(menu.x, window.innerWidth - rect.width - pad));
      const top = Math.max(pad, Math.min(menu.y, window.innerHeight - rect.height - pad));
      setPos({ left, top });
    }, [menu.x, menu.y]);
    React.useEffect(() => {
      const onPointerDown = event => { if (ref.current && !ref.current.contains(event.target)) onClose(); };
      const onKeyDown = event => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } };
      const onScrollOrResize = () => onClose();
      window.addEventListener('pointerdown', onPointerDown, true);
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('resize', onScrollOrResize);
      window.addEventListener('scroll', onScrollOrResize, true);
      return () => {
        window.removeEventListener('pointerdown', onPointerDown, true);
        window.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('resize', onScrollOrResize);
        window.removeEventListener('scroll', onScrollOrResize, true);
      };
    }, [onClose]);
    return h('div', { ref, role: 'menu', 'aria-label': '消息操作', className: 'steward-context-menu', style: { left: `${pos.left}px`, top: `${pos.top}px` }, onContextMenu: event => event.preventDefault() },
      items.map((item, idx) => item.separator
        ? h('div', { key: `sep-${idx}`, className: 'steward-menu-sep', role: 'separator' })
        : h('button', { key: item.id, type: 'button', role: 'menuitem', className: 'steward-menu-item', disabled: !!item.disabled, onClick: () => { onClose(); item.onSelect(); } }, item.icon, h('span', null, item.label))));
  }
  function NativeConversation({ nativeClient, view, handle, renderSlot, SessionProvider }) {
    const container = React.useRef(null), state = React.useRef(view), listeners = React.useRef(new Set());
    state.current = view;
    const bridge = React.useMemo(() => ({
      getSnapshot: () => state.current,
      subscribe: listener => { listeners.current.add(listener); return () => listeners.current.delete(listener); },
      prepare: (...args) => state.current.prepare(...args), complete: (...args) => state.current.complete(...args), stage: (...args) => state.current.stage(...args), preparationFailed: (...args) => state.current.preparationFailed(...args), submit: (...args) => state.current.submit(...args), onDraft: text => state.current.onDraft(text), loadOlder: () => state.current.loadOlder(),
      notice: message => state.current.notice(message),
    }), []);
    React.useLayoutEffect(() => { for (const listener of listeners.current) listener(); }, [view]);
    React.useEffect(() => {
      if (nativeClient.SessionShell) return;
      const lifetime = new AbortController(); let mounted;
      nativeClient.mount(container.current, bridge, { signal: lifetime.signal, onState: message => state.current.setStatus(message) })
        .then(value => { if (lifetime.signal.aborted) void value.dispose(); else { mounted = value; handle.current = value; } })
        .catch(error => { if (!lifetime.signal.aborted) state.current.notice(error.message ?? String(error)); });
      return () => { lifetime.abort(); handle.current = null; if (mounted) void mounted.dispose(); };
    }, [nativeClient, view.authorityId, view.conversationId]);
    return nativeClient.SessionShell ? h(nativeClient.SessionShell, { bridge, handle, renderSlot, SessionProvider }) : h("div", { ref: container, style: { flex: 1, minHeight: 0 }, "data-steward-native-host": "" });
  }
  const correctionStyles="    .steward-correction-dialog{box-sizing:border-box;width:min(720px,calc(100vw - 24px));max-height:88dvh;overflow:auto;padding:24px;color:var(--dsw-alias-label-primary,#ddd);background:var(--dsw-alias-bg-base,#1b1b1e);border:1px solid var(--dsw-alias-border-l2,#555);border-radius:16px;font:14px/1.6 system-ui}.steward-correction-dialog::backdrop{background:#0008}.steward-correction-dialog *{box-sizing:border-box}.steward-correction-heading{display:flex;justify-content:space-between;align-items:center;gap:16px}.steward-correction-heading h2{margin:0;font-size:20px}.steward-correction-dialog label{display:flex;flex-direction:column;gap:6px;margin:16px 0}.steward-correction-dialog input,.steward-correction-dialog select,.steward-correction-dialog textarea,.steward-correction-dialog button{font:inherit;color:inherit;background:var(--dsw-alias-bg-base,#25272b);border:1px solid var(--dsw-alias-border-l2,#555);border-radius:8px;padding:8px 12px;min-width:0;min-height:44px}.steward-correction-dialog textarea{resize:vertical;min-height:90px}.steward-correction-dialog button{cursor:pointer;margin:4px 0}.steward-correction-dialog button:hover:not(:disabled){background:var(--dsw-alias-bg-l2,#303237)}.steward-correction-dialog button:disabled{opacity:.5;cursor:default}.steward-correction-dialog :is(button,input,select,textarea):focus-visible{outline:2px solid var(--dsw-alias-accent-primary,#75b9d3);outline-offset:2px}.steward-correction-dialog .steward-correction-check{flex-direction:row;align-items:center}.steward-correction-check input{min-height:0}.steward-correction-original{white-space:pre-wrap;overflow-wrap:anywhere;max-height:240px;overflow:auto}.steward-icon-button{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-caption,#888);cursor:pointer;border-radius:6px}.steward-icon-button:hover{background:var(--dsw-alias-bg-hover,#303237)}.steward-icon-button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#7aaaff);outline-offset:3px}";
  function CorrectionControls({invoke,conversationId,message,open,onClose,onChanged,operation}) {
    const [state,setState]=React.useState({loading:true}),[query,setQuery]=React.useState(""),[page,setPage]=React.useState({cursor:undefined,previous:[]}),[targets,setTargets]=React.useState({items:[],loading:false,hasMore:false});
    const [target,setTarget]=React.useState(""),[targetSeat,setTargetSeat]=React.useState(""),[seats,setSeats]=React.useState({items:[],complete:false,loading:false}),[excerpt,setExcerpt]=React.useState(""),[question,setQuestion]=React.useState(""),[attachments,setAttachments]=React.useState(false),[working,setWorking]=React.useState(false),[uncertain,setUncertain]=React.useState(false),[notice,setNotice]=React.useState("");
    const dialog=React.useRef(null),generation=React.useRef(0),priorFocus=React.useRef(null),selectedTarget=React.useRef(null),identity=message?.id;
    const [seatRevision,setSeatRevision]=React.useState(0);
    const load=async()=>{if(!message)return;const request=++generation.current;setState(old=>({...old,loading:true,error:""}));try{const value=await invoke("stewardCorrectionOptions",{conversationId,messageId:message.id});if(request===generation.current){setState({value,loading:false});setSeatRevision(old=>old+1);}}catch(error){if(request===generation.current)setState(old=>({...old,loading:false,error:failureText(error)}));}};
    React.useEffect(()=>{if(!identity){setState({loading:false});setExcerpt("");setQuestion("");return;}setQuery("");setPage({cursor:undefined,previous:[]});setTarget("");setExcerpt("");setQuestion("");setAttachments(false);setNotice("");setUncertain(!!operation.current);void load();return()=>{generation.current++;};},[identity,conversationId]);
    React.useEffect(()=>{const node=dialog.current;if(open&&message&&!node.open){priorFocus.current=document.activeElement;node.showModal();}else if(!open&&node.open){node.close();if(priorFocus.current?.isConnected)priorFocus.current.focus?.();}},[open,identity]);
    React.useEffect(()=>{if(!open||!message)return;let active=true;setTargets(old=>({...old,loading:true,error:""}));const timer=setTimeout(()=>{void invoke("stewardTopics",{conversationId,...(query.trim()?{query:query.trim()}:{}),...(page.cursor?{cursor:page.cursor}:{}),limit:8}).then(value=>{if(active)setTargets({...value,loading:false});}).catch(error=>{if(active)setTargets({items:[],loading:false,hasMore:false,error:failureText(error)});});},180);return()=>{active=false;clearTimeout(timer);};},[open,identity,query,page.cursor,conversationId]);
    React.useEffect(()=>{setTargetSeat("");if(!open||!target){setSeats({items:[],complete:false,loading:false});return;}let active=true;setSeats({items:[],complete:false,loading:true});void invoke("stewardTopicSessions",{topic:{conversationId,scope:fromKey(target)}}).then(value=>{if(active)setSeats({items:value.seats,complete:value.complete,loading:false});}).catch(error=>{if(active)setSeats({items:[],complete:false,loading:false,error:failureText(error)});});return()=>{active=false;};},[open,target,conversationId,seatRevision]);
    const current=state.value?.message??message,correction=state.value?.correction,disabled=working||uncertain||state.loading||!!state.error;
    const recipient=seats.items.find(item=>item.id===targetSeat),requiresSeat=!seats.complete||seats.items.length>1;
    const attachmentCount=(state.value?.original?.content??[]).filter(item=>item.type==="file"||item.type==="image").length;
    const choices=new Map(targets.items.map(item=>[scopeKey(item.topic.scope),item.title]));
    if(target&&!choices.has(target))choices.set(target,selectedTarget.current?.value===target?selectedTarget.current.label:"已选择的目标话题");
    const perform=async(method,input)=>{if(working)return;const action=operation.current??{method,input};operation.current=action;setWorking(true);setNotice("");try{const result=await invoke(action.method,action.input);operation.current=null;setUncertain(false);await load();onChanged?.();setNotice(action.method==="stewardCorrectionHandoff"?"所选资料已移交并请求只读复核；原执行没有重放。":result.notice??(result.kind==="retargeted"?"待投原请求已改投一次，原记录保留。":"纠正关系已记录，原执行与副作用保持不变。"));}catch(error){const rejected=["CONFLICT","FORBIDDEN","INVALID","CLARIFICATION","BUSY","NOT_FOUND"].includes(error?.details?.reason??error?.code);if(rejected)operation.current=null;setUncertain(!rejected);setNotice(rejected?`操作未完成：${failureText(error)}。请刷新核对。`:`结果尚未确认：${failureText(error)}。可重试同一操作，不要重发原请求。`);}finally{setWorking(false);}};
    const chooseSelection=()=>{const value=globalThis.getSelection?.().toString()??"";if(!value||value.length>2000||!current?.text?.includes(value)){setNotice("请从这条来源记录选择连续原文，长度不超过2000字；不会自动截断。");return;}setExcerpt(value);setNotice("");};
    const correctionId=correction?.correctionId;
    return h("dialog",{ref:dialog,className:"steward-correction-dialog","aria-label":"纠正消息归属",onClose,onCancel:onClose},
      h("style",null,correctionStyles),h("div",{className:"steward-correction-heading"},h("h2",null,"纠正这条消息的归属"),h("button",{type:"button",onClick:onClose},"关闭")),
      h("p",null,"先核对原请求是否已开始。改归属不会撤销已发生的副作用，也不会把普通纠正当作重新执行授权。"),
      state.loading&&h("p",{role:"status"},"正在核对原请求状态…"),state.error&&h("p",{role:"alert"},state.error),
      state.value&&h(React.Fragment,null,h("p",null,state.value.reason),h("details",null,h("summary",null,"查看这条来源原文"),h("p",{className:"steward-correction-original"},current.text)),correction&&h("p",{role:"status"},correction.notice),
        (!correction||correction.needsRecipient)&&h("form",{onSubmit:event=>{event.preventDefault();void perform("stewardCorrect",{commandId:crypto.randomUUID(),conversationId,messageId:current.id,expectedRevision:current.revision,...(correction?.needsRecipient?{resumeCorrectionId:correction.correctionId,expectedCorrectionRevision:correction.revision}:{}),target:fromKey(target),...(recipient?{recipient:{id:recipient.id,token:recipient.token}}:{})});}},
          h("label",null,"搜索已有目标话题",h("input",{type:"search",value:query,disabled,onChange:event=>{setQuery(event.target.value);setPage({cursor:undefined,previous:[]});}})),
          h("label",null,"纠正后的目标话题",h("select",{value:target,disabled,onChange:event=>{selectedTarget.current={value:event.target.value,label:choices.get(event.target.value)};setTarget(event.target.value);}},h("option",{value:""},"请选择已有目标"),...[...choices].map(([key,title])=>h("option",{key,value:key},title)))),
          targets.loading&&h("p",{role:"status"},"正在读取这一页话题…"),targets.error&&h("p",{role:"alert"},targets.error),
          target&&h("label",null,"具体承接会话",h("select",{value:targetSeat,disabled:disabled||seats.loading,onChange:event=>setTargetSeat(event.target.value)},h("option",{value:""},requiresSeat?"请选择明确承接会话":"使用该话题的唯一承接会话"),...seats.items.map(seat=>h("option",{key:seat.id,value:seat.id},`${seat.title} · ${{discussion:"讨论会话","task-coordinator":"任务负责会话","project-coordinator":"项目统筹会话"}[seat.role]??seat.role} · ${seat.responsibility||"尚未记录职责"}`)))),seats.error&&h("p",{role:"alert"},seats.error),
          h("div",{className:"steward-controls"},h("button",{type:"button",disabled:disabled||!page.previous.length,onClick:()=>setPage(old=>({cursor:old.previous.at(-1),previous:old.previous.slice(0,-1)}))},"上一页目标"),h("button",{type:"button",disabled:disabled||!targets.hasMore||!targets.nextCursor,onClick:()=>setPage(old=>({cursor:targets.nextCursor,previous:[...old.previous,old.cursor]}))},"下一页目标")),
          h("button",{type:"submit",disabled:disabled||!target||state.value.pending||seats.loading||!!seats.error||(requiresSeat&&!recipient)},correction?.needsRecipient?"确认新承接会话，续接同一次纠正":state.value.canRetarget?"撤回待投并改投原请求（含附件）":"记录纠正，旧执行不重放")),
        correction?.kind==="review-required"&&h("form",{onSubmit:event=>{event.preventDefault();void perform("stewardCorrectionHandoff",{commandId:crypto.randomUUID(),conversationId,correctionId,sourceMessageId:current.id,expectedSourceRevision:current.revision,excerpt,text:question.trim(),includeAttachments:attachments});}},
          h("h3",null,"明确移交资料并请复核"),h("p",null,"只分享你选定的连续原文与明确勾选的附件。目标会话只读复核，不自动创建任务或重跑旧执行。"),
          h("button",{type:"button",disabled,onClick:chooseSelection},"使用当前选中的来源原文"),
          h("label",null,"明确移交的连续原文片段",h("textarea",{value:excerpt,disabled,placeholder:"请从上方来源原文选择或粘贴连续片段，不会默认代选。",onChange:event=>setExcerpt(event.target.value)})),h("p",{role:excerpt.length>2000?"alert":undefined},`${excerpt.length} / 2000 字；超出时请重新选择，不会截断。`),
          h("label",null,"请目标会话复核什么",h("textarea",{value:question,maxLength:8000,disabled,onChange:event=>setQuestion(event.target.value)})),
          attachmentCount>0&&h("label",{className:"steward-correction-check"},h("input",{type:"checkbox",checked:attachments,disabled,onChange:event=>setAttachments(event.target.checked)}),` 同时分享原请求的 ${attachmentCount} 个附件`),
          h("button",{type:"submit",disabled:disabled||!correctionId||!excerpt.trim()||excerpt.length>2000||!current.text.includes(excerpt)||!question.trim()},"移交所选资料并请复核"))),
      notice&&h("p",{role:uncertain?"alert":"status"},notice),uncertain&&h("button",{type:"button",disabled:working,onClick:()=>void perform()},"重试同一纠正操作"),h("button",{type:"button",disabled:working,onClick:()=>void load()},"刷新纠正状态"));
  }
  function StewardPanel({ visible = true, invoke, readCoordinatorPanelUrl, openSession: openLocalSession = () => {}, openTask = () => {}, openSettings = () => {}, conversationId = "main", demoLabel, nativeClient: nativeClientAdapter, renderSlot, SessionProvider }) {
    const [snapshot, setSnapshot] = React.useState(null), [text, setText] = React.useState("");
    const nativeClient = snapshot?.remoteSteward ? undefined : nativeClientAdapter;
    const [selected, setSelected] = React.useState("auto"), [reply, setReply] = React.useState(null), [selectedRecipient,setSelectedRecipient]=React.useState(null);
    const [busy, setBusy] = React.useState(false), [error, setError] = React.useState("");
    const openSession = id => snapshot?.remoteSteward ? setError("此原会话位于中央节点，请在中央网页打开。") : openLocalSession(id);
    const [refreshError, setRefreshError] = React.useState("");
    const [coordinatorPanelUrl, setCoordinatorPanelUrl] = React.useState(null);
    const [nativeStatus, setNativeStatus] = React.useState("");
    const nativeHandle = React.useRef(null);
    const [progress,setProgress]=React.useState({identity:'',values:{}}),[progressRecord,setProgressRecord]=React.useState(null);
    const progressIdentity=`${snapshot?.authorityId??''}:${conversationId}`;
    const notificationIds=(snapshot?.messages??[]).filter(message=>message.role==='notification'&&message.scope.kind==='project'&&message.provenance).map(message=>message.id);
    const notificationKey=notificationIds.join(':');
    React.useEffect(()=>{setProgressRecord(null);},[progressIdentity]);
    React.useEffect(()=>{
      let current=true;
      if(snapshot?.authorityId)void (async()=>{
        for(let offset=0;offset<notificationIds.length;offset+=100){
          const rows=await invoke('stewardProgress',{conversationId,messageIds:notificationIds.slice(offset,offset+100)});
          if(!current)return;
          setProgress(previous=>({identity:progressIdentity,values:{...(previous.identity===progressIdentity?previous.values:{}),...Object.fromEntries(rows.map(row=>[row.messageId,row.presentation]))}}));
        }
      })().catch(()=>{if(current)setError('进展说明暂时无法读取，请稍后刷新；原始记录仍保留。');});
      return()=>{current=false;};
    },[progressIdentity,notificationKey]);
    const displayedMessages=(snapshot?.messages??[]).map(message=>progress.identity===progressIdentity&&progress.values[message.id]?{...message,presentation:progress.values[message.id]}:message);
    const [inspectionScope, setInspectionScope] = React.useState(null);
    const [overview,setOverview] = React.useState(false), [routeQuestion,setRouteQuestion] = React.useState(null);
    const [correctionView,setCorrectionView]=React.useState({message:null,open:false}),correctionOperation=React.useRef(null);
    const openCorrection=message=>{if(snapshot?.remoteSteward){setError("消息归属调整请在中央网页使用。");return;}if(correctionOperation.current&&correctionView.message?.id!==message.id){setError("上一次纠正结果尚未确认，请先核实该操作；其它消息仍可正常发送。");setCorrectionView(old=>({...old,open:true}));return;}setCorrectionView({message,open:true});};
    const correctionControls=()=>h(CorrectionControls,{invoke,conversationId,message:correctionView.message,open:correctionView.open,onClose:()=>setCorrectionView(old=>({...old,open:false})),onChanged:()=>void latest(),operation:correctionOperation});
    const [pending, setPending] = React.useState([]);
    const lastInput = React.useRef(null), pendingRequests = React.useRef([]), inFlight = React.useRef(new Set()), activeConversation = React.useRef(conversationId);
    activeConversation.current = conversationId;
    const [recovery, setRecovery] = React.useState(null);
    const [gateProject,setGateProject] = React.useState(null), [gateNotice,setGateNotice] = React.useState(null);
    const [quote, setQuote] = React.useState(null), [loadingOlder, setLoadingOlder] = React.useState(false);
    const initialized = React.useRef(false), alive = React.useRef(true), log = React.useRef(null), follow = React.useRef(true);
    const current = React.useRef(null), appendCursor = React.useRef(0), anchor = React.useRef(null), sentFocus = React.useRef(null);
    const pendingKey = snapshot?.authorityId ? `dsh-steward-pending:${encodeURIComponent(snapshot.authorityId)}:${conversationId}` : null;
    const savePending = update => {
      const value = update(pendingRequests.current);
      pendingRequests.current = value; setPending(value);
      try { if (!pendingKey) return false; if (value.length) localStorage.setItem(pendingKey, JSON.stringify(value)); else localStorage.removeItem(pendingKey); return true; } catch { return false; }
    };
    const updatePending = (request, status, reason = "") => savePending(items => {
      const entry = { request, status, reason, preparedAt: pendingRequests.current.find(item => item.request.commandId === request.commandId)?.preparedAt ?? Date.now() };
      return items.some(item => item.request.commandId === request.commandId)
        ? items.map(item => item.request.commandId === request.commandId ? entry : item) : [...items, entry];
    });
    const removePending = commandId => savePending(items => items.filter(item => item.request.commandId !== commandId));
    const sameAuthority = (request, authorityId, value) => alive.current && activeConversation.current === request.conversationId &&
      current.current?.authorityId === authorityId && (!value || value.authorityId === authorityId);
    const sourceAvailable = request => (!request.replyTo || snapshot?.messages.some(message => message.id === request.replyTo)) &&
      (!request.quote || snapshot?.messages.some(message => message.id === request.quote.messageId));
    async function restorePending(request) {
      if (!sourceAvailable(request)) return;
      if (nativeClient && (!nativeHandle.current || nativeHandle.current.getDraft().trim() || nativeHandle.current.hasAttachments())) { setError("原生输入框尚未就绪或已有草稿，请保留草稿后再恢复原文。"); return; }
      if (nativeClient) { try { await nativeHandle.current.restoreRequest(request); } catch (failure) { setError(failureText(failure)); return; } } else setText(request.text);
      if (request.preparingAttachments && (request.uploads?.length ?? 0) < request.preparingAttachments) setError(`原文已恢复，请重新附加 ${request.preparingAttachments} 个尚未保存的附件。`);
      if (request.target) setSelected(scopeKey(request.target)); else setSelected(request.routeCreateTopic && !request.routeQuestionId ? "new-topic" : "auto");
      setSelectedRecipient(request.recipient&&!request.replyTo?{...request.recipient,label:"已恢复的指定会话"}:null);
      setReply(request.replyTo ? snapshot.messages.find(message => message.id === request.replyTo) : null);
      setQuote(request.quote ? { ...request.quote, scope: snapshot.messages.find(message => message.id === request.quote.messageId).scope } : null);
      removePending(request.commandId);
    }
    const accept = (value, mode = "latest") => {
      if (!alive.current) return;
      const previous = current.current;
      if (previous && previous.authorityId !== value.authorityId) {
        current.current = null; appendCursor.current = 0; anchor.current = null; sentFocus.current = null;
        initialized.current = false; pendingRequests.current = []; setPending([]);
        setSnapshot(null); setReply(null); setSelectedRecipient(null);setCorrectionView({message:null,open:false});correctionOperation.current=null;setQuote(null); setRecovery(null); setGateProject(null); setGateNotice(null);
        return;
      }
      const merged = new Map((mode === "latest" ? [] : previous?.messages ?? []).map(message => [message.id, message]));
      if (!nativeClient && value.commandMessage && !value.messages?.some(message=>message.id===value.commandMessage.id)) {
        sentFocus.current=value.commandMessage.id;follow.current=false;
      }
      for (const message of [...(value.messages ?? []), ...(value.commandMessage?[{...value.commandMessage,receiptOnly:!value.messages?.some(item=>item.id===value.commandMessage.id)}]:[])]) {
        if ((merged.get(message.id)?.revision ?? -1) <= (message.revision ?? 0)) merged.set(message.id, message);
      }
      for (const update of value.updates ?? []) {
        const message = merged.get(update.id);
        if (message && message.revision <= update.revision) merged.set(update.id, { ...message, ...update });
      }
      const ordered = [...merged.values()].sort((a, b) => a.seq - b.seq);
      const messages = mode === "older" || (mode === "append" && !follow.current) ? ordered.slice(0, 300) : ordered.slice(-300);
      const next = { ...value, messages };
      current.current = next;
      if (mode !== "older") appendCursor.current = Math.max(appendCursor.current, value.page?.lastSeq ?? 0);
      setSnapshot(next);
      if (!initialized.current) { initialized.current = true; setSelected("auto"); }
    };
    React.useEffect(() => {
      alive.current = true;
      initialized.current = false;
      current.current = null; appendCursor.current = 0;
      let stopped = false, timer, waiting, plannerRequired = false;
      setRefreshError(""); setCoordinatorPanelUrl(null);
      async function refresh() {
        const known = current.current;
        waiting = !known ? setTimeout(() => {
          if (!stopped) setRefreshError("连接尚未就绪，请确认当前 DSH 页面已连接；可重新加载页面后再试。");
        }, 10000) : undefined;
        try {
          const value = await invoke("stewardReconcile", { conversationId, limit: 50,
            ...(known ? { afterSeq: appendCursor.current, knownIds: known.messages.map(message => message.id) } : {}) });
          if (!stopped) { accept(value, known ? "append" : "latest"); setRefreshError(""); }
        }
        catch (failure) {
          clearTimeout(waiting);
          plannerRequired = failure.details?.reason === "PLANNER_REQUIRED";
          if (!stopped) setRefreshError(plannerRequired
            ? "本机未提供中央规划服务，管家对话保存在中央节点。请在浏览器打开中央节点的 DSH 页面，再点击侧栏“管家”；本机仍可使用普通会话与执行任务。"
            : ["FORBIDDEN", "UNAUTHORIZED"].includes(failure.details?.reason)
              ? `无法访问管家，请核对当前登录身份与访问权限：${failureText(failure)}`
              : `管家暂时无法读取，正在自动重连：${failureText(failure)}`);
          if ((plannerRequired || failure.details?.reason === "CENTRAL_UNAVAILABLE") && readCoordinatorPanelUrl) {
            try {
              const url = await readCoordinatorPanelUrl();
              if (!stopped) setCoordinatorPanelUrl(url);
            } catch {}
          }
        }
        finally { clearTimeout(waiting); if (!stopped && !plannerRequired) timer = setTimeout(refresh, 1500); }
      }
      void refresh();
      return () => { stopped = true; alive.current = false; clearTimeout(timer); clearTimeout(waiting); };
    }, [conversationId, invoke, readCoordinatorPanelUrl]);
    React.useEffect(() => {
      if (!pendingKey) return;
      let restored = [];
      try {
        const stored = JSON.parse(localStorage.getItem(pendingKey) ?? "null");
        const entries = Array.isArray(stored) ? stored : stored ? [{ request: stored }] : [];
        restored = entries.filter(item => item.request?.conversationId === conversationId && typeof item.request.commandId === "string" && typeof item.request.text === "string")
          .map(item => item.request.preparingAttachments ? {...item,request:item.request,status:"not-admitted",reason:"附件尚未完成保存，本条未发送；请恢复原文并重新附加文件。"} : item.status === "not-admitted" ? item : { ...item, request: item.request, status: "unknown", reason: "本机保存的原请求；服务器是否已登记仍需核实。" });
      } catch {}
      pendingRequests.current = restored; setPending(restored);
      let focus;
      try { const saved = JSON.parse(localStorage.getItem(pendingKey.replace('dsh-steward-pending:', 'dsh-steward-focus:')) ?? 'null'); if (saved && typeof saved.commandId === 'string' && Number.isFinite(saved.preparedAt)) focus = saved; } catch {}
      const newest = restored.at(-1);
      lastInput.current = newest && (!focus || (newest.preparedAt ?? 0) > focus.preparedAt) ? { commandId: newest.request.commandId, preparedAt: newest.preparedAt ?? 0 } : focus ?? null;
    }, [pendingKey]);
    React.useLayoutEffect(() => {
      if (!log.current) return;
      if (sentFocus.current) {
        const item=log.current.querySelector(`[data-message-id="${CSS.escape(sentFocus.current)}"]`);
        if(item)log.current.scrollTop+=item.getBoundingClientRect().top-log.current.getBoundingClientRect().top;
        sentFocus.current=null;
      } else if (anchor.current) {
        const item = log.current.querySelector(`[data-message-id="${CSS.escape(anchor.current.id)}"]`);
        if (item) log.current.scrollTop += item.getBoundingClientRect().top - anchor.current.top;
        anchor.current = null;
      } else if (follow.current) log.current.scrollTop = log.current.scrollHeight;
    }, [snapshot?.messages]);
    const projects = snapshot?.projects ?? [], independentTopics = snapshot?.topics ?? [];
    const label = scope => scope?.kind === "project" ? projects.find(project => project.projectId === scope.projectId)?.title ?? "项目" : scope?.kind === "workbench" ? scope.topicId ? independentTopics.find(topic => topic.id === scope.topicId)?.title ?? "独立话题" : "工作区（历史）" : "闲聊（历史）";
    const replyMessage = reply;
    const effectiveScope = replyMessage?.scope ?? (selected && selected !== "auto" && selected !== "new-topic" ? fromKey(selected) : snapshot?.currentScope ?? {kind:"personal"});
    const pageFirst = snapshot?.messages.find(message=>!message.receiptOnly)?.seq ?? snapshot?.page?.firstSeq;
    const hasOlder = !!pageFirst && pageFirst > (snapshot.page?.firstStoredSeq ?? pageFirst);
    const hasUnseen = !!snapshot?.messages.length && snapshot.messages.at(-1).seq < (snapshot.page?.lastStoredSeq ?? 0);
    async function loadOlder() {
      if (!hasOlder || loadingOlder) return;
      setLoadingOlder(true); follow.current = false;
      const first = [...(log.current?.querySelectorAll("[data-message-id]") ?? [])].find(item => item.getBoundingClientRect().bottom > log.current.getBoundingClientRect().top);
      if (first) anchor.current = { id: first.dataset.messageId, top: first.getBoundingClientRect().top };
      try { const first=current.current.messages.find(message=>!message.receiptOnly)?.seq ?? current.current.page?.firstSeq;
        accept(await invoke("stewardSnapshot", { conversationId, beforeSeq:first, limit: 50 }), "older"); }
      catch (failure) { setError(failure.message ?? String(failure)); anchor.current = null; }
      finally { setLoadingOlder(false); }
    }
    async function latest() {
      try { const value = await invoke("stewardReconcile", { conversationId, limit: 50 }); follow.current = true; accept(value); }
      catch (failure) { setError(failure.message ?? String(failure)); }
    }
    const isNote = text => /^(?:记一下|帮我记一下|记一条|\/note(?:\s|$))/u.test(text.trim());
    async function transmit(request) {
      if (inFlight.current.has(request.commandId)) return;
      const authorityId = current.current?.authorityId;
      inFlight.current.add(request.commandId);
      updatePending(request, "sending", "请求正在发送或分流，尚未确认服务器登记。不会自动重发。");
      try {
        if (isNote(request.text)) {
          if(request.uploads?.length || request.preparingAttachments) throw Error("个人收件箱仅支持文字，请移除附件后保存。");
          const receipt = await invoke("personalCapture",{commandId:request.commandId,text:request.text});
          if(!receipt?.id) throw Error("未收到中央收件编号");
          if(!sameAuthority(request,authorityId)) return;
          removePending(request.commandId);
          setNativeStatus("已存入个人收件箱 · "+receipt.id+"，未派发。");
          return true;
        }
        const value = await invoke("stewardSend", request);
        if (!sameAuthority(request, authorityId, value)) return;
        accept(value, "append"); removePending(request.commandId);
        return true;
      } catch (failure) { if (sameAuthority(request, authorityId)) {
        const rejected = failure.details?.admission === "not-admitted" || (failure.details?.reason ?? failure.code) === "CLARIFICATION";
        updatePending(request, rejected ? "not-admitted" : "unknown", rejected
          ? `本条未发送：${failureText(failure)}。可恢复原文后修改，或重试原请求。`
          : `尚未确认发送结果：${failureText(failure)}。可核实或重试原请求，不会自动重发。`);
      } }
      finally { inFlight.current.delete(request.commandId); }
      return false;
    }
    async function reconcilePending(request) {
      if (inFlight.current.has(request.commandId)) return;
      const authorityId = current.current?.authorityId;
      inFlight.current.add(request.commandId); updatePending(request, "checking", "正在核实原请求。");
      try {
        const value = await invoke("stewardReconcile", { conversationId: request.conversationId, commandId: request.commandId });
        if (!sameAuthority(request, authorityId, value)) return;
        accept(value, "append");
        if (value.commandMessage || value.messages?.some(message => message.commandId === request.commandId)) removePending(request.commandId);
        else updatePending(request, "unknown", "尚未查到服务器登记；原请求仍可能在发送或分流中，不会自动重发。");
      } catch (failure) { if (sameAuthority(request, authorityId)) updatePending(request, "unknown", failureText(failure)); }
      finally { inFlight.current.delete(request.commandId); }
    }
    async function resolveWaiting() {
      if (!recovery) return;
      setBusy(true); setError("");
      try { const value = await invoke("stewardResolve", recovery); accept(value); setRecovery(null); const commandId = value.messages?.find(message => message.id === recovery.messageId)?.commandId; if (commandId) removePending(commandId); }
      catch (failure) { setError(`结束等待尚未确认：${failure.details?.detail ?? failure.message ?? String(failure)}。刷新核实后，可重试同一操作。`); }
      finally { setBusy(false); }
    }
    const chooseReply = message => { setSelectedRecipient(null); setRouteQuestion(null); setReply(message); setQuote(null); setSelected(scopeKey(message.scope)); setError(""); };
    const chooseQuote = message => {
      setRouteQuestion(null);
      const selectedText = globalThis.getSelection?.().toString() ?? "";
      const excerpt = selectedText.trim() && message.text.includes(selectedText) ? selectedText.slice(0, 2000) : message.text.slice(0, 2000);
      setQuote({ messageId: message.id, expectedRevision: message.revision, excerpt, scope: message.scope }); setReply(null); setError("");
    };
    const renderRouting = () => h("div", { className: "steward-routing" },
      snapshot?.messages.length >= 300 && h("small", null, "已载入 300 条消息；更早记录保留在服务器。"),
      hasOlder && h("button", { type: "button", disabled: loadingOlder, onClick: loadOlder }, loadingOlder ? "正在载入…" : "载入更早消息"),
      hasUnseen && h("button", { type: "button", onClick: latest }, "返回最新"),
      h("small", null, "当前仅支持文字；附件请在对应原会话中发送。"),
      reply && h("div", null, `回复 ${label(reply.scope)}：「${reply.text.slice(0, 90)}」`, " ", h("button", { type: "button", onClick: () => setReply(null) }, "取消回复")),
      quote && h("div", null, h("p", null, `明确分享 ${label(quote.scope)} 的连续原文到所选目标`), h("textarea", { "aria-label": "引用原文片段", value: quote.excerpt, maxLength: 2000, onChange: event => setQuote({ ...quote, excerpt: event.target.value }) }), h("button", { type: "button", onClick: () => setQuote(null) }, "取消引用")),
      h("label", null, "本条对话对象 ", h("select", { "aria-label": "本条对话对象", value: reply ? scopeKey(reply.scope) : selected, disabled: !!reply, onChange: event => chooseTopic(event.target.value) },
        quote && h("option", { value: "" }, "请选择引用目标"), snapshot?.routing?.auto && !quote && h("option", { value: "auto" }, "自动判断 · 不明确时询问"), h("option", { value: "new-topic" }, "新开话题"), ...[...topicMap.values()].map(topic => h("option", { key: topic.id, value: topic.id }, topic.label)))));
    const renderReceipt = message => h("div", { className: "steward-meta", "data-message-id": message.id, "data-role": message.role, "data-scope": scopeKey(message.scope) },
      h("span", null, `${message.role === "notification" ? "项目通知 · " : ""}${label(message.scope)}`), message.role === "user" && h("span", { "data-state": stateKind(message.state) }, stateLabels[stateKind(message.state)] ?? "未核实"),
      message.quote && h("small", null, `明确引用自 ${label(message.quote.scope)}：「${message.quote.excerpt}」`),
      h("button", { type: "button", onClick: () => chooseReply(message) }, "回复"), h("button", { type: "button", onClick: () => chooseQuote(message) }, "引用到…"),
      ["user","assistant"].includes(message.role)&&action("纠正这条消息的归属", "correct", () => openCorrection(message)),
      message.gate && message.scope.kind === "project" && h("button", { type: "button", onClick: () => { setGateProject(message.scope.projectId); setGateNotice(message.gate); } }, "打开这次验收候选"),
      message.role === "user" && ["accepted", "admitted", "needs-reconciliation"].includes(stateKind(message.state)) && h("button", { type: "button", onClick: () => setRecovery({ conversationId, messageId: message.id, commandId: crypto.randomUUID(), expectedRevision: message.revision, expectedState: stateKind(message.state), confirm: true }) }, "结束等待并继续"),
      h("details", null, h("summary", null, "本条依据"), h("p", null, `消息：${message.id} · 第 ${message.revision} 版`), message.replyTo && h("p", null, `回复：${message.replyTo}`), message.state?.reason && h("p", null, message.state.reason), message.resolution && h("p", null, "你曾结束对此条消息的等待；后续证据仍会继续核实。"), h("p", null, `原会话：${message.source.nodeId} / ${message.source.sessionId}`), h("button", { type: "button", onClick: () => openSession(message.source.sessionId) }, "打开原会话"), message.quote && h("pre", null, JSON.stringify(message.quote, null, 2))));
    function freezeRoutingContext() {
      const value = current.current ?? snapshot;
      return {scope:value?.topicActivity?.latestMessage?.scope ?? value?.currentScope ?? {kind:'workbench'}, latestMessageId:value?.topicActivity?.latestMessage?.id ?? null, throughSeq:value?.lastSeq ?? 0};
    }
    function rememberInput(commandId) {
      const value = { commandId, preparedAt: pendingRequests.current.find(item => item.request.commandId === commandId)?.preparedAt ?? Date.now() };
      lastInput.current = value;
      try { if (pendingKey) localStorage.setItem(pendingKey.replace('dsh-steward-pending:', 'dsh-steward-focus:'), JSON.stringify(value)); } catch {}
    }
    function prepareNative(text, commandId, { attachmentCount = 0, selection, permissionPreset } = {}) {
      if ((!text.trim() && !attachmentCount) || text.trim().length > 16000) throw new Error("消息需为 1–16000 字文字。");
      if (quote && !quote.excerpt.trim()) throw new Error("请选择连续原文片段。");
      const contextAnchor = freezeRoutingContext(commandId);
      const request = { conversationId, commandId, text: isNote(text) ? text : text.trim(), ...(routeQuestion ? {routeQuestionId:routeQuestion} : {}), ...(selection ? {selection} : {}), ...(permissionPreset ? {permissionPreset} : {}), ...(attachmentCount ? {preparingAttachments:attachmentCount} : {}), ...(reply ? { replyTo: reply.id } : selected === "new-topic" ? { routingMode: "auto", routeCreateTopic: true } : selected === "auto" ? { routingMode: "auto", ...(contextAnchor ? { latestTopic:contextAnchor } : {}) } : { target: fromKey(selected) }), ...(!reply && selectedRecipient && selected!=="auto" && selected!=="new-topic" ? {recipient:{id:selectedRecipient.id,token:selectedRecipient.token}} : {}), ...(quote ? { quote: { messageId: quote.messageId, expectedRevision: quote.expectedRevision, excerpt: quote.excerpt } } : {}) };
      if (!updatePending(request, attachmentCount ? "preparing" : "sending", attachmentCount ? "附件正在保存，本条尚未发送。" : "本机保留原请求；尚未确认服务器登记或投递。不会自动重发。")) {
        updatePending(request, "not-admitted", "浏览器未能保存原请求；本条尚未发往服务器。请保留原文后重试。");
        throw new Error("浏览器未能保存原请求，本条尚未发送。请保留原文后重试。");
      }
      rememberInput(commandId);
      setReply(null); setQuote(null); setRouteQuestion(null); setSelectedRecipient(null); setSelected("auto"); setError("");
      return request;
    }
    function stageNative(request, uploads) { const original = { ...request, uploads }; if (!updatePending(original, 'preparing', '附件正在保存，本条尚未发送；原附件标识已保存。')) throw new Error('无法保存原附件标识，本条未发送。'); return original; }
    function completeNative(request, uploads) {
      const { preparingAttachments, ...base } = request;
      if (preparingAttachments && uploads.length !== preparingAttachments) throw new Error('原消息的附件数量发生变化。');
      const original = { ...base, ...(uploads.length ? { uploads } : {}) };
      if (!updatePending(original, 'sending', '本机已保存完整原请求；服务器是否登记仍需核实。')) throw new Error('无法保存完整附件请求，本条尚未发送。');
      return original;
    }
    async function submitNative(request) { await transmit(request); }
    const chooseTopic = (value,recipient,humanLabel) => { setSelected(value); setReply(null); setRouteQuestion(null);setSelectedRecipient(recipient&&value!=="auto"&&value!=="new-topic"?{id:recipient.id,token:recipient.token,label:humanLabel??"指定承接会话"}:null); };
    const latestScope = snapshot?.topicActivity?.latestMessage?.scope ?? snapshot?.currentScope ?? { kind: 'workbench' };
    const sourceScope = inspectionScope ?? latestScope;
    const activeTopics = snapshot?.topicActivity?.items ?? projects.map(project => ({ scope: { kind: 'project', projectId: project.projectId }, title: project.title }));
    const topicLabel = item => item.scope.kind === 'personal' || item.scope.kind === 'workbench' && !item.scope.topicId ? label(item.scope) : item.title;
    const topicMap = new Map(activeTopics.map(item => [scopeKey(item.scope), { id: scopeKey(item.scope), label: topicLabel(item) }]));
    const hasHistory = scope => (snapshot?.messages ?? []).some(message => scopeKey(message.scope) === scopeKey(scope)) || activeTopics.some(item => scopeKey(item.scope) === scopeKey(scope));
    for (const scope of [sourceScope, ...(selected !== 'auto' && selected !== 'new-topic' ? [fromKey(selected)] : [])]) {
      const historical = scope.kind === 'personal' || scope.kind === 'workbench' && !scope.topicId;
      if (!topicMap.has(scopeKey(scope)) && (!historical || hasHistory(scope))) topicMap.set(scopeKey(scope), { id: scopeKey(scope), label: label(scope), detail: '当前保留的话题' });
    }
    const topicOptions = [{ id: 'auto', label: '自动选择', detail: `先以发送时的最新话题作语义确认，不明确先追问；最近 ${snapshot?.topicActivity?.activeDays ?? 30} 天话题${snapshot?.topicActivity?.hasMore ? '，仅列最近 100 个' : ''}`, active: selected === 'auto' }, { id: 'new-topic', label: '新开话题', detail: '用于下一条消息；发送时才创建独立会话，不创建项目或启动任务', active: selected === 'new-topic' }, ...[...topicMap.values()].map(item => ({ ...item, active: item.id === selected }))];
    const browseOptions = [{ id: 'latest', label: '跟随最新话题', active: inspectionScope === null }, ...[...topicMap.values()].map(item => ({ ...item, badge: item.id === scopeKey(latestScope) ? '最新' : undefined, active: inspectionScope !== null && item.id === scopeKey(inspectionScope) }))];
    const chooseBrowse = value => setInspectionScope(value === 'latest' ? null : fromKey(value));
    const renderSendTopic = () => h(React.Fragment, null, h('button', { type: 'button', className: 'steward-send-topic', 'aria-label': `本条话题：${selected === 'auto' ? '自动选择' : selected === 'new-topic' ? '新开话题' : label(fromKey(selected))}`, title: '仅设置下一条消息的话题', onClick: () => nativeHandle.current?.openTopics('send') }, selected === 'auto' ? '自动选择' : selected === 'new-topic' ? '新开话题' : label(fromKey(selected)), ' ▾'));
    const renderBrowseTopic = () => h('span', { className: 'steward-browse-control' },
      h('button', { type: 'button', 'aria-label': '浏览话题', onPointerDown: () => nativeHandle.current?.rememberBrowseFocus(), onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') nativeHandle.current?.rememberBrowseFocus(); }, title: `只影响原会话页面，当前${inspectionScope ? '固定浏览' : '跟随最新'}：${label(sourceScope)}`, onClick: () => {setOverview(false);nativeHandle.current?.openTopics('browse');} }, label(sourceScope), ' ▾'),
      snapshot?.topicActivity?.latestMessage && scopeKey(sourceScope) === scopeKey(latestScope) && h('span', { className: 'steward-latest', title: '最新消息所属话题' }, '● 最新'),
      h('button',{type:'button','aria-label':'话题总览',onClick:()=>setOverview(true)},'话题总览'),
      inspectionScope && h('button', { type: 'button', 'aria-label': '回到最新话题', title: '回到最新话题并继续自动跟随', onClick: () => {setOverview(false);chooseBrowse('latest');} }, '↶'));
    const [expandedHeaders, setExpandedHeaders] = React.useState({});
    const [composerRefExpanded, setComposerRefExpanded] = React.useState(false);
    const [copiedId, setCopiedId] = React.useState(null);
    const [contextMenu, setContextMenu] = React.useState(null);
    React.useEffect(() => { setComposerRefExpanded(false); }, [reply?.id, quote?.messageId]);
    React.useEffect(() => {
      if (!copiedId) return;
      const t = setTimeout(() => setCopiedId(null), 1400);
      return () => clearTimeout(t);
    }, [copiedId]);
    const toggleHeader = id => setExpandedHeaders(old => ({ ...old, [id]: !old[id] }));
    const jumpToMessage = id => {
      const target = document.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
      if (!target) return;
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.classList.remove('steward-message-flash');
      void target.offsetWidth;
      target.classList.add('steward-message-flash');
      setTimeout(() => target.classList.remove('steward-message-flash'), 1500);
    };
    const copyMessageText = (message, customText) => {
      const value = customText || message.text;
      void navigator.clipboard.writeText(value).then(() => setCopiedId(message.id)).catch(failure => setError(failure.message));
    };
    const chooseQuoteWithSelection = (message, explicitSelection, clearTarget = false) => {
      setRouteQuestion(null);
      const selectedText = explicitSelection !== undefined ? explicitSelection : (globalThis.getSelection?.().toString() ?? '');
      const excerpt = selectedText.trim() && message.text.includes(selectedText) ? selectedText.slice(0, 2000) : message.text.slice(0, 2000);
      setQuote({ messageId: message.id, expectedRevision: message.revision, excerpt, scope: message.scope });
      setReply(null);
      if (clearTarget) { setSelectedRecipient(null); setSelected(''); }
      setError('');
    };
    const paths = {
      copy: 'M9 9h10v10H9z M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
      check: 'M5 13l4 4L19 7',
      reply: 'M9 7 4 12l5 5 M4 12h11a5 5 0 0 1 5 5v1',
      quote: 'M5 7h6v6H8l-3 5v-5z M14 7h6v6h-3l-3 5v-5z',
      source: 'M14 4h6v6 M20 4 10 14 M10 6H5a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5',
      correct: 'M4 8h16 M16 4l4 4-4 4 M20 16H4 M8 12l-4 4 4 4',
      chevron: 'M6 9l6 6 6-6',
      info: 'M12 16v-4 M12 8h.01 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
      resolve: 'M9 12l2 2 4-4 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
      send: 'M12 19V5 M5 12l7-7 7 7',
    };
    const icon = (kind, size = 15) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: paths[kind] }));
    const action = (name, kind, onClick, extraProps = {}) => h('button', { type: 'button', className: 'steward-icon-button', 'aria-label': name, title: name, onClick, ...extraProps }, icon(kind));
    const singleLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();
    const resolveParent = message => message.replyTo && (snapshot?.messages?.find(item => item.id === message.replyTo) ?? snapshot?.references?.find(item => item.id === message.replyTo));
    const renderMessageHeader = (message, options = {}) => {
      const align = options.align ?? (message.role === 'user' ? 'right' : 'left');
      const expanded = !!expandedHeaders[message.id];
      const topicTitle = label(message.scope);
      const state = stateKind(message.state);
      const stateText = message.role === 'user' ? (stateLabels[state] ?? '待核实') : '';
      const parent = resolveParent(message);
      const quoteRef = message.quote;
      const hasRef = !!(message.replyTo || quoteRef);
      const timeText = message.createdAt ? new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      const refInlineText = message.replyTo
        ? (parent ? `回复 ${label(parent.scope)}：${singleLine(parent.text ?? parent.preview)}` : '回复较早的消息')
        : quoteRef
          ? `引用 ${label(quoteRef.scope)}：${singleLine(quoteRef.excerpt)}`
          : '';
      const scopeTooltip = [topicTitle, message.route?.notice, message.creationContext ? '已承接建项上下文' : '', stateText, message.source?.sessionId ? `原会话 ${message.source.sessionId}` : ''].filter(Boolean).join(' · ');
      const parentInLog = parent && snapshot?.messages?.some(item => item.id === parent.id);
      return h('div', { className: 'steward-message-header', 'data-align': align, 'data-expanded': expanded ? 'true' : 'false' },
        h('button', {
          type: 'button',
          className: 'steward-header-strip',
          'aria-expanded': expanded,
          'aria-label': expanded ? '收起话题与引用详情' : '展开话题与引用详情',
          title: refInlineText ? `${scopeTooltip} · ${refInlineText}` : scopeTooltip,
          onClick: () => toggleHeader(message.id),
        },
          h('span', { className: 'steward-message-scope', title: message.source?.sessionId ? `原会话 ${message.source.sessionId}` : topicTitle, ...(stateText ? { 'data-state': state } : {}) },
            topicTitle,
            message.route && h('span', { className: 'steward-scope-meta', title: message.route.notice, 'data-route-reason': message.route.reason }, ` · ${message.route.notice}`),
            message.creationContext && h('span', { className: 'steward-scope-meta', title: '仅承接这一项未完成创建请求及相关追问；旧消息保留原来源。' }, ' · 已承接建项上下文'),
            stateText ? ` · ${stateText}` : null),
          hasRef && h('span', { className: 'steward-header-ref-inline' },
            h('span', { className: 'steward-header-ref-icon' }, icon(message.replyTo ? 'reply' : 'quote', 12)),
            h('span', { className: 'steward-header-ref-text' }, refInlineText)),
          h('span', { className: 'steward-header-chevron', 'aria-hidden': true }, icon('chevron', 12))),
        expanded && h('div', { className: 'steward-header-detail', role: 'region', 'aria-label': '话题与引用详情' },
          h('div', { className: 'steward-header-detail-meta' },
            h('strong', null, topicTitle),
            timeText && h('time', { dateTime: message.createdAt }, timeText),
            stateText && h('span', { 'data-state': state }, stateText),
            message.route?.notice && h('span', { 'data-route-reason': message.route.reason }, message.route.notice),
            message.creationContext && h('span', null, '已承接建项上下文'),
            message.source?.sessionId && !snapshot?.remoteSteward && h('button', { type: 'button', className: 'steward-detail-link', onClick: () => openSession(message.source.sessionId) }, '打开原会话')),
          message.replyTo && h('div', { className: 'steward-ref-card', 'data-ref-kind': 'reply' },
            h('div', { className: 'steward-ref-card-head' },
              h('span', null, parent ? `回复 · ${label(parent.scope)}` : '回复 · 较早的消息'),
              parentInLog && h('button', { type: 'button', className: 'steward-detail-link', onClick: () => jumpToMessage(parent.id) }, '定位原消息')),
            h('p', { className: 'steward-ref-card-body' }, parent ? (parent.text ?? parent.preview) : `原消息 ID：${message.replyTo}`)),
          quoteRef && h('div', { className: 'steward-ref-card', 'data-ref-kind': 'quote' },
            h('div', { className: 'steward-ref-card-head' }, h('span', null, `引用自 · ${label(quoteRef.scope)}`)),
            h('p', { className: 'steward-ref-card-body' }, quoteRef.excerpt)),
          options.showProvenance && h('details', { className: 'steward-provenance-details' },
            h('summary', null, '本条依据'),
            h('p', null, `范围：${topicTitle}`),
            h('p', null, `消息：${message.id}`),
            message.replyTo && h('p', null, `被回复消息：${message.replyTo}`),
            message.source && h('p', null, `原会话：${message.source.nodeId ?? 'local'} / ${message.source.sessionId} · 第 ${message.source.generation ?? 0} 代`),
            message.quote && h('pre', null, JSON.stringify(message.quote, null, 2)),
            message.manifest && h('pre', null, JSON.stringify(message.manifest, null, 2)))));
    };
    const renderActions = (message, copy, options = {}) => {
      const state = stateKind(message.state);
      const isFallback = !!options.fallback;
      const canResolve = message.role === 'user' && ['accepted', 'admitted', 'needs-reconciliation'].includes(state);
      const isCopied = copiedId === message.id;
      return h(React.Fragment, null,
        copy && action('复制', isCopied ? 'check' : 'copy', () => copyMessageText(message), isCopied ? { 'data-copied': 'true' } : {}),
        action('回复', 'reply', () => chooseReply(message), isFallback ? { disabled: busy } : {}),
        action('引用', 'quote', () => chooseQuoteWithSelection(message, undefined, isFallback), isFallback ? { disabled: busy } : {}),
        (!isFallback || message.source?.sessionId) && action('跳转原会话', 'source', () => openSession(message.source.sessionId)),
        !isFallback && action('纠正这条消息的归属', 'correct', () => openCorrection(message)),
        isFallback && canResolve && action('结束等待并继续', 'resolve', () => setRecovery({ conversationId, messageId: message.id, commandId: crypto.randomUUID(), expectedRevision: message.revision, expectedState: state, confirm: true }), { disabled: busy || !!recovery }),
        isFallback && action(expandedHeaders[message.id] ? '收起话题与依据' : '查看话题与依据', 'info', () => toggleHeader(message.id)));
    };
    const openContextMenu = (event, message) => {
      if (event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      const selectedText = globalThis.getSelection?.()?.toString?.() ?? '';
      setContextMenu({ x: event.clientX, y: event.clientY, message, selectedText });
    };
    const renderContextMenu = () => {
      if (!contextMenu?.message) return null;
      const { message, selectedText } = contextMenu;
      const isFallback = !nativeClient;
      const hasSel = !!(selectedText.trim() && message.text?.includes(selectedText));
      const state = stateKind(message.state);
      const canResolve = message.role === 'user' && ['accepted', 'admitted', 'needs-reconciliation'].includes(state);
      const items = [
        { id: 'reply', label: '回复', icon: icon('reply', 15), disabled: isFallback && busy, onSelect: () => chooseReply(message) },
        { id: 'quote', label: hasSel ? '引用选中内容' : '引用', icon: icon('quote', 15), disabled: isFallback && busy, onSelect: () => chooseQuoteWithSelection(message, selectedText, isFallback) },
        { id: 'copy', label: hasSel ? '复制选中内容' : '复制', icon: icon('copy', 15), onSelect: () => copyMessageText(message, hasSel ? selectedText : undefined) },
        { separator: true },
        { id: 'toggle-header', label: expandedHeaders[message.id] ? '收起话题与引用' : '展开话题与引用', icon: icon('info', 15), onSelect: () => toggleHeader(message.id) },
      ];
      if (message.source?.sessionId) items.push({ id: 'source', label: '跳转原会话', icon: icon('source', 15), onSelect: () => openSession(message.source.sessionId) });
      if (!snapshot?.remoteSteward) items.push({ id: 'correct', label: '纠正这条消息的归属', icon: icon('correct', 15), onSelect: () => openCorrection(message) });
      if (isFallback && canResolve) items.push({ id: 'resolve', label: '结束等待并继续', icon: icon('resolve', 15), disabled: busy || !!recovery, onSelect: () => setRecovery({ conversationId, messageId: message.id, commandId: crypto.randomUUID(), expectedRevision: message.revision, expectedState: state, confirm: true }) });
      return h(StewardContextMenu, { menu: contextMenu, onClose: () => setContextMenu(null), items });
    };
    const renderComposerRefChip = (kind, editable = false) => {
      const isReply = kind === 'reply';
      const item = isReply ? reply : quote;
      if (!item) return null;
      const rawText = isReply ? item.text : item.excerpt;
      const summaryLabel = isReply ? `回复 ${label(item.scope)}：${singleLine(rawText)}` : `引用 ${label(item.scope)}：${singleLine(rawText)}`;
      return h('div', { className: 'steward-context-chip', 'data-ref-kind': kind, 'data-expanded': composerRefExpanded ? 'true' : 'false' },
        h('div', { className: 'steward-context-chip-row' },
          h('button', {
            type: 'button',
            className: 'steward-context-chip-toggle',
            'aria-expanded': composerRefExpanded,
            title: rawText,
            onClick: () => setComposerRefExpanded(v => !v),
          },
            icon(isReply ? 'reply' : 'quote', 13),
            h('span', { className: 'steward-context-chip-text' }, summaryLabel),
            h('span', { className: 'steward-header-chevron', 'aria-hidden': true }, icon('chevron', 12))),
          h('button', {
            type: 'button',
            className: 'steward-context-chip-close',
            'aria-label': isReply ? '取消回复' : '取消引用',
            title: isReply ? '取消回复' : '取消引用',
            onClick: () => (isReply ? setReply(null) : setQuote(null)),
          }, '×')),
        composerRefExpanded && h('div', { className: 'steward-context-chip-body' },
          isReply
            ? h('p', null, rawText)
            : editable
              ? h(React.Fragment, null,
                  h('textarea', { 'aria-label': '引用原文片段', value: quote.excerpt, maxLength: 2000, disabled: busy, onChange: event => setQuote({ ...quote, excerpt: event.target.value }) }),
                  h('small', null, `来源 ${quote.messageId} · 版本 ${quote.expectedRevision} · 最多 2000 字；可删选连续片段，不可改写原文。`))
              : h('p', null, rawText)));
    };
    const renderPendingRecovery = item => {
      if (item.router?.phase === 'resolved') return h('div', { className: 'steward-recovery-actions' },
        h('button', { type: 'button', onClick: () => reconcilePending(item.request) }, '核实原请求'),
        h('button', { type: 'button', onClick: () => transmit(item.request) }, '重试原请求'));
      if (item.router) {
        const working = pending.some(local => local.request.routeQuestionId === item.router.questionId && ['sending', 'checking'].includes(local.status));
        return h('div', { className: 'steward-recovery-actions steward-route-clarification', 'aria-busy': working },
          item.router.uploadCount > 0 && h('small', { className: 'steward-route-note' }, `原请求已保留 ${item.router.uploadCount} 个附件。`),
          h('small', { className: 'steward-route-note' }, item.router.pendingDependency ? '独立部分已接收；回答后只继续尚未处理的步骤，不会重做前一部分。' : item.router.uploadCount > 0 ? '选择处理方式后，会把原消息连同附件一起发送。也可以先补充说明。' : '选择处理方式后，会发送原消息。也可以先补充说明。'),
          ...(item.router.answers ?? []).map(answer => h('p', { key: answer.commandId }, `你的澄清：${answer.text}`)),
          h('div', { className: 'steward-route-options', role: 'group', 'aria-label': '选择原请求的处理方式' },
            ...(item.router.options ?? []).map(option => h('button', { type: 'button', key: option.id, disabled: working,
              onClick: () => transmit({ conversationId, commandId: crypto.randomUUID(), text: `明确选择：${option.label}`, routeQuestionId: item.router.questionId, target: option.target, ...(option.action === 'create-topic' ? { routeCreateTopic: true } : {}), ...(option.recipient?{recipient:option.recipient}:{}) }) }, option.label))),
          h('div', { className: 'steward-route-free-answer' }, h('span', null, '想补充或选择其他话题？'),
            h('button', { type: 'button', className: 'steward-route-explain', disabled: working, onClick: () => { if(reply||quote){setError('请先取消原消息回复或引用，再回答此问题；草稿已保留。');nativeHandle.current?.focus?.();return;}setRouteQuestion(item.router.questionId); setSelectedRecipient(null);setSelected('auto'); nativeHandle.current?.focus?.(); } }, '自己说明')));
      }
      return h('div', { className: 'steward-recovery-actions' },
        h('button', { type: 'button', disabled: ['sending', 'checking'].includes(item.status), onClick: () => reconcilePending(item.request) }, '核实原请求'),
        h('button', { type: 'button', disabled: !!item.request.preparingAttachments || ['preparing', 'sending', 'checking'].includes(item.status), onClick: () => transmit(item.request) }, '重试原请求'),
        item.status === 'not-admitted' && h('button', { type: 'button', disabled: !!text.trim() || !sourceAvailable(item.request), onClick: () => restorePending(item.request) }, '恢复原文到输入框'));
    };
    const nativeControls = () => h('div', { className: 'steward-composer-context' },
      routeQuestion && h('div',{className:'steward-context-chip'},h('div',{className:'steward-context-chip-row'},h('span',{className:'steward-context-chip-text'},'下一条回答指定的分流问题，保留原请求'),h('button',{type:'button',className:'steward-detail-link',onClick:()=>setRouteQuestion(null)},'取消关联'))),
      renderComposerRefChip('reply', false),
      selectedRecipient && !reply && h('div',{className:'steward-context-chip','aria-label':'本条承接会话'},h('div',{className:'steward-context-chip-row'},h('span',{className:'steward-context-chip-text'},`本条承接：${selectedRecipient.label}`),h('button',{type:'button',className:'steward-detail-link','aria-label':'清除承接会话',onClick:()=>setSelectedRecipient(null)},'清除'))),
      renderComposerRefChip('quote', false),
      correctionControls(),
      (error || refreshError || nativeStatus) && h('p', { role: error || refreshError ? 'alert' : 'status' }, error || refreshError || nativeStatus),
      hasOlder && h('button', { type: 'button', disabled: loadingOlder, onClick: loadOlder }, loadingOlder ? '正在载入…' : '载入更早消息'),
      hasUnseen && h('button', { type: 'button', onClick: latest }, '返回最新'));
    const routerPending=(snapshot?.router ?? []).filter(item=>!item.parent&&(!item.executorAdmitted||item.pendingDependency)&&['clarifying','resolved'].includes(item.phase)).map(item=>({request:item.original ?? pending.find(local=>local.request.commandId===item.commandId)?.request ?? {conversationId,commandId:item.commandId,text:item.text},status:item.phase==='resolved'?'unknown':'clarifying',reason:item.phase==='resolved'?'已确定收件话题，执行登记仍需核实；不会自动重发。':item.question || '这条消息所属的话题还不够明确，请先确认。',router:item}));
    const displayPending=[...routerPending,...pending.filter(item=>!item.request.routeQuestionId&&!routerPending.some(active=>active.request.commandId===item.request.commandId))];
    if (nativeClient) return h('section', { className: 'steward-session', 'aria-label': '管家对话', style: { height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 } },
      h('style', null, nativeStyles),
      renderContextMenu(),
      gateProject && h('dialog',{open:true,'aria-label':'阶段验收',style:{position:'fixed',inset:'8vh 12vw',maxHeight:'84vh',overflow:'auto',zIndex:100,background:'var(--dsw-alias-bg-base)',color:'inherit',border:'1px solid var(--dsw-alias-border-l3)',borderRadius:12,padding:24}},h('button',{type:'button',onClick:()=>setGateProject(null)},'关闭验收卡'),h(GateControls,{key:`gate:${conversationId}:${gateProject}`,invoke,conversationId,projectId:gateProject,projectTitle:label({kind:'project',projectId:gateProject}),authorityId:snapshot?.authorityId,onSnapshot:value=>{follow.current=true;accept(value);},noticeCandidate:gateNotice})),
      progressRecord && h('dialog',{open:true,'aria-label':'进度记录',style:{position:'fixed',inset:'10vh 15vw',maxHeight:'80vh',overflow:'auto',zIndex:100,background:'var(--dsw-alias-bg-base)',color:'inherit',border:'1px solid var(--dsw-alias-border-l3)',borderRadius:12,padding:24}},h('h2',null,progressRecord.title),h('p',null,'这是调度账本中的记录，不代表正式结果提交或你的验收。'),h('pre',{style:{whiteSpace:'pre-wrap',font:'inherit'}},progressRecord.body),h('button',{type:'button',onClick:()=>setProgressRecord(null)},'关闭进度记录')),
      snapshot ? h(NativeConversation, { nativeClient, handle: nativeHandle, renderSlot, SessionProvider, view: { ...snapshot, visible, messages:displayedMessages, openProgressRecord:setProgressRecord, invoke, sourceScope, sourceMessageId:inspectionScope?undefined:snapshot?.topicActivity?.latestMessage?.id, sourceScopeLabel: label(sourceScope), browseMode: inspectionScope ? 'fixed' : 'latest', hasOlder, draft: text,
        overviewOpen:overview, renderOverview:()=>h(TopicOverview,{invoke,conversationId,initialScope:sourceScope,openSession:id=>{setOverview(false);openSession(id);},openTask:id=>{setOverview(false);openTask(id);},onChanged:()=>void latest(),onClose:()=>setOverview(false),onApply:(scope,recipient,humanLabel)=>{chooseTopic(scopeKey(scope),recipient,humanLabel);setOverview(false);}}),
        projects: snapshot?.projects ?? [], pending:displayPending, renderPendingRecovery, scopeKey, renderActions, renderMessageHeader, openContextMenu, renderDecision:message=>message.gate&&h('button',{type:'button',className:'steward-progress-open',onClick:()=>{setGateProject(message.scope.projectId);setGateNotice(message.gate);}},'查看本次验收候选'), renderControls: nativeControls, topicOptions, browseOptions, renderSendTopic, renderBrowseTopic, renderSettings:()=>h('button',{type:'button',className:'steward-settings-button',onClick:()=>openSettings('task-steward-router')},'管家设置'), chooseBrowse,
        chooseTopic, prepare: prepareNative, complete: completeNative, stage: stageNative, preparationFailed: (request, failure) => updatePending(request, 'not-admitted', `附件未保存，本条未发送：${failureText(failure)}`), submit: submitNative, onDraft: setText, loadOlder, notice: setError, setStatus: setNativeStatus } }) : h('div', { className: 'steward-startup', style: { padding: 24 } },
        h('h1', { style: { fontSize: 22, marginTop: 0 } }, '管家'),
        refreshError ? h(React.Fragment, null,
          h('p', { role: 'alert' }, refreshError),
          coordinatorPanelUrl && h('p', null, h('a', { href: coordinatorPanelUrl, target: '_blank', rel: 'noopener noreferrer', className: 'steward-settings-button' }, '打开中央管家')),
          coordinatorPanelUrl && h('p', null, '将在新标签页打开中央节点；请使用你的用户身份登录。'),
          h('button', { type: 'button', className: 'steward-settings-button', onClick: () => window.location.reload() }, '重新加载页面'))
          : h('p', { role: 'status' }, '正在恢复管家…')));
    const latestUserId = snapshot?.messages?.filter(item => item.role === 'user').at(-1)?.id;
    const latestAssistantId = snapshot?.messages?.filter(item => item.role === 'assistant').at(-1)?.id;
    const submitDisabled = busy || !text.trim() || (quote && (!selected || selected === 'auto' || !quote.excerpt.trim()));
    return h('section', { className: 'steward', 'aria-label': '管家对话' },
      h('style', null, styles), correctionControls(), renderContextMenu(),
      h('header', { className: 'steward-topbar' },
        h('div', { className: 'steward-topbar-left' },
          h('h1', null, '管家'),
          snapshot?.remoteSteward && h('span', { className: 'steward-status-pill', role: 'status', title: '已连接中央管家。此处的消息和任务来自同一中央账本。当前支持文字对话和任务派发，附件与高级设置可在中央网页使用。' }, h('span', { className: 'steward-status-dot', 'aria-hidden': true }), '已连接中央管家'),
          demoLabel && h('span', { className: 'steward-status-pill', role: 'status' }, demoLabel)),
        h('div', { className: 'steward-topbar-right' },
          !snapshot?.remoteSteward && effectiveScope.kind === 'project' && h('button', { type: 'button', className: 'steward-pill-btn', onClick: () => { setGateProject(effectiveScope.projectId); setGateNotice(null); } }, `查看 ${label(effectiveScope)} 阶段验收`),
          h('details', { className: 'steward-topbar-popover' },
            h('summary', null, '身份与来源'),
            h('div', { className: 'steward-topbar-popover-card' },
              h('p', null, `身份 ${snapshot?.persona?.id ?? '读取中'} · 版本 ${snapshot?.persona?.version ?? '—'}`),
              h('p', null, `对话 ${conversationId}`),
              snapshot?.remoteSteward && h('p', null, '此处的消息和任务来自同一中央账本。当前支持文字对话和任务派发，附件与高级设置可在中央网页使用。'),
              snapshot?.context && h('p', { role: 'status' }, `上下文来源：${({ 'manager-assembler': '已连接资源管理与装配', 'native-persona-section': '原生人格提示词段', unavailable: '资源装配暂不可用', 'scope-specific-manager': '按范围设置资源装配', 'available-not-delegated': '资源服务可用，尚未委托' })[snapshot.context.mode] ?? '未核实'}。${snapshot.context.diagnostic ?? ''}`),
              snapshot && h('p', null, `当前已载入 ${snapshot.messages.length} 条消息（窗口上限 300 条，更早记录保存在服务器）。`),
              snapshot?.sources?.map(item => h('p', { key: `${item.source.nodeId}:${item.source.sessionId}` }, `${item.source.sessionId}：${({ ready: '已读取', unchecked: '未核查', unavailable: '暂不可读' })[item.status?.kind] ?? '未核实'}`)),
              snapshot?.remoteSteward && snapshot?.requestObservation && h('details', null, h('summary', null, snapshot.requestObservation.kind === 'active' ? '原生请求快照观测' : '请求快照暂不可观测'), h('p', null, '仅核对官方模型调用边界的请求快照，不证明网络送达或模型理解。'), snapshot.requestObservation.reason && h('p', null, snapshot.requestObservation.reason)),
              snapshot?.limitations?.map(item => h('p', { key: item }, item)))))),
      h('div', { className: 'steward-aux-bar' },
        snapshot && !snapshot.remoteSteward && h(MemoryControls, { key: `memory:${conversationId}:${scopeKey(effectiveScope)}`, invoke, conversationId, scope: effectiveScope }),
        !snapshot?.remoteSteward && gateProject && h('div', null, h('button', { type: 'button', onClick: () => setGateProject(null) }, '关闭验收卡'), h(GateControls, { key: `gate:${conversationId}:${gateProject}`, invoke, conversationId, projectId: gateProject, projectTitle: label({ kind: 'project', projectId: gateProject }), authorityId: snapshot?.authorityId, onSnapshot: value => { follow.current = true; accept(value); }, noticeCandidate: gateNotice })),
        !snapshot?.remoteSteward && snapshot?.requestObservation && h('details', null, h('summary', null, snapshot.requestObservation.kind === 'active' ? '原生请求快照观测' : '请求快照暂不可观测'),
          h('p', null, '仅核对官方模型调用边界的请求快照，不证明网络送达或模型理解。'), snapshot.requestObservation.reason && h('p', null, snapshot.requestObservation.reason),
          (snapshot.requests ?? []).slice(-5).reverse().map(request => h('p', { key: request.id }, `${new Date(request.observedAt).toLocaleTimeString()} · ${request.source.sessionId} · 步骤 ${request.stepSeq} · 人格${request.personaObserved ? '已观测' : '未观测'} · 装配证据${request.assemblerObserved ? '已观测' : '未观测'}`, h('br'), `请求摘要 ${request.requestHash}`))),
        snapshot?.sources?.some(item => item.status?.kind === 'unavailable') && h('div', { className: 'steward-alert', role: 'status' }, '部分原会话暂不可读取。已保存的消息仍可查看；当前列表可能尚未包含最新回复。'),
        error && h('div', { className: 'steward-alert', role: 'alert' }, error),
        refreshError && h('div', { className: 'steward-alert', role: 'alert' }, refreshError),
        pending.map(item => h('div', { key: item.request.commandId, className: 'steward-alert', role: 'status', 'data-pending-command': item.request.commandId },
          h('p', null, item.reason), h('small', null, `本机待核实请求 ${item.request.commandId} · ${item.request.target ? label(item.request.target) : item.request.replyTo ? '回复原消息' : '自动分流'}`), h('p', null, item.request.text),
          h('button', { type: 'button', disabled: ['sending', 'checking'].includes(item.status), onClick: () => reconcilePending(item.request) }, '核实原请求'), ' ',
          h('button', { type: 'button', disabled: ['sending', 'checking'].includes(item.status), onClick: () => transmit(item.request) }, '重试原请求'), ' ',
          item.status === 'not-admitted' && h('button', { type: 'button', disabled: busy || !!text.trim() || !sourceAvailable(item.request), onClick: () => restorePending(item.request) }, '恢复原文到输入框'),
          item.status === 'not-admitted' && !sourceAvailable(item.request) && h('small', null, '原回复或引用消息不在当前页。载入原消息后可恢复编辑；仍可核实或重试原请求。'))),
        recovery && h('div', { className: 'steward-alert', role: 'status' }, h('p', null, '原发送结果仍未知。此操作只结束等待，以便继续对话；不会重发消息、取消任务或认定任务完成。服务器会先核实原会话已空闲。'), h('button', { type: 'button', disabled: busy, onClick: resolveWaiting }, '确认结束等待'), ' ', h('button', { type: 'button', disabled: busy, onClick: () => setRecovery(null) }, '继续等待')),
        snapshot?.attention?.items?.some(item => !snapshot.messages.some(message => message.id === item.id)) && h('details', { open: true, className: 'steward-alert' }, h('summary', null, '较早的消息仍需核实'),
          snapshot.attention.items.filter(item => !snapshot.messages.some(message => message.id === item.id)).map(item => h('p', { key: item.id }, `${label(item.scope)} · ${stateLabels[item.state.kind] ?? '未核实'} · ${item.preview}`, ' ', h('button', { type: 'button', disabled: busy || !!recovery, onClick: () => setRecovery({ conversationId, messageId: item.id, commandId: crypto.randomUUID(), expectedRevision: item.revision, expectedState: item.state.kind, confirm: true }) }, '结束此条等待'))),
          snapshot.attention.hasMore && h('small', null, '仅显示最早 20 条待核实消息，处理后可继续查看。'))),
      h('div', { className: 'steward-log', role: 'log', 'aria-label': '对话记录', ref: log, onScroll: event => { const element = event.currentTarget; follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80; } },
        h('div', { className: 'steward-stream' },
          hasOlder && h('div', { className: 'steward-load-older' }, h('button', { type: 'button', className: 'steward-pill-btn', disabled: loadingOlder, onClick: loadOlder }, loadingOlder ? '正在载入…' : '载入更早消息')),
          !snapshot
            ? h('div', { className: 'steward-empty' }, '正在恢复对话…')
            : !snapshot.messages.length
              ? h('div', { className: 'steward-empty' }, h('strong', null, '开始与管家对话'), '闲聊、独立话题与各项目在同一个窗口中保持上下文隔离。')
              : snapshot.messages.map(message => {
                const align = message.role === 'user' ? 'right' : 'left';
                const alwaysReveal = message.id === latestUserId || message.id === latestAssistantId;
                return h('article', {
                  className: 'steward-message',
                  key: message.id,
                  'data-role': message.role,
                  'data-message-id': message.id,
                  'data-scope': scopeKey(message.scope),
                  'data-actions-reveal': alwaysReveal ? 'always' : 'hover',
                  onContextMenu: event => openContextMenu(event, message),
                },
                  renderMessageHeader(message, { align, showProvenance: true }),
                  message.role === 'user'
                    ? h('div', { className: 'steward-bubble-user' }, h('p', null, message.text))
                    : message.role === 'notification'
                      ? h('div', { className: 'steward-bubble-notification' }, renderRichText(message.text))
                      : h('div', { className: 'steward-bubble-assistant' }, renderRichText(message.text)),
                  message.state?.reason && h('p', { className: 'steward-msg-note' }, message.state.reason),
                  message.resolution && h('p', { className: 'steward-msg-note' }, '你曾结束对此条消息的等待；后续原生证据仍会继续核实。'),
                  message.gate && message.scope.kind === 'project' && h('div', null, h('button', { type: 'button', className: 'steward-pill-btn', onClick: () => { setGateProject(message.scope.projectId); setGateNotice(message.gate); } }, '打开这次验收候选')),
                  h('div', { className: 'steward-icon-row', 'data-align': align }, renderActions(message, true, { fallback: true })));
              }),
          hasUnseen && h('div', { className: 'steward-jump-latest' }, h('button', { type: 'button', className: 'steward-pill-btn', onClick: latest }, '有较新消息 · 返回最新')),
          nativeStatus && h('p', { className: 'steward-msg-note', role: 'status' }, nativeStatus))),
      h('div', { className: 'steward-composer-shell' },
        h('form', {
          className: 'steward-composer-form',
          onSubmit: event => {
            event.preventDefault();
            if (submitDisabled) return;
            const commandId = crypto.randomUUID(), contextAnchor = freezeRoutingContext(commandId);
            const request = {
              conversationId, commandId, text: isNote(text) ? text : text.trim(),
              ...(reply ? { replyTo: reply.id } : selected === 'new-topic' ? { routingMode: 'auto', routeCreateTopic: true } : selected === 'auto' ? { routingMode: 'auto', ...(contextAnchor ? { latestTopic: contextAnchor } : {}) } : { target: fromKey(selected) }),
              ...(!reply && selectedRecipient && selected !== 'auto' && selected !== 'new-topic' ? { recipient: { id: selectedRecipient.id, token: selectedRecipient.token } } : {}),
              ...(quote ? { quote: { messageId: quote.messageId, expectedRevision: quote.expectedRevision, excerpt: quote.excerpt } } : {}),
            };
            setText(''); setReply(null); setSelectedRecipient(null); setQuote(null); setRouteQuestion(null); setError(''); rememberInput(commandId); void transmit(request);
          },
        },
          (reply || quote) && h('div', { className: 'steward-composer-dock' }, renderComposerRefChip('reply', false), renderComposerRefChip('quote', true)),
          h('textarea', {
            className: 'steward-composer-input',
            'aria-label': '消息',
            value: text,
            disabled: busy,
            placeholder: '给管家发消息…',
            rows: 2,
            onChange: event => setText(event.target.value),
            onKeyDown: event => {
              if (event.nativeEvent?.isComposing) return;
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); event.currentTarget.form?.requestSubmit(); }
              else if (event.key === 'Enter' && !event.shiftKey && !event.altKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); }
            },
          }),
          h('div', { className: 'steward-composer-toolbar' },
            h('div', { className: 'steward-composer-left' },
              h('select', {
                className: 'steward-topic-select',
                'aria-label': '本条对话对象',
                value: replyMessage ? scopeKey(replyMessage.scope) : selected,
                disabled: busy || !!reply,
                onChange: event => chooseTopic(event.target.value),
              },
                quote && h('option', { value: '' }, '请选择引用目标'),
                snapshot?.routing?.auto && !quote && h('option', { value: 'auto' }, '自动选择'),
                h('option', { value: 'new-topic' }, '新开话题'),
                ...[...topicMap.values()].map(topic => h('option', { key: topic.id, value: topic.id }, topic.label))),
              (reply || quote) && h('span', { className: 'steward-composer-hint' }, reply ? '按原消息范围回复' : '将引用原文分享至所选目标')),
            h('button', { type: 'submit', className: 'steward-send-btn', 'aria-label': '发送', title: '发送', disabled: submitDisabled }, icon('send', 16))))));
  }
  return { StewardPanel };
}

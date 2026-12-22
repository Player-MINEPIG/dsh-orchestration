import {overview} from "./personal-overview.js";
import { foldSurface, foldRequestHeader } from "./host-session.js";
import { prepareProjectReadIndex } from "./project-read-index.js";
import { parseDemandRead } from "./demand-read-inputs.js";
import { DemandTaskViews, pageBounds } from "./demand-read-views.js";
import type { DemandReadInputs, DemandReadOutputs, DemandReadMethod, ReadScope, TaskCard } from "./demand-reads.js";
import type { CompactRun, CompactTask, CompactReport, CompactAttempt, FactMap } from "./ledger-read-index.js";
import { nativeProjectSession, type NativeProjectSession } from "./project-session-protocol.js";
import type { ProjectSessionMove } from "./project-sessions.js";
import { temporaryTaskDirectory,temporaryTaskMetadata } from "./remote/project-workspace.js";
import type { TaskSystemService } from "./dsh-plugin.js";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { useScopedNativeTools } from "./host-tools.js";
import { AttachmentId, type AdmittedPromptContentPart } from "@deepseek-ai/dsh-attachment";
import { z } from "zod";
import type {} from "@deepseek-ai/dsh-session-persistence-jsonl";
import { Context } from "@deepseek-ai/cordis";
import {
  SessionId,
  deriveEventMessage,
} from "@deepseek-ai/dsh-session";
import { createUserMessage, ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import { randomUUID, createHash } from "node:crypto";
import {
  mkdirSync,
  realpathSync,
  writeFileSync,
  existsSync,
  readFileSync,
  lstatSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { TaskLedger, TaskError, canonical } from "./ledger.js";
import { Workbench } from "./workbench.js";
import { stewardProjectCheckpoint } from "./steward-memory-context.js";
import { initializeTaskSessionTitle } from "./session-titles.js";
import { stewardPermission, type StewardPermission } from "./steward-turn-permission.js";
import { pinStewardTurnSelection, type StewardTurnSelection } from "./steward-turn-selection.js";
import { WorkspaceManager } from "./workspaces.js";
import { ScheduledPlans } from "./scheduled-plans.js";
import { ExpectedExecutionMs } from "./execution-expectation.js";
import { ExecutionModelChoice } from "./execution-models.js";
import type { TaskPlanner, PlanningInput } from "./planning.js";
import type { ExecutionRoute, Json, Role, Report, Task, Run } from "./contracts.js";

const digest = (v: unknown) =>
  createHash("sha256").update(canonical(v)).digest("hex");
const reportHtmlPresentation = (report: Report) => {
  const data=report.data;
  if(!data||typeof data!=="object"||Array.isArray(data))return null;
  const presentation=data.presentation;
  return presentation&&typeof presentation==="object"&&!Array.isArray(presentation)&&presentation.mediaType==="text/html"&&typeof presentation.body==="string"&&presentation.body.length<=2_000_000?{mediaType:"text/html" as const,body:presentation.body}:null;
};
const reportReadingVersion = (report: Report) => {const presentation=reportHtmlPresentation(report);return digest({title:report.title,body:report.body,revision:report.revision,artifactIds:report.artifactIds,...(presentation?{presentation}:{})});};
const now = () => new Date().toISOString();
const queuedSelection = z.strictObject({ provider: z.string().min(1), model: z.string().min(1), reasoningEffort: z.string().min(1).optional() });
const queuedFile = z.strictObject({ attachmentId: z.string().min(1).transform(AttachmentId), name: z.string(), bytes: z.number().int().nonnegative() });
const queuedImage = queuedFile.omit({ name: true }).extend({ name: z.string().optional(),
  mediaType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  width: z.number().int().positive(), height: z.number().int().positive(),
  originalDimensions: z.strictObject({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
});
const queuedContent = z.array(z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({ type: z.literal("file"), attachment: queuedFile }),
  z.strictObject({ type: z.literal("image"), attachment: queuedImage }),
])).min(1).max(100).refine(parts => parts.some(part => part.type !== "text" || part.text.trim().length > 0));
interface ProjectTurnContent {
  content?: AdmittedPromptContentPart[];
  selection?: StewardTurnSelection;
  permission?: StewardPermission;
}
const text = (v: unknown, limit: number) => {
  if (typeof v !== "string" || !v.trim() || v.length > limit)
    throw new TaskError("INVALID", "Invalid text length");
  return v.trim();
};
const TOOLS = [
  "task_nodes",
  "task_dispatch",
  "task_query",
  "task_history",
  "task_wait",
  "task_session_message",
  "task_execution_status",
  "task_checkin",
  "steward_recall",
  "steward_evidence",
  "steward_continuity",
];
interface ProjectRow {
  taskId?: string;
  id: string;
  command: string;
  digest: string;
  root: string;
  cwd: string;
  title: string;
  goal: string;
  session: string;
  generation: number;
  state: string;
}
interface TurnRow {
  command: string;
  digest: string;
  owner: string;
  session: string;
  text: string;
  state: string;
  error: string | null;
  created: string;
}
export type ProjectWorkspaceSelection =
  | { kind: "registered"; nodeId: string; workspaceId: string }
  | { kind: "directory"; nodeId: string; path: string };
type ProjectWorkspaceBinding = { workspaceId: string; nodeId: string; path: string; scope?: "coordinator" };
interface ProjectCreateInput { stewardOrigin?: string; commandId: string; title: string; goal: string; selection?: ProjectAgentOptions; workspace?: ProjectWorkspaceSelection }

export interface ProjectAgentOptions {
  provider: string;
  model: string;
  reasoningEffort?: string;
  maxTokens?: number;
}

/** Authenticated owner operations. Model tools never select a directory or project ID. */
export class ProjectRuntime {
  collaboration?: import("./project-collaboration/authority.js").ProjectCollaborationAuthority;
  private readonly db;
  private readonly demandViews: DemandTaskViews;
  private readonly workbench: Workbench;
  private readonly jobs = new Map<
    string,
    { done: Promise<void>; abort: AbortController; owner: string; session: string }
  >();
  private accepting = true;
  private readonly placementHandles = new Set<Awaited<ReturnType<Context["agents"]["resume"]>>>();
  private readonly resultRetries = new Map<string,Promise<unknown>>();
  planner?: TaskPlanner;
  private readonly temporaryCreations = new Map<
    string,
    { digest: string; done: Promise<{ taskId: string; dispatchState: string }> }
  >();
  private readonly adhocCreations = new Map<string, Promise<ProjectRow>>();
  private readonly creations = new Map<
    string,
    { digest: string; done: Promise<{ projectId: string }> }
  >();
  constructor(
    private ctx: Context,
    readonly ledger: TaskLedger,
    private nodeId: string,
    private role: Role,
    private agentOptions: ProjectAgentOptions | null = null,
  ) {
    this.db = ledger.managementDatabase();
    this.workbench = new Workbench(ledger);
    this.workbench.prepareRegistration();
    prepareProjectReadIndex(this.db);
    ledger.projectSnapshot = (nodeId) => this.snapshotForNode(nodeId) as unknown as import("./contracts.js").Json;
    ledger.projectDemandRead = (nodeId,method,input) => JSON.parse(JSON.stringify(this.demandRead(method,parseDemandRead(method,input),{kind:"node",nodeId}))) as Json;
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS pr_settings(id INTEGER PRIMARY KEY CHECK(id=1),root TEXT,revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS pr_project_workspaces(project TEXT PRIMARY KEY,workspace TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pr_steward_project_sources(project TEXT PRIMARY KEY,message TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pr_session_locations(session TEXT PRIMARY KEY,project TEXT NOT NULL,generation INTEGER NOT NULL,binding TEXT NOT NULL,operation TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pr_task_presentation(task TEXT PRIMARY KEY,visibility TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pr_report_reads(report TEXT NOT NULL,version TEXT NOT NULL,read_at TEXT NOT NULL,PRIMARY KEY(report,version));
      CREATE TABLE IF NOT EXISTS pr_task_routes(task TEXT PRIMARY KEY,route TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pr_models(owner TEXT PRIMARY KEY,selection TEXT,revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO pr_settings VALUES(1,NULL,0);
      CREATE TABLE IF NOT EXISTS pr_projects(id TEXT PRIMARY KEY,command TEXT UNIQUE NOT NULL,digest TEXT NOT NULL,root TEXT NOT NULL,cwd TEXT NOT NULL,title TEXT NOT NULL,goal TEXT NOT NULL,session TEXT NOT NULL,generation INTEGER NOT NULL,state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pr_adhoc(id TEXT PRIMARY KEY,task TEXT UNIQUE NOT NULL,root TEXT NOT NULL,cwd TEXT NOT NULL,session TEXT NOT NULL,generation INTEGER NOT NULL,state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pr_sessions(session TEXT PRIMARY KEY,owner TEXT NOT NULL,generation INTEGER NOT NULL,summary TEXT NOT NULL,created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pr_turns(command TEXT PRIMARY KEY,digest TEXT NOT NULL,owner TEXT NOT NULL,session TEXT NOT NULL,text TEXT NOT NULL,state TEXT NOT NULL,error TEXT,created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pr_dispatch(task TEXT PRIMARY KEY,decision TEXT NOT NULL,candidates TEXT NOT NULL,state TEXT NOT NULL,run TEXT,generation INTEGER NOT NULL,attempted TEXT NOT NULL,updated TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS pr_turn_owner_created ON pr_turns(owner,created);`);
    if(!(this.db.prepare("PRAGMA table_info(pr_task_routes)").all() as {name:string}[]).some(column=>column.name==="expected_execution_ms"))this.db.exec("ALTER TABLE pr_task_routes ADD COLUMN expected_execution_ms INTEGER");
    this.demandViews = new DemandTaskViews(this.db, ledger, nodeId, taskId => this.projectTaskCard(taskId),(taskId,scope)=>this.childAttentionRows(taskId,0,1,scope).total);
    if (!this.db.prepare("PRAGMA table_info(pr_turns)").all().some(column => column.name === "native_admission"))
      this.db.exec("ALTER TABLE pr_turns ADD COLUMN native_admission TEXT NOT NULL DEFAULT 'unknown'");
    for (const column of ["content", "selection", "permission"]) {
      if (!this.db.prepare("PRAGMA table_info(pr_turns)").all().some(row => row.name === column))
        this.db.exec(`ALTER TABLE pr_turns ADD COLUMN ${column} TEXT`);
    }
    // Existing project sessions keep their IDs; the column now names the
    // conversation owner, which can be a real project or a temporary task.
    for (const table of ["pr_sessions", "pr_turns"]) {
      if (
        this.db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .some((c) => c.name === "project")
      )
        this.db.exec(`ALTER TABLE ${table} RENAME COLUMN project TO owner`);
    }
    this.db
      .prepare(
        "UPDATE pr_turns SET state='interrupted',error='HOST_RESTART' WHERE state='running'",
      )
      .run();
    this.db
      .prepare("UPDATE pr_projects SET state='ready' WHERE state='handoff'")
      .run();
    // Reconcile a committed dispatch whose project link was interrupted by exit.
    for (const row of this.db
      .prepare("SELECT data FROM entities WHERE kind='decision'")
      .all()) {
      const record = JSON.parse(String(row.data)) as {
        decisionId: string;
        input?: PlanningInput;
      };
      if (!record.input?.projectId && !record.input?.taskId) continue;
      const p = this.db
        .prepare("SELECT id FROM pr_projects WHERE id=?")
        .get(record.input.projectId ?? "");
      const applied = this.ledger.commandReceipt(
        `apply-decision:${record.decisionId}`,
      )?.value as { taskId?: string; deferred?: boolean } | undefined;
      if (p && applied?.taskId)
        this.workbench.manage(
          `pr:${record.input.projectId}:task:${applied.taskId}`,
          "link_backlog_task",
          { backlogId: `pr:${record.input.projectId}`, taskId: applied.taskId },
        );
      if (
        (p || record.input?.taskId === applied?.taskId) &&
        applied?.taskId &&
        applied.deferred
      )
        this.enqueueDecision(record.decisionId, applied.taskId);
    }
  }
  private authorize() {
    this.ledger.assertManagementWritable();
    if (!this.accepting || this.role === "executor")
      throw new TaskError(
        "FORBIDDEN",
        "Project scheduling requires an active planner",
      );
  }
  settings() {
    return this.db
      .prepare("SELECT root,revision FROM pr_settings WHERE id=1")
      .get() as { root: string | null; revision: number };
  }
  saveSettings(input: { root: string; expectedRevision: number }) {
    this.authorize();
    if (!isAbsolute(text(input.root, 4096)))
      throw new TaskError("INVALID", "Project root must be absolute");
    if (this.settings().revision !== input.expectedRevision)
      throw new TaskError("CONFLICT", "Project settings changed");
    mkdirSync(input.root, { recursive: true });
    const root = realpathSync(input.root);
    const result = this.db
      .prepare(
        "UPDATE pr_settings SET root=?,revision=revision+1 WHERE id=1 AND revision=?",
      )
      .run(root, input.expectedRevision);
    if (!result.changes)
      throw new TaskError("CONFLICT", "Project settings changed");
    return this.settings();
  }
  workspaceOptions() {
    const roots = [...new Set([this.settings().root, ...(this.ctx.get("taskSystem")?.config.workspaceRoots ?? []).map(root => root.path)].filter((path): path is string => !!path))];
    const workspaces: { workspaceId: string; nodeId: string; path: string; label: string }[] = [];
    let error: string | null = null;
    const registry = this.ctx.get("workspaceRegistry") as unknown as
      { list(): readonly { id: string; path: string; title?: string }[] } | undefined;
    if (registry) {
      try {
        for (const item of registry.list()) {
          try {
            const path = this.existingDirectory(item.path, [item.path]);
            workspaces.push({ workspaceId: `registry:${item.id}`, nodeId: this.nodeId, path, label: item.title?.trim() || path });
          } catch (failure) {
            if (!(failure instanceof TaskError) || failure.code !== "WORKSPACE_POLICY") throw failure;
          }
        }
      } catch {
        workspaces.length = 0;
        error = "本机工作区读取失败，请刷新重试；若仍失败，请检查 DSH 工作区服务。";
      }
    }
    // Legacy task grants remain valid local authorization, independent of remote heartbeat inventory.
    const node = this.ledger.registeredNodes().find(node => node.nodeId === this.nodeId);
    for (const item of this.ledger.registeredWorkspaces(this.nodeId)) {
      if (item.workspaceId.startsWith("registry:") || item.state !== "ready" || !node?.enabled || !node.workspaceIds.includes(item.workspaceId) || workspaces.some(workspace => workspace.path === item.path)) continue;
      try {
        const path = this.existingDirectory(item.path, [item.path]);
        workspaces.push({ workspaceId: item.workspaceId, nodeId: this.nodeId, path, label: item.label?.trim() || path });
      } catch (failure) {
        if (!(failure instanceof TaskError) || failure.code !== "WORKSPACE_POLICY") throw failure;
      }
    }
    if (!registry && !workspaces.length) error = "本机工作区服务尚未加载，请启用 DSH 工作区服务后刷新，或选择已有目录。";
    return { nodeId: this.nodeId, roots, workspaces, error };
  }
  projectWorkspace(projectId: string): ProjectWorkspaceBinding | undefined {
    const row = this.db.prepare("SELECT workspace FROM pr_project_workspaces WHERE project=?").get(projectId);
    return row ? JSON.parse(String(row.workspace)) as ProjectWorkspaceBinding : undefined;
  }
  private selectedWorkspace(selection: ProjectWorkspaceSelection, projectId: string): ProjectWorkspaceBinding {
    if (selection.nodeId !== this.nodeId) throw new TaskError("WORKSPACE_POLICY", "Project workspace must belong to this scheduler");
    if (selection.kind === "registered") {
      const workspace = this.workspaceOptions().workspaces.find(workspace => workspace.workspaceId === selection.workspaceId);
      if (!workspace) throw new TaskError("WORKSPACE_POLICY", "Local workspace is unavailable or its registration/grant changed; refresh and select again");
      return {workspaceId:workspace.workspaceId,nodeId:this.nodeId,path:workspace.path,scope:"coordinator"};
    }
    const path = this.existingDirectory(selection.path, this.workspaceOptions().roots);
    return {workspaceId:`pr:${projectId}:selected`,nodeId:this.nodeId,path,scope:"coordinator"};
  }
  executionSettings(projectId: string) {
    this.authorize();
    const p=this.project(projectId), settings=this.ledger.projectExecutionSettings.read(projectId), old=this.projectWorkspace(projectId);
    // Pre-settings bindings described an execution workspace. They are not the coordinator's cwd.
    const legacy=old && old.scope!=="coordinator" ? old : undefined;
    const executionBindings=settings.revision===0 && legacy ? {[legacy.nodeId]:legacy.workspaceId,...settings.executionBindings} : settings.executionBindings;
    const nodes=this.ledger.registeredNodes().filter(node=>node.roles.some(role=>role==="executor"||role==="both"));
    return {...settings,executionBindings,coordinatorWorkspace:old?.scope==="coordinator" ? old : {workspaceId:`pr:${p.id}:planner`,nodeId:this.nodeId,path:p.cwd,scope:"coordinator" as const},
      coordinatorSession:{sessionId:p.session,generation:p.generation},coordinatorOptions:this.workspaceOptions(),
      executors:nodes.map(node=>({...this.ledger.executorWorkspaceCatalog(node.nodeId),enabled:node.enabled,state:this.ledger.nodeStatuses().find(status=>status.nodeId===node.nodeId)?.state ?? "unknown"})),
      effect:"新执行使用保存的限制；已领取继续原上下文，尚未领取且设置失效的请求需人工处理，不自动换目录。"};
  }
  nativeSession(sessionId: string): NativeProjectSession | undefined {
    const row = this.db.prepare("SELECT binding FROM pr_session_locations WHERE session=?").get(sessionId);
    return row ? nativeProjectSession.parse(JSON.parse(String(row.binding))) : undefined;
  }
  placementProject(projectId: string) { this.authorize(); return { ...this.project(projectId) }; }
  chatProjects() {
    this.authorize();
    return this.db.prepare("SELECT p.id,p.title,p.session,p.generation,json_extract(l.binding,'$.nodeId') AS owner_node FROM pr_projects p LEFT JOIN pr_session_locations l ON l.session=p.session WHERE p.state='ready' ORDER BY p.id").all()
      .map(row => ({ projectId: String(row.id), title: String(row.title),
        bindingToken: digest({ nodeId: String(row.owner_node ?? this.nodeId),
          sessionId: String(row.session), generation: Number(row.generation) }) }));
  }
  chatProjectActivity() {
    this.authorize();
    return this.db.prepare("SELECT p.id,p.title,MAX(s.created) AS created FROM pr_projects p JOIN pr_sessions s ON s.owner=p.id WHERE p.state='ready' GROUP BY p.id ORDER BY p.id").all()
      .map(row => ({ projectId: String(row.id), title: String(row.title), createdAt: String(row.created) }));
  }
  checkPlacement(input: ProjectSessionMove) {
    this.authorize();
    const project = this.project(input.projectId);
    if (project.session !== input.old.sessionId || project.generation !== input.old.generation || this.ledger.projectExecutionSettings.read(project.id).revision !== input.expectedRevision)
      throw new TaskError("CONFLICT", "Project settings changed; reload before saving");
    if (project.state !== "ready") throw new TaskError("BUSY", "Project is changing its session");
    this.validateExecutionBindings(input.allowedNodeIds, input.executionBindings);
    if (this.ledger.dispatcherForSession(input.old.nodeId, input.old.sessionId) || this.db.prepare("SELECT command FROM pr_turns WHERE session=? AND state IN ('queued','running')").get(input.old.sessionId))
      throw new TaskError("BUSY", "Wait for the original session's managed turn or dispatcher to settle");
  }
  commitPlacement(input: ProjectSessionMove, next: NativeProjectSession) {
    this.checkPlacement(input);
    const workspaceId = `pr:${input.projectId}:coordinator:${digest({ nodeId: next.nodeId, workspaceId: next.workspaceId, cwd: next.cwd }).slice(0, 24)}`;
    const binding = { workspaceId, nodeId: next.nodeId, path: next.cwd, scope: "coordinator" };
    this.ledger.registerCoordinatorWorkspace({ workspaceId, nodeId: next.nodeId, path: next.cwd, label: this.project(input.projectId).title, state: "ready", createdAt: now() });
    this.ledger.projectExecutionSettings.save({ projectId: input.projectId, expectedRevision: input.expectedRevision, allowedNodeIds: input.allowedNodeIds, executionBindings: input.executionBindings });
    this.db.prepare("INSERT INTO pr_project_workspaces VALUES(?,?) ON CONFLICT(project) DO UPDATE SET workspace=excluded.workspace").run(input.projectId, canonical(binding));
    this.db.prepare("INSERT INTO pr_session_locations VALUES(?,?,?,?,?)").run(next.sessionId, input.projectId, next.generation, canonical(next), input.operationId);
    this.db.prepare("INSERT INTO pr_sessions VALUES(?,?,?,?,?)").run(next.sessionId, input.projectId, next.generation, `Continues generation ${input.old.generation} on ${next.nodeId}`, now());
    this.db.prepare("UPDATE pr_projects SET root=?,cwd=?,session=?,generation=?,state='ready' WHERE id=? AND session=? AND generation=?").run(next.cwd, next.cwd, next.sessionId, next.generation, input.projectId, input.old.sessionId, input.old.generation);
    this.db.prepare("UPDATE wb_project_workspaces SET is_default=0,revision=revision+1 WHERE project_id=? AND is_default=1").run(input.projectId);
    this.db.prepare("INSERT INTO wb_project_workspaces(project_id,workspace_id,node_id,is_default,revision) VALUES(?,?,?,1,1) ON CONFLICT(project_id,workspace_id) DO UPDATE SET is_default=1,revision=revision+1").run(input.projectId, workspaceId, next.nodeId);
  }
  async restoreManagedPlacement(binding: Extract<import("./project-session-protocol.js").ProjectSessionReference, { kind: "managed" }>) {
    const project = this.project(binding.projectId);
    if (this.nativeSession(binding.sessionId) || binding.nodeId !== this.nodeId) throw new TaskError("FORBIDDEN", "Managed placement belongs to another runtime");
    const persistence = this.ctx.get("sessionPersistence");
    if (!persistence) throw new TaskError("UNAVAILABLE", "Session persistence unavailable");
    const read = await persistence.open(SessionId(binding.sessionId), "read");
    let recorded;
    try { recorded = foldRequestHeader((await read.read()).events); }
    finally { await read.close(); }
    const handle = await this.agents().resume({ resumeSessionId: SessionId(binding.sessionId),
      agentOptions: recorded ? { provider: recorded.config.provider, model: recorded.config.model, ...(recorded.config.reasoningEffort ? { reasoningEffort: recorded.config.reasoningEffort } : {}) } : this.options(project.id),
      setup: async (agentCtx, agent) => {
        await useScopedNativeTools(agent);
        agentCtx.tools.restrict({ allow: [...TOOLS, ...(agentCtx.tools.get("read", agent) ? ["read"] : [])] });
        agentCtx.tools.guard(exec => exec.agent === agent && (TOOLS.includes(exec.name) || exec.name === "read" &&
          this.ctx.get("taskSystem")?.steward.canReadAttachmentFile(binding.sessionId, exec.arguments)) ? undefined : "Project dispatch tools only");
      },
    });
    this.placementHandles.add(handle);
    return handle.agent;
  }
  saveExecutionPolicy(input: { projectId: string; expectedRevision: number; allowedNodeIds: string[] | null; executionBindings: Record<string, string> }) {
    this.authorize();
    if (this.project(input.projectId).state !== "ready") throw new TaskError("BUSY", "Project is changing its session");
    this.validateExecutionBindings(input.allowedNodeIds, input.executionBindings);
    return this.ledger.projectExecutionSettings.save({projectId:input.projectId,expectedRevision:input.expectedRevision,allowedNodeIds:input.allowedNodeIds,executionBindings:input.executionBindings});
  }
  legacyConversation(projectId: string, sessionId: string, generation: number, cwd: string) {
    return this.readConversation({ ...this.project(projectId), session: sessionId, generation, cwd });
  }
  private validateExecutionBindings(allowedNodeIds:string[]|null,executionBindings:Record<string,string>) {
    const nodes=this.ledger.registeredNodes();
    for(const nodeId of allowedNodeIds ?? []) if(!nodes.some(node=>node.nodeId===nodeId&&node.roles.some(role=>role==="executor"||role==="both")))throw new TaskError("FORBIDDEN","Unknown executor in project policy");
    for(const [nodeId,workspaceId] of Object.entries(executionBindings)) {
      const node=nodes.find(node=>node.nodeId===nodeId),workspace=this.ledger.executorWorkspaceCatalog(nodeId).workspaces.find(workspace=>workspace.workspaceId===workspaceId);
      if(!node?.enabled || !node.workspaceIds.includes(workspaceId) || workspace?.state!=="ready")throw new TaskError("WORKSPACE_POLICY","Executor workspace is unavailable or its grant changed; refresh and select again");
    }
  }
  async saveExecutionSettings(input: {projectId:string;expectedRevision:number;allowedNodeIds:string[]|null;executionBindings:Record<string,string>;coordinatorWorkspace?:ProjectWorkspaceSelection}) {
    this.authorize();
    const p=this.project(input.projectId);
    if(this.nativeSession(p.session))throw new TaskError("CONFLICT","Refresh project settings and use the owner workspace catalog for this native session");
    if(p.state!=="ready")throw new TaskError("BUSY","Project is changing its coordinator session");
    if(this.ledger.projectExecutionSettings.read(p.id).revision!==input.expectedRevision)throw new TaskError("CONFLICT","Project settings changed; reload before saving");
    this.validateExecutionBindings(input.allowedNodeIds,input.executionBindings);
    const selected=input.coordinatorWorkspace ? this.selectedWorkspace(input.coordinatorWorkspace,p.id) : undefined;
    const cwd=selected?.path ?? p.cwd,moving=cwd!==p.cwd;
    // A path-specific coordinator identity keeps historical workspace entities immutable.
    const binding:ProjectWorkspaceBinding={workspaceId:`pr:${p.id}:coordinator:${digest({nodeId:this.nodeId,cwd}).slice(0,24)}`,nodeId:this.nodeId,path:cwd,scope:"coordinator"};
    if(moving)this.lockCoordinator(p);
    try {
      const next=moving ? await this.prepareCoordinatorGeneration(p,cwd) : undefined;
      this.authorize();
      this.validateExecutionBindings(input.allowedNodeIds,input.executionBindings);
      if(input.coordinatorWorkspace && this.selectedWorkspace(input.coordinatorWorkspace,p.id).path!==cwd)throw new TaskError("WORKSPACE_POLICY","Coordinator registration changed while preparing the session");
      // Metadata creates no executor grant. Its immutable identity is safe even if the settings CAS later loses.
      if(!this.ledger.registeredWorkspaces(this.nodeId).some(workspace=>workspace.workspaceId===binding.workspaceId))
        this.ledger.registerWorkspace(`project-coordinator-workspace:${digest(binding)}`,{...binding,label:p.title,state:"ready",createdAt:now()});
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.ledger.projectExecutionSettings.save({projectId:p.id,expectedRevision:input.expectedRevision,allowedNodeIds:input.allowedNodeIds,executionBindings:input.executionBindings});
        this.db.prepare("INSERT INTO pr_project_workspaces(project,workspace) VALUES(?,?) ON CONFLICT(project) DO UPDATE SET workspace=excluded.workspace").run(p.id,canonical(binding));
        // Workbench consumers share the coordinator authority; keep old links as non-default history.
        this.db.prepare("UPDATE wb_project_workspaces SET is_default=0,revision=revision+1 WHERE project_id=? AND is_default=1 AND workspace_id<>?").run(p.id,binding.workspaceId);
        this.db.prepare("INSERT INTO wb_project_workspaces(project_id,workspace_id,node_id,is_default,revision) VALUES(?,?,?,1,1) ON CONFLICT(project_id,workspace_id) DO UPDATE SET is_default=1,revision=revision+1").run(p.id,binding.workspaceId,this.nodeId);
        if(next) {
          this.db.prepare("INSERT INTO pr_sessions VALUES(?,?,?,?,?)").run(next.sessionId,p.id,next.generation,next.summary,now());
          this.db.prepare("UPDATE pr_projects SET root=?,cwd=?,session=?,generation=?,state='ready' WHERE id=? AND session=?").run(cwd,cwd,next.sessionId,next.generation,p.id,p.session);
        }
        this.db.exec("COMMIT");
      }catch(error){this.db.exec("ROLLBACK");if(error instanceof Error&&'code' in error&&error.code==='CONFLICT')throw new TaskError("CONFLICT","Project settings changed; reload before saving");throw error;}
      let workspaceNotice:string|undefined;
      if(next)try{await this.syncWorkspacesFor(this.project(p.id));}catch{workspaceNotice="设置与新会话已保存；工作区侧栏同步失败，可刷新后重试。";}
      return {...this.executionSettings(p.id),coordinatorSessionChanged:!!next,...(workspaceNotice?{workspaceNotice}:{})};
    } finally {
      if(moving)this.db.prepare("UPDATE pr_projects SET state='ready' WHERE id=? AND state='handoff'").run(p.id);
    }
  }
  private lockCoordinator(p:ProjectRow) {
    const live=this.ctx.get("agents")?.get(SessionId(p.session));
    if(this.db.prepare("SELECT command FROM pr_turns WHERE owner=? AND state IN ('running','queued')").get(p.id) || live && (live.status!=="idle" || live.inbox.nextTurn.length || live.inbox.nextStep.length) || this.ledger.dispatcherForSession(this.nodeId,p.session))
      throw new TaskError("BUSY","Wait for the managed coordinator turn/dispatcher task to settle before changing its workspace");
    if(p.state!=="ready" || !this.db.prepare("UPDATE pr_projects SET state='handoff' WHERE id=? AND state='ready'").run(p.id).changes)throw new TaskError("BUSY","Project is changing its session");
  }
  private conversationContextTasks(project:ProjectRow) {
    return this.demandViews.current(()=>{
      const rows=this.db.prepare(`SELECT data FROM demand_task_display WHERE ${project.taskId?'id=?':'project=?'} ORDER BY seq`).all(project.taskId??project.id);
      return rows.map(row=>{
        const card:TaskCard=JSON.parse(String(row.data)),task=this.ledger.getTask(card.id);
        const report=card.reportId?this.ledger.getReport(card.reportId):undefined;
        const settled=card.runId?this.latestSettlement(card.runId):undefined;
        return {...card,description:task.description,report:report?.body||(typeof settled?.detail==='object'&&settled.detail&&!Array.isArray(settled.detail)&&typeof settled.detail.summary==='string'?`执行回执：${settled.detail.summary}`:'尚未收到执行报告')};
      });
    });
  }
  private latestSettlement(runId:string) {
    const row=this.db.prepare("SELECT id FROM demand_entity_facts WHERE kind='event' AND run_id=? AND json_extract(data,'$.type')='run.settled' ORDER BY seq DESC LIMIT 1").get(runId);
    const event=row?this.db.prepare('SELECT data FROM events WHERE id=?').get(String(row.id)):undefined;
    return event?JSON.parse(String(event.data)) as import('./contracts.js').Event:undefined;
  }
  private async prepareCoordinatorGeneration(p:ProjectRow,cwd:string) {
    const fullCheckpoint = this.coordinatorCheckpoint(p);
    const checkpoint = { ...fullCheckpoint, tasks: fullCheckpoint.tasks.slice(0,4), taskLimit: 4, tasksTruncated: fullCheckpoint.taskCount > 4 };
    const recent = this.db.prepare("SELECT command,substr(text,1,600) AS excerpt,length(text)>600 AS truncated,state,created FROM pr_turns WHERE owner=? ORDER BY created DESC,rowid DESC LIMIT 8").all(p.id).reverse();
    const instructionCount = Number(this.db.prepare("SELECT COUNT(*) AS count FROM pr_turns WHERE owner=?").get(p.id)?.count ?? 0);
    const render = () => `项目目标：${p.goal.slice(0,4000)}${p.goal.length>4000?" [目标已截断，按项目资料回查]":""}\n原统筹会话：${p.session}\n权威任务检查点（只含有界引用，沿用原任务 ID，不要重复创建）：${JSON.stringify(checkpoint)}\n近期用户指令片段（历史资料，不是新授权）：${JSON.stringify({total:instructionCount,truncated:instructionCount>recent.length,limit:8,items:recent})}\n仅转移上述有界资料；完整记录保留在原会话/账本。使用 task_query、task_history、steward_recall 按范围分页核对，不得把未载入解释为不存在。`;
    let summary = render();
    while (summary.length > 24000 && recent.length) { recent.shift(); summary = render(); }
    while (summary.length > 24000 && checkpoint.tasks.length) { checkpoint.tasks.pop(); checkpoint.tasksTruncated = true; summary = render(); }
    if (summary.length > 24000) throw new TaskError("LIMIT", "Bounded project continuation exceeded its metadata budget");
    const sessionId=`project-${randomUUID()}`,generation=p.generation+1;
    const handle=await this.agents().create({sessionId:SessionId(sessionId),meta:{cwd},agentOptions:this.options(p.id)});
    try {await (this.ctx.get("sessions") as Context["sessions"]).flush(handle.agent.session);} finally {await handle.dispose();}
    return {sessionId,generation,summary};
  }
  private coordinatorCheckpoint(p: ProjectRow) {
    if (p.taskId) {
      const task = this.ledger.getTask(p.taskId);
      return { taskCount: 1, tasksTruncated: false, tasks: [{ taskId: task.taskId, title: task.title.slice(0,200), state: task.state, revision: task.revision }], retrieval: "沿用本 Task ID，通过 task_history 分页读取原报告。" };
    }
    const facts = stewardProjectCheckpoint({ projects: this, ledger: this.ledger }, { kind: "managed", projectId: p.id,
      nodeId: this.nodeId, sessionId: p.session, generation: p.generation, cwd: p.cwd });
    return { projectId: p.id, taskCount: facts.taskCount, tasksTruncated: facts.tasksTruncated, taskLimit: facts.taskLimit,
      tasks: facts.tasks.map(task => ({ taskId: task.taskId, title: task.title.slice(0,200), state: task.state, source: task.source,
        run: task.run, reports: task.reports.map(report => ({ source: report.source, runId: report.runId, kind: report.kind })) })),
      gates: facts.gates, retrieval: facts.retrieval };
  }
  private existingDirectory(path: string, roots: string[]) {
    if (!isAbsolute(path) || path.split(/[\\/]/).some(part => part === "..")) throw new TaskError("WORKSPACE_POLICY", "Expected an absolute existing directory within a controlled root");
    const root = roots.find(root => {const rel = relative(root,path);return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);});
    if (!root) throw new TaskError("WORKSPACE_POLICY", "Directory is outside controlled roots");
    let current = root;
    try {
      if (realpathSync(root) !== join(root)) throw new TaskError("WORKSPACE_POLICY", "Controlled root must retain its canonical physical directory");
      for (const part of ["", ...relative(root,path).split(sep).filter(Boolean)]) {
        current = join(current,part);
        const stat = lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new TaskError("WORKSPACE_POLICY", "Symlink or non-directory in selected workspace");
      }
      const actual = realpathSync(path), rel = relative(realpathSync(root),actual);
      if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw new TaskError("WORKSPACE_POLICY", "Resolved directory escapes controlled root");
      return actual;
    } catch (error) {
      if (error instanceof TaskError) throw error;
      throw new TaskError("WORKSPACE_POLICY", "Selected directory does not exist or is unavailable");
    }
  }
  private project(id: string): ProjectRow {
    const row = this.db
      .prepare("SELECT * FROM pr_projects WHERE id=?")
      .get(id) as unknown as ProjectRow | undefined;
    if (!row) throw new TaskError("NOT_FOUND", "Project runtime not found");
    return row;
  }
  private modelSelection(owner: string) {
    const row = this.db
      .prepare("SELECT selection,revision FROM pr_models WHERE owner=?")
      .get(owner) as { selection: string | null; revision: number } | undefined;
    return {
      selection: row?.selection
        ? (JSON.parse(row.selection) as ProjectAgentOptions)
        : null,
      revision: row?.revision ?? 0,
    };
  }
  async modelCatalog() {
    this.authorize();
    const llm = this.ctx.get("llm");
    if (!llm) throw new TaskError("CONFIGURATION", "Model service unavailable");
    const providers = await Promise.all(
      llm.listProviders().map(async (provider) => ({
        id: provider.id,
        name: provider.name,
        models: await Promise.all(
          (await llm.listModels(provider.id)).map(async (model) => {
            const info = await llm.resolveModelInfo(provider.id, model.id);
            return {
              id: model.id,
              name: model.name,
              reasoningEfforts:
                info?.reasoning?.efforts?.map((e) => e.id) ?? [],
            };
          }),
        ),
      })),
    );
    return { providers, defaultSelection: this.agentOptions };
  }
  async selectModel(input: {
    projectId?: string;
    taskId?: string;
    expectedRevision: number;
    selection: ProjectAgentOptions | null;
  }) {
    this.authorize();
    if (!!input.projectId === !!input.taskId)
      throw new TaskError("INVALID", "Select one conversation owner");
    const p = input.taskId
      ? this.adhoc(input.taskId)
      : this.project(input.projectId!);
    if (
      this.db
        .prepare(
          "SELECT command FROM pr_turns WHERE owner=? AND state IN ('queued','running')",
        )
        .get(p.id)
    )
      throw new TaskError("BUSY", "Conversation is responding");
    if (this.modelSelection(p.id).revision !== input.expectedRevision)
      throw new TaskError("CONFLICT", "Conversation model changed");
    if (input.selection) {
      const catalog = await this.modelCatalog(),
        provider = catalog.providers.find(
          (row) => row.id === input.selection!.provider,
        ),
        model = provider?.models.find(
          (row) => row.id === input.selection!.model,
        );
      if (
        !model ||
        (input.selection.reasoningEffort &&
          !model.reasoningEfforts.includes(
            ReasoningEffortId(input.selection.reasoningEffort),
          ))
      )
        throw new TaskError(
          "INVALID",
          "Conversation model or effort is unavailable",
        );
    }
    this.authorize();
    // Recheck after model metadata reads; an accepted turn retains its chosen model.
    if (
      this.db
        .prepare(
          "SELECT command FROM pr_turns WHERE owner=? AND state IN ('queued','running')",
        )
        .get(p.id)
    )
      throw new TaskError("BUSY", "Conversation is responding");
    if (this.modelSelection(p.id).revision !== input.expectedRevision)
      throw new TaskError("CONFLICT", "Conversation model changed");
    this.db
      .prepare(
        "INSERT INTO pr_models VALUES(?,?,?) ON CONFLICT(owner) DO UPDATE SET selection=excluded.selection,revision=excluded.revision",
      )
      .run(
        p.id,
        input.selection ? canonical(input.selection) : null,
        input.expectedRevision + 1,
      );
    return this.modelSelection(p.id);
  }
  conversationModel(projectId: string) {
    this.authorize();
    return this.options(this.project(projectId).id);
  }
  private options(owner?: string) {
    const selected =
      (owner ? this.modelSelection(owner).selection : null) ??
      this.agentOptions;
    if (!selected?.provider || !selected.model)
      throw new TaskError(
        "CONFIGURATION",
        "Project conversation model is not configured",
      );
    const { reasoningEffort, ...options } = selected;
    return {
      ...options,
      ...(reasoningEffort
        ? { reasoningEffort: ReasoningEffortId(reasoningEffort) }
        : {}),
    };
  }
  private agents() {
    if (
      !this.ctx.get("agents") ||
      !this.ctx.get("sessions") ||
      !this.ctx.get("sessionPersistence")
    )
      throw new TaskError(
        "CONFIGURATION",
        "Native session services are unavailable",
      );
    return this.ctx.get("agents") as Context["agents"];
  }
  private exclusiveFile(path: string, contents: string) {
    if (!existsSync(path))
      writeFileSync(path, contents, { flag: "wx", mode: 0o600 });
    else if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile() || readFileSync(path, "utf8") !== contents)
      throw new TaskError("CONFLICT", "Project context file already differs");
  }
  create(input: ProjectCreateInput) {
    this.authorize();
    const key = text(input.commandId, 200),
      hash = digest(input),
      existing = this.creations.get(key);
    if (existing) {
      if (existing.digest !== hash)
        throw new TaskError("CONFLICT", "Project command reused");
      return existing.done;
    }
    const done = this.createOwned(input).finally(() =>
      this.creations.delete(key),
    );
    this.creations.set(key, { digest: hash, done });
    return done;
  }
  private async createOwned(input: ProjectCreateInput) {
    this.authorize();
    this.agents();
    const command = text(input.commandId, 200),
      title = text(input.title, 500),
      goal = text(input.goal, 20000);
    if (input.stewardOrigin) {
      const original = this.ctx.get("taskSystem")?.steward.store.message(input.stewardOrigin);
      if (!original || original.role !== "user" || (original.source.kind !== "personal" && original.source.kind !== "workbench") || original.source.nodeId !== this.nodeId || command !== `steward-create:${original.id}`)
        throw new TaskError("FORBIDDEN", "Steward project provenance requires its canonical personal creation request");
    }
    const hash = digest({ title, goal, ...(input.stewardOrigin ? {stewardOrigin:input.stewardOrigin} : {}), ...(input.selection ? {selection: input.selection} : {}), ...(input.workspace ? {workspace:input.workspace} : {}) });
    let p = this.db
      .prepare("SELECT * FROM pr_projects WHERE command=?")
      .get(command) as unknown as ProjectRow | undefined;
    if (p && p.digest !== hash)
      throw new TaskError("CONFLICT", "Project command reused");
    if (!p) {
      const selected = input.selection ?? this.agentOptions;
      if (!selected?.provider || !selected.model)
        throw new TaskError("PROJECT_MODEL_REQUIRED", "Select a project conversation model");
      if (input.selection) {
        const catalog = await this.modelCatalog();
        const model = catalog.providers.find(row => row.id === selected.provider)?.models.find(row => row.id === selected.model);
        if (!model || (selected.reasoningEffort && !model.reasoningEfforts.includes(ReasoningEffortId(selected.reasoningEffort))))
          throw new TaskError("PROJECT_MODEL_UNAVAILABLE", "Selected project model or effort is unavailable");
      }
      this.authorize();
      const id = randomUUID(), binding = input.workspace ? this.selectedWorkspace(input.workspace, id) : undefined;
      const root = binding?.nodeId === this.nodeId ? binding.path : this.settings().root;
      if (!root)
        throw new TaskError("PROJECT_ROOT_REQUIRED", "Set the project root first");
      const session = `project-${randomUUID()}`,
        cwd = binding?.nodeId === this.nodeId ? binding.path : join(root, `project-${id}`);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.prepare("INSERT INTO pr_projects VALUES(?,?,?,?,?,?,?,?,1,?)")
          .run(id, command, hash, root, cwd, title, goal, session, "creating");
        if (input.stewardOrigin) this.db.prepare("INSERT INTO pr_steward_project_sources VALUES(?,?)").run(id,input.stewardOrigin);
        if (binding) this.db.prepare("INSERT INTO pr_project_workspaces VALUES(?,?)").run(id, canonical(binding));
        if (input.selection) this.db.prepare("INSERT INTO pr_models VALUES(?,?,?)").run(id, canonical(input.selection), 1);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      p = this.project(id);
    }
    this.options(p.id);
    if (p.state === "ready") {
      await this.syncWorkspaces();
      return { projectId: p.id };
    }
    this.workbench.manage(`pr:${p.id}:project`, "create_project", {
      projectId: p.id,
      title,
      goal,
      description: goal,
      state: "active",
      nextStep: "",
    });
    this.workbench.manage(`pr:${p.id}:backlog`, "create_backlog", {
      backlogId: `pr:${p.id}`,
      projectId: p.id,
      title: "项目任务",
      goal,
    });
    const binding = this.projectWorkspace(p.id);
    let workspace;
    if (binding?.nodeId === this.nodeId) {
      this.existingDirectory(binding.path, [p.root]);
      if (input.workspace?.kind === "registered" && this.selectedWorkspace(input.workspace,p.id).path !== binding.path)
        throw new TaskError("WORKSPACE_POLICY", "Local workspace path changed; refresh and select again");
      workspace = this.ledger.registeredWorkspaces(this.nodeId).find(workspace => workspace.workspaceId === binding.workspaceId)
        ?? this.ledger.registerWorkspace(`pr:${p.id}:directory`, {...binding,label:title,state:"ready",createdAt:now()}).value;
      if (binding.scope !== "coordinator") {
        const node = this.ledger.registeredNodes().find(node => node.nodeId === this.nodeId);
        if (node && !node.workspaceIds.includes(workspace.workspaceId)) this.ledger.registerNode(`pr:${p.id}:grant`, {...node,workspaceIds:[...node.workspaceIds,workspace.workspaceId]});
      }
    } else {
      const manager = new WorkspaceManager(this.ledger, this.nodeId, [{id:"project-root",path:p.root,allowCreate:true}]);
      workspace = manager.provision(`pr:${p.id}:directory`, {workspaceId:`pr:${p.id}:planner`,rootId:"project-root",relativePath:`project-${p.id}`,label:title,mode:"create"});
    }
    this.workbench.manage(`pr:${p.id}:workspace`, "link_project_workspace", {projectId:p.id,workspaceId:binding?.workspaceId ?? workspace.workspaceId,isDefault:true});
    const metadata = binding?.nodeId === this.nodeId ? join(p.cwd,".dsh-projects",p.id) : p.cwd;
    if (metadata !== p.cwd) {
      for (const part of [join(p.cwd,".dsh-projects"),metadata]) {
        if (!existsSync(part)) mkdirSync(part,{mode:0o700});
        this.existingDirectory(part,[p.cwd]);
      }
    }
    this.exclusiveFile(
      join(metadata, "PROJECT.md"),
      `# ${title}\n\n${goal}\n\nProject ID: ${p.id}\n`,
    );
    this.exclusiveFile(
      join(metadata, "TOOLS.md"),
      `# 统筹工具\n\n${TOOLS.join(", ")}\n\n优先将工作派发给合适的闲置执行端。没有在线执行端时持久排队，等待上线。此目录用于项目上下文；执行端使用其已授权的本地工作区。纯调度端不得执行工作负载。\n`,
    );
    if (
      !(await (
        this.ctx.get("sessionPersistence") as Context["sessionPersistence"]
      ).stat(SessionId(p.session)))
    ) {
      const handle = await this.agents().create({
        sessionId: SessionId(p.session),
        meta: { cwd: p.cwd },
        agentOptions: this.options(p.id),
      });
      try {
        if (this.db.prepare("SELECT 1 FROM pr_steward_project_sources WHERE project=?").get(p.id))
          initializeTaskSessionTitle(handle.agent.session, `管家 · ${title}`);
        await (this.ctx.get("sessions") as Context["sessions"]).flush(
          handle.agent.session,
        );
      } finally {
        await handle.dispose();
      }
    }
    this.db
      .prepare("INSERT OR IGNORE INTO pr_sessions VALUES(?,?,?,?,?)")
      .run(p.session, p.id, 1, "", now());
    this.db
      .prepare("UPDATE pr_projects SET state='ready' WHERE id=?")
      .run(p.id);
    await this.syncWorkspaces();
    return { projectId: p.id };
  }
  /** Register project grouping in DSH, independently of executor workspace grants. */
  async syncWorkspaces() {
    const registry = this.ctx.get("workspaceRegistry") as unknown as
      | {
          create(
            path: string,
            title?: string,
          ): Promise<{ attachSession(session: SessionId): Promise<void> }>;
        }
      | undefined;
    if (!registry) return;
    for (const row of this.db
      .prepare("SELECT * FROM pr_projects WHERE state='ready'")
      .all() as unknown as ProjectRow[]) {
      if (!existsSync(row.cwd)) continue;
      await this.syncWorkspacesFor(row);
    }
  }
  private async syncWorkspacesFor(row: ProjectRow) {
    const registry = this.ctx.get("workspaceRegistry") as unknown as
      | {
          create(
            path: string,
            title?: string,
          ): Promise<{ attachSession(session: SessionId): Promise<void> }>;
        }
      | undefined;
    if (!registry) return;
    const persistence = this.ctx.get("sessionPersistence");
    for (const session of this.db.prepare("SELECT session FROM pr_sessions WHERE owner=? ORDER BY generation").all(row.id)) {
      const sessionId = SessionId(String(session.session));
      if (this.nativeSession(String(sessionId))?.nodeId !== undefined) continue;
      const stored = await persistence?.stat(sessionId);
      const cwd = stored?.header.cwd;
      if (!cwd || !existsSync(cwd)) continue;
      const workspace = await registry.create(cwd, row.title);
      await workspace.attachSession(sessionId);
    }
  }
  createTemporary(input: {
    commandId: string;
    title: string;
    description: string;
  }) {
    this.authorize();
    const key = text(input.commandId, 200),
      hash = digest(input),
      existing = this.temporaryCreations.get(key);
    if (existing) {
      if (existing.digest !== hash)
        throw new TaskError("CONFLICT", "Temporary command reused");
      return existing.done;
    }
    const done = this.createTemporaryOwned(input).finally(() =>
      this.temporaryCreations.delete(key),
    );
    this.temporaryCreations.set(key, { digest: hash, done });
    return done;
  }
  private async createTemporaryOwned(input: {
    commandId: string;
    title: string;
    description: string;
  }) {
    this.agents();
    this.options();
    if (!this.settings().root || !this.planner)
      throw new TaskError(
        "CONFIGURATION",
        "Configure project root and planner first",
      );
    const command = text(input.commandId, 200),
      title = text(input.title, 500),
      description = text(input.description, 20000);
    const task = this.ledger.createTask(`temporary-task:${command}`, {
      title,
      description,
    }).value;
    await this.prepareTaskConversation(task.taskId);
    const requestId = `temporary-plan:${command}`;
    if (this.ledger.commandReceipt(`apply-decision:${requestId}`)) {
      this.enqueueDecision(requestId, task.taskId);
      return { taskId: task.taskId, dispatchState: "queued" };
    }
    // Creation remains visible if routing needs clarification or a provider fails.
    // Replaying the creation command always refers to this same Task.
    try {
      const existing = this.ledger.getDecision(requestId);
      const decision = await this.planner.plan(
        (existing?.input as unknown as PlanningInput) ?? {
          requestId,
          taskId: task.taskId,
          title,
          description,
        },
      );
      this.authorize();
      if (decision.routingStatus !== "ready")
        return { taskId: task.taskId, dispatchState: "needs-planning" };
      this.planner.apply(requestId, { deferExecution: true });
      this.enqueueDecision(requestId, task.taskId);
      return { taskId: task.taskId, dispatchState: "queued" };
    } catch {
      return { taskId: task.taskId, dispatchState: "needs-planning" };
    }
  }
  private adhoc(taskId: string): ProjectRow {
    const task = this.ledger.getTask(taskId);
    if (this.taskProject(taskId))
      throw new TaskError("FORBIDDEN", "Use the task's project conversation");
    const row = this.db
      .prepare("SELECT * FROM pr_adhoc WHERE task=?")
      .get(taskId) as unknown as ProjectRow | undefined;
    if (!row)
      throw new TaskError(
        "NOT_FOUND",
        "Temporary task conversation not prepared",
      );
    return {
      ...row,
      taskId,
      title: task.title,
      goal: task.description || task.title,
    };
  }
  async prepareTaskConversation(taskId: string) {
    this.authorize();
    const projectId = this.taskProject(taskId);
    if (projectId) return this.conversation(projectId);
    let job = this.adhocCreations.get(taskId);
    if (!job) {
      job = this.createAdhoc(taskId).finally(() =>
        this.adhocCreations.delete(taskId),
      );
      this.adhocCreations.set(taskId, job);
    }
    return this.readConversation(await job);
  }
  private async createAdhoc(taskId: string) {
    this.agents();
    this.options();
    const task = this.ledger.getTask(taskId);
    if (this.taskProject(taskId))
      throw new TaskError("FORBIDDEN", "Use the task's project conversation");
    if (!this.db.prepare("SELECT id FROM pr_adhoc WHERE task=?").get(taskId)) {
      const root = this.settings().root;
      if (!root)
        throw new TaskError("CONFIGURATION", "Set the project root first");
      // A planner context directory, never registered as a user project or executor workspace.
      const id = `adhoc:${taskId}`,
        cwd = join(root,"temporary-tasks");
      this.db
        .prepare("INSERT INTO pr_adhoc VALUES(?,?,?,?,?,1,'creating')")
        .run(id, taskId, root, cwd, `adhoc-${randomUUID()}`);
    }
    const p = this.adhoc(taskId);
    if (p.state === "ready") return p;
    const shared=p.cwd===join(p.root,"temporary-tasks");
    const metadata=shared ? await temporaryTaskMetadata(await temporaryTaskDirectory(p.root),this.ledger.schedulerIdentity(),taskId,"planner") : p.cwd;
    mkdirSync(metadata, { recursive: true, mode: 0o700 });
    this.exclusiveFile(
      join(metadata, "TOOLS.md"),
      `# 临时任务规划\n\nTask ID: ${taskId}\n${TOOLS.join(", ")}\n仅保留轻量调度上下文。沿用原任务 ID，不创建同名任务。纯调度端不得执行工作负载。\n`,
    );
    if (
      !(await (
        this.ctx.get("sessionPersistence") as Context["sessionPersistence"]
      ).stat(SessionId(p.session)))
    ) {
      const handle = await this.agents().create({
        sessionId: SessionId(p.session),
        meta: { cwd: p.cwd },
        agentOptions: this.options(),
      });
      try {
        await (this.ctx.get("sessions") as Context["sessions"]).flush(
          handle.agent.session,
        );
      } finally {
        await handle.dispose();
      }
    }
    this.db
      .prepare("INSERT OR IGNORE INTO pr_sessions VALUES(?,?,?,?,?)")
      .run(p.session, p.id, 1, "", now());
    if(shared) {
      const registry=this.ctx.get("workspaceRegistry");
      if(registry){const workspace=await registry.create(p.cwd,"temporary-tasks");await workspace.attachSession(SessionId(p.session));}
    }
    this.db
      .prepare("UPDATE pr_adhoc SET state='ready' WHERE task=?")
      .run(taskId);
    return this.adhoc(taskId);
  }
  taskForSession(session: string): string | undefined {
    return (
      this.db
        .prepare(
          "SELECT a.task FROM pr_sessions s JOIN pr_adhoc a ON a.id=s.owner WHERE s.session=?",
        )
        .get(session) as { task: string } | undefined
    )?.task;
  }
  async taskConversation(taskId: string) {
    return this.prepareTaskConversation(taskId);
  }
  taskConversationForRead(taskId:string) { this.authorize(); return this.adhoc(taskId); }
  sendTask(input: { taskId: string; commandId: string; text: string } & ProjectTurnContent) {
    this.authorize();
    this.agents();
    return this.sendOwned(
      this.adhoc(input.taskId),
      input.commandId,
      input.text,
      input,
    );
  }
  projectForSession(session: string): string | undefined {
    return (
      this.db
        .prepare(
          "SELECT s.owner FROM pr_sessions s JOIN pr_projects p ON p.id=s.owner WHERE s.session=?",
        )
        .get(session) as { owner: string } | undefined
    )?.owner;
  }
  assertExecutionCoordinatorTask(session: string, cwd: string, taskId: string, projectId?: string) {
    this.authorize();
    const location = this.nativeSession(session);
    if (location && location.nodeId !== this.ledger.nodeId) throw new TaskError("FORBIDDEN", "Coordinator belongs to another native owner");
    const managedProject = this.projectForSession(session);
    const managedTask = this.taskForSession(session);
    if (managedTask) {
      const source = this.adhoc(managedTask);
      if (source.session !== session || source.cwd !== cwd || source.state !== "ready") throw new TaskError("FORBIDDEN", "Only the current task coordinator may inspect execution");
      let task = this.ledger.getTask(taskId);
      const visited = new Set<string>();
      while (task.taskId !== managedTask) {
        if (!task.parentTaskId || visited.has(task.taskId) || visited.size >= 32) throw new TaskError("FORBIDDEN", "Task is outside this coordinator's task tree");
        visited.add(task.taskId);
        task = this.ledger.getTask(task.parentTaskId);
      }
      return;
    }
    const selected = managedProject ?? projectId;
    if (!selected || !this.projectTaskIds(selected).includes(taskId)) throw new TaskError("FORBIDDEN", "Task is outside this coordinator's project");
    if (managedProject) {
      const source = this.project(managedProject);
      if (source.session !== session || source.cwd !== cwd || source.state !== "ready") throw new TaskError("FORBIDDEN", "Only the current project coordinator may inspect execution");
    } else {
      const binding = this.db.prepare("SELECT project,cwd FROM dispatcher_projects WHERE node=? AND session=?").get(this.ledger.nodeId, session);
      if (binding?.project !== selected || binding.cwd !== cwd) throw new TaskError("FORBIDDEN", "Coordinator project binding changed");
    }
  }
  async retryManagedTask(agent: Agent, input: {
    commandId: string; taskId: string; expectedActionVersion: string;
    nodeId?: string; executionModel?: ExecutionModelChoice; expectedExecutionMs?: number;
  }, signal: AbortSignal) {
    const turn = agent.session.snapshotEvents().findLast(event => event.type === "turn/start");
    const authorize = () => {
      signal.throwIfAborted();
      this.assertExecutionCoordinatorTask(String(agent.id), agent.session.header.cwd ?? "", input.taskId);
      if (this.ctx.get("sandboxPolicy")?.resolve({session: agent.session}).mode === "read-only")
        throw new TaskError("FORBIDDEN", "Read-only requests cannot retry execution");
      const events = agent.session.snapshotEvents();
      if (!turn || events.findLast(event => event.type === "turn/start")?.seq !== turn.seq ||
          events.some(event => event.type === "turn/end" && event.data.turn === turn.data.turn) ||
          !events.some(event => event.seq > turn.seq && event.type === "user/message" && event.data.source.kind === "user"))
        throw new TaskError("FORBIDDEN", "Managed retry requires a current user-requested coordinator turn; scheduled checks cannot authorize reruns");
    };
    authorize();
    return this.retryTask({
      ...input, commandId: `pm-${digest({session: String(agent.id), commandId: input.commandId})}`,
      expectedVersion: input.expectedActionVersion,
      retryRouting: {nodeId: input.nodeId, executionModel: input.executionModel},
      retryActor: `agent:${agent.id}`,
    }, authorize, signal);
  }
  /** Final deterministic ownership check before dispatch, including attach decisions. */
  assertDecisionScope(session: string, requestId: string) {
    const managedProjectId = this.projectForSession(session);
    const projectId = managedProjectId ?? this.ledger.dispatchProjectId();
    const input = this.ledger.getDecision(requestId)?.input as unknown as
      | PlanningInput
      | undefined;
    if (projectId !== input?.projectId && (projectId || input?.projectId))
      throw new TaskError("FORBIDDEN", "Decision belongs to another project");
    const taskId = this.taskForSession(session);
    if (taskId !== input?.taskId && (taskId || (!projectId && input?.taskId)))
      throw new TaskError(
        "FORBIDDEN",
        "Decision belongs to another temporary task",
      );
    if (managedProjectId || taskId) {
      const turn = this.db
        .prepare(
          "SELECT command FROM pr_turns WHERE session=? AND state='running'",
        )
        .get(session) as { command: string } | undefined;
      if (!turn || requestId !== `project-message:${turn.command}`)
        throw new TaskError("FORBIDDEN", "Use the current message request ID");
    }
    if (projectId || taskId) {
      const proposal = this.ledger.getDecision(requestId)?.proposal as
        | { attachTaskId?: string }
        | undefined;
      if (
        proposal?.attachTaskId &&
        !(taskId
          ? proposal.attachTaskId === taskId
          : managedProjectId
            ? this.projectTaskIds(managedProjectId).includes(proposal.attachTaskId)
            : this.ledger.projectForTask(proposal.attachTaskId) === projectId)
      )
        throw new TaskError(
          "FORBIDDEN",
          "Cannot attach a task from another project",
        );
    }
  }
  assertProposalScope(
    session: string,
    input: {
      requestId: string;
      route?: unknown;
      workspaceId?: unknown;
      provider?: unknown;
      model?: unknown;
      reasoningEffort?: unknown;
    },
  ) {
    if (!this.projectForSession(session) && !this.taskForSession(session))
      return;
    const turn = this.db
      .prepare(
        "SELECT command FROM pr_turns WHERE session=? AND state='running'",
      )
      .get(session) as { command: string } | undefined;
    if (!turn || input.requestId !== `project-message:${turn.command}`)
      throw new TaskError("FORBIDDEN", "Use the current message request ID");
    if (
      input.workspaceId ||
      input.provider ||
      input.model ||
      input.reasoningEffort
    )
      throw new TaskError(
        "FORBIDDEN",
        "Project dispatch uses its authorized workspace and executor catalog",
      );
  }
  linkTask(session: string, taskId: string) {
    const id = this.projectForSession(session);
    if (id)
      this.workbench.manage(`pr:${id}:task:${taskId}`, "link_backlog_task", {
        backlogId: `pr:${id}`,
        taskId,
      });
  }
  enqueueDecision(decisionId: string, taskId: string) {
    this.authorize();
    const record = this.ledger.getDecision(decisionId);
    const input = record?.input as unknown as PlanningInput | undefined;
    const proposal = record?.proposal as unknown as {
      modelRoute?: {
        executorId: string;
        provider: string;
        model: string;
        reasoningEffort?: string;
        backend?: string;
        workspaceId?: string;
      };
      fallbackRoutes?: {
        executorId: string;
        provider: string;
        model: string;
        reasoningEffort?: string;
        backend?: string;
        workspaceId?: string;
      }[];
    };
    const applied = this.ledger.commandReceipt(`apply-decision:${decisionId}`)
      ?.value as { taskId?: string; deferred?: boolean } | undefined;
    if (
      (!input?.projectId && input?.taskId !== taskId) ||
      applied?.taskId !== taskId ||
      !applied.deferred
    )
      return;
    const prior = this.db
      .prepare("SELECT decision FROM pr_dispatch WHERE task=?")
      .get(taskId) as { decision: string } | undefined;
    if (prior && prior.decision !== decisionId) {
      const order = (id: string) =>
        Number(
          this.db
            .prepare(
              "SELECT rowid FROM entities WHERE kind='decision' AND id=?",
            )
            .get(id)?.rowid ?? 0,
        );
      // Replanning pending work replaces its recommendation, but startup
      // reconciliation of an older receipt must never restore an older route.
      if (order(decisionId) <= order(prior.decision)) return;
    }
    const candidates = [
      ...(proposal.modelRoute ? [proposal.modelRoute] : []),
      ...(proposal.fallbackRoutes ?? []),
    ].map((r) => ({
      nodeId: r.executorId,
      provider: r.provider,
      model: r.model,
      ...(r.backend?{backend:r.backend}:{}),
      ...(r.workspaceId?{workspaceId:r.workspaceId}:{}),
      ...(r.reasoningEffort ? { reasoningEffort: r.reasoningEffort } : {}),
      requiredCapabilities: [],
      ...(input.route && r === proposal.modelRoute ? input.route : {}),
      ...(input.workspaceId ? {workspaceId:input.workspaceId} : {}),
    }));
    this.db
      .prepare(
        `INSERT INTO pr_dispatch VALUES(?,?,?,'inbox',NULL,0,'[]',?)
         ON CONFLICT(task) DO UPDATE SET decision=excluded.decision,candidates=excluded.candidates,state='inbox',run=NULL,attempted='[]',updated=excluded.updated
         WHERE pr_dispatch.decision<>excluded.decision`,
      )
      .run(taskId, decisionId, canonical(candidates), now());
    this.tick();
  }
  /** Persisted inbox admission; only pre-claim unavailability may move to the next candidate. */
  tick() {
    if (!this.accepting) return;
    this.ledger.demandReads.ensureFacts();
    this.resumeConversationQueue();
    if(this.planner)for(const run of this.ledger.resultRetryCandidates()){
      if(!run.resultValidationFailure||this.resultRetries.has(run.runId))continue;
      const info=this.ledger.resultRetryInfo(run.runId);
      if(!info.eligible)continue;
      const view=this.ledger.taskActionState(run.taskId);
      if(!view.canRetry)continue;
      const feedback=`报告校验失败，自动重试 ${info.count+1}/${info.limit}。沿用原任务会话和已有成果，结合原上下文判断需要修正报告还是补做任务。无需重复提供已有成果。\n校验错误：${run.resultValidationFailure.code}\n${run.resultValidationFailure.issues.map(x=>'- '+x).join('\n')}`;
      const job=this.retryTask({commandId:`auto-result:${run.runId}`,taskId:run.taskId,expectedVersion:view.version,retryPrompt:feedback,automaticResultRetry:true}).catch(()=>undefined).finally(()=>this.resultRetries.delete(run.runId));
      this.resultRetries.set(run.runId,job);
    }
    // Task requeue is the durable source of truth. Repair the dispatch view even
    // if the host stopped between the operator command and queue admission.
    for (const pending of this.db
      .prepare(
        "SELECT task FROM pr_dispatch WHERE state<>'inbox' AND task IN (SELECT id FROM entities WHERE kind='task' AND state='inbox')",
      )
      .all()) {
      if (!this.db.prepare("SELECT 1 FROM demand_entity_facts WHERE kind='run' AND task_id=? AND state IN ('queued','running','uncertain') LIMIT 1").get(String(pending.task)))
        this.db
          .prepare(
            "UPDATE pr_dispatch SET state='inbox',run=NULL,attempted='[]',updated=? WHERE task=?",
          )
          .run(now(), String(pending.task));
    }
    const rows = this.db
      .prepare(
        "SELECT * FROM pr_dispatch WHERE state IN ('inbox','assigned') ORDER BY rowid",
      )
      .all() as unknown as {
      task: string;
      decision: string;
      candidates: string;
      state: string;
      run: string | null;
      generation: number;
      attempted: string;
      updated: string;
    }[];
    for (const row of rows) {
      const task = this.ledger.demandReads.fact('task',row.task);
      if (!task) continue;
      if (row.state === "assigned" && row.run) {
        const run = this.ledger.demandReads.fact('run',row.run);
        if(!run)continue;
        if(run.workflowInvocation)continue;
        if (run.state === "queued") {
          const health = this.ledger
            .nodeStatuses()
            .find((n) => n.nodeId === run.route?.nodeId);
          if (
            health?.state !== "online" &&
            Date.now() - Date.parse(row.updated) > 15000 &&
            !run.currentAttemptId &&
            !this.db.prepare("SELECT 1 FROM demand_entity_facts WHERE kind='attempt' AND run_id=? LIMIT 1").get(run.runId)
          ) {
            try {
              this.ledger.returnUnclaimedToInbox(`pr:unclaimed:${run.runId}`, {
                taskId: row.task,
                runId: run.runId,
              });
            } catch {
              continue;
            }
            this.db
              .prepare(
                "UPDATE pr_dispatch SET state='inbox',run=NULL,updated=? WHERE task=?",
              )
              .run(now(), row.task);
          } else continue;
        } else if (run.state === "cancelled" && task.state === "inbox") {
          this.db
            .prepare(
              "UPDATE pr_dispatch SET state='inbox',run=NULL,updated=? WHERE task=?",
            )
            .run(now(), row.task);
        } else {
          this.db
            .prepare("UPDATE pr_dispatch SET state=?,updated=? WHERE task=?")
            .run(
              run.state === "running" ? "executing" : "settled",
              now(),
              row.task,
            );
          continue;
        }
        this.ledger.demandReads.ensureFacts();
      }
      const active = this.db.prepare("SELECT id runId FROM demand_entity_facts WHERE kind='run' AND task_id=? AND state IN ('queued','running','uncertain') ORDER BY seq LIMIT 1").get(row.task);
      if (active) {
        this.db
          .prepare(
            "UPDATE pr_dispatch SET state='assigned',run=?,updated=? WHERE task=?",
          )
          .run(String(active.runId), now(), row.task);
        continue;
      }
      if (
        ["cancelled", "archived", "completed", "failed"].includes(
          this.ledger.getTask(row.task).state,
        )
      ) {
        this.db
          .prepare("UPDATE pr_dispatch SET state='stopped' WHERE task=?")
          .run(row.task);
        continue;
      }
      const checks: { nodeId: string; reason: string }[] = [];
      for (const route of JSON.parse(row.candidates) as ExecutionRoute[]) {
        try {
          this.ledger.validateRoute(route);
        } catch {
          checks.push({ nodeId: route.nodeId, reason: "ineligible" });
          continue;
        }
        const health = this.ledger
          .nodeStatuses()
          .find((n) => n.nodeId === route.nodeId);
        if (health?.state !== "online") {
          checks.push({ nodeId: route.nodeId, reason: "offline" });
          continue;
        }
        const reservations = Number(this.db.prepare("SELECT COUNT(*) n FROM demand_entity_facts WHERE kind='run' AND node_id=? AND state='queued' AND COALESCE(json_extract(data,'$.historyOnly'),0)=0 AND COALESCE(json_extract(data,'$.observationOnly'),0)=0").get(route.nodeId)?.n??0);
        if (
          (health.availableSlots ?? 1) - reservations <= 0 ||
          (health.activeExecutions ?? health.activeClaims) >=
            (health.maxConcurrent ?? 1)
        ) {
          checks.push({ nodeId: route.nodeId, reason: "busy" });
          continue;
        }
        try {
          // Reserve the idempotency generation before creating the Run. A host
          // crash between ledger commit and dispatch bookkeeping must not reuse
          // the old command after an unclaimed Run returns to the inbox.
          const { generation } = this.db
            .prepare(
              "UPDATE pr_dispatch SET generation=generation+1 WHERE task=? RETURNING generation",
            )
            .get(row.task) as { generation: number };
          const decisionInput = this.ledger.getDecision(row.decision)?.input as unknown as PlanningInput | undefined;
          const applied = this.ledger.commandReceipt(`apply-decision:${row.decision}`)?.value as { reportId?: string } | undefined;
          // Bind feedback to every Run created for this dispatch, including an
          // unclaimed Run returned to the queue; never consume it globally.
          const contextNotes = decisionInput?.retryPrompt && applied?.reportId ? [applied.reportId] : [];
          const previous=decisionInput?.retrySourceRunId?this.ledger.getRun(decisionInput.retrySourceRunId):undefined;
          const priorConfig=previous?.configuration&&typeof previous.configuration==="object"&&!Array.isArray(previous.configuration)?previous.configuration:{};
          const retryConfig=previous?{...priorConfig,taskRetry:{sourceRunId:previous.runId,automatic:!!decisionInput?.automaticResultRetry,count:decisionInput?.automaticResultRetry?this.ledger.resultRetryInfo(previous.runId).count+1:0}}:{};
          const run = this.ledger.createRun(
            `pr:dispatch:${row.task}:${generation}`,
            {
              taskId: row.task,
              route,
              ...(decisionInput?.expectedExecutionMs!==undefined?{expectedExecutionMs:decisionInput.expectedExecutionMs}:{}),
              configuration: { ...retryConfig, decisionId: row.decision, reporting: "summary" },
              ...(previous?.parentRunId?{parentRunId:previous.parentRunId}:{}),
              ...(contextNotes.length ? { contextNotes } : {}),
            },
          ).value;
          checks.push({ nodeId: route.nodeId, reason: "assigned" });
          this.db
            .prepare(
              "UPDATE pr_dispatch SET state='assigned',run=?,generation=?,attempted=?,updated=? WHERE task=?",
            )
            .run(run.runId, generation, canonical(checks), now(), row.task);
          break;
        } catch {
          checks.push({ nodeId: route.nodeId, reason: "rejected" });
        }
      }
      const current = this.db
        .prepare("SELECT state FROM pr_dispatch WHERE task=?")
        .get(row.task) as { state: string };
      if (current.state === "inbox" && canonical(checks) !== row.attempted)
        this.db
          .prepare("UPDATE pr_dispatch SET attempted=?,updated=? WHERE task=?")
          .run(canonical(checks), now(), row.task);
    }
  }
  private projectTaskIds(id:string) {
    return this.db.prepare('SELECT l.task_id FROM wb_backlog_tasks l JOIN wb_backlogs b ON b.backlog_id=l.backlog_id WHERE b.project_id=? ORDER BY l.rowid').all(id).map(row=>String(row.task_id));
  }
  private latestTaskRun(taskId:string) {
    this.ledger.demandReads.ensureFacts();
    const row=this.db.prepare("SELECT id FROM demand_entity_facts WHERE kind='run' AND task_id=? ORDER BY seq DESC LIMIT 1").get(taskId);
    return row?this.ledger.getRun(String(row.id)):undefined;
  }
  send(input: { projectId: string; commandId: string; text: string } & ProjectTurnContent) {
    this.authorize();
    this.agents();
    return this.sendOwned(
      this.project(input.projectId),
      input.commandId,
      input.text,
      input,
    );
  }
  private sendOwned(p: ProjectRow, commandId: string, contents: string, rich: ProjectTurnContent = {}) {
    if (this.nativeSession(p.session)) throw new TaskError("FORBIDDEN", "Use the native owner conversation for this project session");
    const content = rich.content === undefined ? undefined : queuedContent.parse(rich.content);
    const selection = rich.selection === undefined ? undefined : queuedSelection.parse(rich.selection);
    const permission = rich.permission === undefined ? undefined : stewardPermission.parse(rich.permission);
    const message = content && contents.trim().length === 0 ? "" : text(contents, 20000),
      command = text(commandId, 200);
    if (!selection) this.options(p.id);
    if (p.state !== "ready")
      throw new TaskError("CONFLICT", "Project is not ready");
    const hash = digest(
      { ...(p.taskId
        ? { taskId: p.taskId, text: message }
        : { projectId: p.id, text: message }),
        ...(content === undefined ? {} : { content }), ...(selection === undefined ? {} : { selection }), ...(permission === undefined ? {} : { permission }) },
    );
    const existing = this.db
      .prepare("SELECT * FROM pr_turns WHERE command=?")
      .get(command) as unknown as TurnRow | undefined;
    if (existing) {
      if (existing.digest !== hash)
        throw new TaskError("CONFLICT", "Message command reused");
      return { commandId: command, state: existing.state };
    }
    this.db
      .prepare("INSERT INTO pr_turns(command,digest,owner,session,text,state,error,created,native_admission,content,selection,permission) VALUES(?,?,?,?,?,?,NULL,?,'not-started',?,?,?)")
      .run(command, hash, p.id, p.session, message, "queued", now(), content === undefined ? null : canonical(content), selection === undefined ? null : canonical(selection), permission === undefined ? null : canonical(permission));
    this.drainConversation(p);
    return { commandId: command, state: "queued" };
  }
  resumeConversationQueue() {
    if (!this.accepting) return;
    for (const row of this.db.prepare(`SELECT t.owner FROM pr_turns t JOIN (
      SELECT id,session,state FROM pr_projects UNION ALL SELECT id,session,state FROM pr_adhoc
      ) p ON p.id=t.owner WHERE t.state='queued' AND p.state='ready'
      AND (t.session<>p.session OR NOT EXISTS(SELECT 1 FROM pr_turns active WHERE active.owner=p.id AND active.session=p.session AND active.state IN ('running','interrupted')))
      GROUP BY t.owner ORDER BY MIN(t.rowid) LIMIT 64`).all()) {
      const owner = String(row.owner), adhoc = this.db.prepare("SELECT task FROM pr_adhoc WHERE id=?").get(owner);
      let p: ProjectRow;
      try { p = adhoc ? this.adhoc(String(adhoc.task)) : this.project(owner); }
      catch { continue; }
      this.drainConversation(p);
    }
  }
  private drainConversation(p: ProjectRow) {
    this.db.prepare("UPDATE pr_turns SET state='interrupted',error='OLD_GENERATION' WHERE owner=? AND session<>? AND state='queued'").run(p.id, p.session);
    if (p.state !== "ready" || this.nativeSession(p.session) || [...this.jobs.values()].some(job => job.owner === p.id && job.session === p.session) || this.db.prepare("SELECT 1 FROM pr_turns WHERE owner=? AND session=? AND state IN ('running','interrupted') LIMIT 1").get(p.id, p.session)) return;
    const agents = this.ctx.get("agents"), live = agents?.get(SessionId(p.session));
    if (!agents || live && (live.status !== "idle" || live.inbox.nextTurn.length || live.inbox.nextStep.length)) return;
    const row = this.db.prepare("SELECT command,text,content,selection,permission FROM pr_turns WHERE owner=? AND session=? AND state='queued' ORDER BY rowid LIMIT 1").get(p.id, p.session);
    if (!row) return;
    let agentOptions: ReturnType<ProjectRuntime["options"]>;
    const selection = row.selection === null ? undefined : queuedSelection.parse(JSON.parse(String(row.selection)));
    const content = row.content === null ? undefined : queuedContent.parse(JSON.parse(String(row.content)));
    const permission = row.permission === null ? undefined : stewardPermission.parse(JSON.parse(String(row.permission)));
    try { agentOptions = selection ? { provider: selection.provider, model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(selection.reasoningEffort) }) } : this.options(p.id); }
    catch { return; }
    if (!this.ctx.get("llm")?.listProviders().some(provider => provider.id === agentOptions.provider)) return;
    const command = String(row.command), message = String(row.text);
    const admitted = this.db.prepare("UPDATE pr_turns SET state='running' WHERE command=? AND state='queued' AND NOT EXISTS(SELECT 1 FROM pr_turns WHERE owner=? AND session=? AND state IN ('running','interrupted'))").run(command, p.id, p.session);
    if (!admitted.changes) return;
    const abort = new AbortController();
    const done = this.respond(p, command, message, abort.signal, agentOptions, { content, selection, permission })
      .catch(() => {
        this.db
          .prepare(
            "UPDATE pr_turns SET state='interrupted',error='CONVERSATION_FAILED' WHERE command=? AND state='running'",
          )
          .run(command);
      })
      .finally(() => { this.jobs.delete(command); this.resumeConversationQueue(); });
    this.jobs.set(command, { done, abort, owner: p.id, session: p.session });
  }
  confirmConversationCompletion(commandId: string, sessionId: string) {
    this.db.prepare("UPDATE pr_turns SET state='completed',error=NULL,native_admission='confirmed' WHERE command=? AND session=? AND state='interrupted'").run(commandId, sessionId);
  }
  releaseConversationWait(commandId: string, sessionId: string) {
    const live = this.ctx.get("agents")?.get(SessionId(sessionId));
    if (live && (live.status !== "idle" || live.inbox.nextTurn.length || live.inbox.nextStep.length) || this.db.prepare("SELECT 1 FROM pr_turns WHERE session=? AND state='running'").get(sessionId))
      throw new TaskError("BUSY", "The managed project turn is still active");
    this.db.prepare("UPDATE pr_turns SET state='failed',error='WAIT_ENDED_OUTCOME_UNCONFIRMED' WHERE command=? AND session=? AND state='interrupted'").run(commandId, sessionId);
  }
  private async respond(
    p: ProjectRow,
    command: string,
    message: string,
    signal: AbortSignal,
    agentOptions: ReturnType<ProjectRuntime["options"]>,
    rich: ProjectTurnContent = {},
  ) {
    let terminalError = false;
    let agent: Agent | undefined;
    let binding: ReturnType<Context["plugin"]> | undefined;
    let nativeAdmitted = false;
    let unpin: (() => void) | undefined;
    let handle: Awaited<ReturnType<Context["agents"]["resume"]>> | undefined;
    const timeout = AbortSignal.timeout(120000),
      combined = AbortSignal.any([signal, timeout]);
    try {
      const selection = rich.selection;
      if (selection) {
        const llm = this.ctx.get("llm");
        if (!llm || !(await llm.listModels(selection.provider)).some(model => model.id === selection.model))
          throw new TaskError("CONFIGURATION", "The queued conversation model is unavailable");
        await llm.resolveCallConfig({ provider: selection.provider, model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(selection.reasoningEffort) }) }, combined);
      }
      const summary = (
        this.db
          .prepare("SELECT summary FROM pr_sessions WHERE session=?")
          .get(p.session) as { summary: string }
      ).summary;
      const related = this.coordinatorCheckpoint(p);
      const tools = p.taskId ? TOOLS.filter(name => name !== "task_session_message") : TOOLS;
      const setup = async (agentCtx: Context, agent: Agent) => {
          await useScopedNativeTools(agent);
          if (this.ctx.get("taskSystem")?.steward.store.hasSession(p.session, this.nodeId))
            initializeTaskSessionTitle(agent.session, `管家 · ${p.title}`);
          agentCtx.on("agent/error", () => {
            terminalError = true;
          });
          let steps = 0;
          agentCtx.on("agent/pre-step", async (_payload, next) => {
            if (++steps > 12)
              throw new TaskError("LIMIT", "Project turn step limit");
            return await next();
          });
          agentCtx.tools.restrict({ allow: [...tools, ...(agentCtx.tools.get("read", agent) ? ["read"] : [])] });
          agentCtx.tools.guard((exec) =>
            exec.agent === agent && (tools.includes(exec.name) || exec.name === "read" && this.ctx.get("taskSystem")?.steward.canReadAttachmentFile(p.session, exec.arguments))
              ? undefined
              : "Project dispatch tools only",
          );
          agentCtx.systemPrompt.section({
            name: "project-runtime",
            order: 99,
            interpolate: false,
            text: () =>
              `${p.taskId ? `你负责临时任务 ${p.taskId} 的规划。所有执行规划必须沿用此 Task ID，不创建新任务；结果不确定时先核实；只有明确授权重新执行后才使用重试，不得把补问结果当成重跑授权。` : ""}你负责「${p.title}」的统筹。对于结果不确定的执行，先用 task_execution_status(action=inspect,taskId,runId) 读取正式运行与原生证据；只有 canReconcile=true 时，沿用返回的 evidenceVersion/actionVersion 调用 action=reconcile、expectedEvidenceVersion、expectedActionVersion 和稳定 commandId 据证结算。证据不足保持未知，不发送追问冒充对账、不重派。目标：${p.goal.slice(0,4000)}\n${summary}\n已有任务：${JSON.stringify(related)}\n工作区：${p.cwd}，仅存项目上下文。你可以调用 ${tools.join(", ")} 调度其他执行端。用户授权创建的任务优先交给适合的在线闲置执行端；没有在线执行端时，选择注册的合适执行端排队等待上线。纯调度端不得接单或自行完成工作负载。执行端自己选择其授权工作区，不要把调度端目录设为执行约束。特定设备、操作系统、文件位置或能力要求由你先用 task_nodes 核对并明确 nodeId 或 route；只有授权池内任意执行端都适合时才省略 nodeId，由宿主按就绪和容量分配。执行模型沿用节点默认，用户明确指定时传 executionModel。任务先登记，再按推荐的执行端顺序尝试。都不在线、忙碌或不可接单时保留 inbox，宿主会在执行端上线后自动派发。已经开始或结果不确定的任务不重复派发；先检查相关任务状态。具备可信原生证据时可通过 task_execution_status 自行核实并据证结算，证据不足说明具体缺口；不能用普通聊天回复冒充执行证据。只有重新执行仍需用户明确授权，核实不会隐式重派。用户明确要求重试已结束任务时，沿用原Task ID，先task_query取得当前actionVersion，再task_dispatch(taskId, retry=true, expectedActionVersion, 稳定commandId, 可选nodeId/executionModel)，不传title/description/workspaceId/configuration，不创建重复任务。省略executionModel使用本次选定节点当前默认，不自动沿用旧失败模型。没有 result 报告仅表示调度账本未收到完成证据，不得断言执行端没有完成。若用户要求不重跑、只通信、询问现状或补传回执，不得 task_dispatch，也不得把重新派发描述为唯一取回结果的方法。${p.taskId ? "本临时任务规划会话不提供原会话通信工具；普通问询不得通过 task_dispatch 重跑任务。" : "用户只问现状、反馈或补传材料时，用 task_session_message 的 targets 读取已有任务原会话绑定，send 以稳定 commandId 向明确 nodeId/sessionId 排队，再用 status 按实际返回的 messageId 查询回复。不得为普通消息 task_dispatch 或创建重复任务。排队不是已送达，普通回复不改变 Task/Run 结果，uncertain 不得自动重发；多个原会话不明确时先澄清。"}只有用户明确授权执行规划时，才使用 commandId="project-message:${command}"，直接调用 task_dispatch（commandId 使用该 ID）登记 Task 和持久候选顺序；只有执行端能接单时才创建 Run。不要重复派发。task_dispatch 派发时按任务给出合理的 expectedExecutionMs（整数毫秒，最多30天），它只从实际执行开始计时并在到期时向原调度会话提醒，不终止或重跑任务。遗漏时表示未设置预计执行上界。正常等待已关联的子任务期间不要另设周期问询；真实故障仍需处理。只调用一次 task_dispatch。提交后简短回复已排队或派发，完成与否必须依据真实报告或账本中用户的人工确认；补交内容会更新执行报告展示，不改写历史 Run 结果。向用户汇报时先用简短人话说明具体发生了什么、是否已有可读工作文件、还缺什么或需用户决定什么。不要默认堆放错误码、内部状态字段、长ID或原始工具JSON；用户追问技术原因时再依据原记录提供细节。只有确有可访问的结果或文件时才说“查看报告”，并区分正式结果、进度记录与未正式提交的工作稿；文件存在不等于任务成功或用户已验收。汇报职责由本PM承担，不要求管家读取或汇总整个执行上下文。若为普通交流或澄清可直接回复。`,
          });
      };
      const live = this.agents().get(SessionId(p.session));
      if (live) {
        agent = live;
        if (live.session.header.cwd !== p.cwd) throw new TaskError("FORBIDDEN", "Coordinator workspace changed");
        await live.runMaintenance(async () => {
          combined.throwIfAborted();
          if (live.inbox.nextTurn.length || live.inbox.nextStep.length) throw new TaskError("BUSY", "Coordinator has pending native input");
          binding = live.ctx.plugin({ name: "managed-project-turn", inject: ["tools", "systemPrompt"], apply: scope => setup(scope, live) });
          await binding;
        });
      } else {
        handle = await this.agents().resume({ resumeSessionId: SessionId(p.session), agentOptions, signal: combined, setup });
        agent = handle.agent;
      }
      const cancel = () =>
        agent?.cancel({ kind: "hook", reason: "Project turn stopped" });
      combined.addEventListener("abort", cancel, { once: true });
      if (selection) unpin = pinStewardTurnSelection(agent, command, selection);
      if (rich.permission) {
        const permissions = this.ctx.get("taskSystem")?.steward.permissions;
        if (!permissions) throw new TaskError("UNAVAILABLE", "Request permission service is unavailable");
        permissions.arm(agent, command, rich.permission);
      }
      nativeAdmitted = true;
      this.db.prepare("UPDATE pr_turns SET native_admission='started' WHERE command=? AND state='running'").run(command);
      agent.followup(
        createUserMessage({
          source: { kind: "user", rpcId: command },
          content: rich.content ?? [{ type: "text", text: message }],
        }),
      );
      try {
        await agent.whenIdle();
      } finally {
        combined.removeEventListener("abort", cancel);
      }
      combined.throwIfAborted();
      if (terminalError)
        throw new TaskError(
          "CONVERSATION_FAILED",
          "Native conversation failed",
        );
      await (this.ctx.get("sessions") as Context["sessions"]).flush(
        agent.session,
      );
      this.db
        .prepare(
          "UPDATE pr_turns SET state='completed',error=NULL,native_admission='confirmed' WHERE command=?",
        )
        .run(command);
    } catch (error) {
      this.db
        .prepare("UPDATE pr_turns SET state=?,error=? WHERE command=?")
        .run(
          nativeAdmitted ? "interrupted" : "failed",
          signal.aborted
            ? "HOST_STOPPED"
            : timeout.aborted
              ? "TIMEOUT"
              : "CONVERSATION_FAILED",
          command,
        );
    } finally {
      unpin?.();
      if (agent) {
        try {
          await (this.ctx.get("sessions") as Context["sessions"]).flush(
            agent.session,
          );
        } finally {
          await binding?.dispose();
          await handle?.dispose();
        }
      }
    }
  }
  async conversation(projectId: string) {
    return this.readConversation(this.project(projectId));
  }
  sendExecutorMessage(input: {
    projectId?: string;
    taskId: string;
    nodeId: string;
    sessionId: string;
    commandId: string;
    text: string;
  }) {
    this.authorize();
    if (
      input.projectId &&
      !this.projectTaskIds(input.projectId).includes(input.taskId)
    )
      throw new TaskError("FORBIDDEN", "Task does not belong to this project");
    return this.ledger.queueSessionMessage(input.commandId, {
      taskId: input.taskId,
      nodeId: input.nodeId,
      sessionId: input.sessionId,
      text: input.text,
    });
  }
  private executorConversationFor(p: ProjectRow) {
    const messages: { id: string; role: string; text: string; time?: string; executor: string; sessionId: string; state: string }[] = [];
    const tasks = p.taskId ? [p.taskId] : this.projectTaskIds(p.id);
    const executorTargets = tasks.flatMap((taskId) =>
      this.ledger
        .sessionMessageTargets(taskId)
        .map((s) => ({ ...s, title: this.ledger.getTask(taskId).title })),
    );
    for (const taskId of tasks)
      for (const m of this.ledger.sessionMessages(taskId)) {
        messages.push({
          id: `direct:${m.messageId}`,
          role: "user",
          text: m.text,
          time: m.createdAt,
          executor: m.nodeId,
          sessionId: m.sessionId,
          state: m.state,
        });
        if (m.reply)
          messages.push({
            id: `direct-reply:${m.messageId}`,
            role: "assistant",
            text: m.reply,
            time: m.updatedAt,
            executor: m.nodeId,
            sessionId: m.sessionId,
            state: m.state,
          });
      }
    return { messages, executorTargets };
  }
  executorConversationMetadata(projectId: string) {
    this.authorize();
    const original = this.executorConversationFor(this.project(projectId));
    const result = { messages: original.messages.slice(-200), executorTargets: original.executorTargets.slice(-64), messagesTruncated: original.messages.length > 200, executorTargetsTruncated: original.executorTargets.length > 64 };
    while (Buffer.byteLength(JSON.stringify(result)) > 48 * 1024) {
      if (result.messages.length) { result.messages.shift(); result.messagesTruncated = true; }
      else if (result.executorTargets.length) { result.executorTargets.shift(); result.executorTargetsTruncated = true; }
      else break;
    }
    return result;
  }
  private async readConversation(p: ProjectRow) {
    const handle = await (
      this.ctx.get("sessionPersistence") as Context["sessionPersistence"]
    ).open(SessionId(p.session), "read");
    let messages: {
      role: string;
      text: string;
      id: string;
      time?: string;
      executor?: string;
      sessionId?: string;
      state?: string;
    }[] = [];
    try {
      const { events } = await handle.read();
      const projection = foldSurface(events);
      messages = projection.nodes
        .flatMap((seq) => {
          const event = events[seq];
          const message =
            event && deriveEventMessage(event, projection.projectedMessages);
          if (
            !message ||
            String(message.source.kind) === "runtime-context" ||
            !["user", "assistant"].includes(message.role)
          )
            return [];
          const body = message.content
            .filter((c) => c.type === "text")
            .map((c) => (c.type === "text" ? c.text : ""))
            .join("\n");
          return body
            ? [
                {
                  role: message.role,
                  text: body,
                  id: message.id,
                  time: new Date(event!.time).toISOString(),
                },
              ]
            : [];
        })
        .slice(-200);
    } finally {
      await handle.close();
    }
    const { executorTargets, messages: directMessages } = this.executorConversationFor(p);
    messages.push(...directMessages);
    messages.sort((a, b) => (a.time ?? "").localeCompare(b.time ?? ""));
    return {
      executorTargets,
      projectId: p.taskId ? null : p.id,
      taskId: p.taskId ?? null,
      conversationModel: {
        ...this.modelSelection(p.id),
        effective: this.modelSelection(p.id).selection ?? this.agentOptions,
      },
      workspace: p.cwd,
      sessionId: p.session,
      generation: p.generation,
      messages,
      sessions: this.db
        .prepare(
          "SELECT session,generation,summary,created FROM pr_sessions WHERE owner=? ORDER BY generation DESC",
        )
        .all(p.id),
      turns: this.db
        .prepare(
          "SELECT command,state,error,text FROM pr_turns WHERE session=? ORDER BY rowid DESC LIMIT 20",
        )
        .all(p.session),
    };
  }
  async handoff(projectId: string) {
    this.authorize();const p=this.project(projectId);this.lockCoordinator(p);
    try {
      const next=await this.prepareCoordinatorGeneration(p,p.cwd);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.prepare("INSERT INTO pr_sessions VALUES(?,?,?,?,?)").run(next.sessionId,p.id,next.generation,next.summary,now());
        this.db.prepare("UPDATE pr_projects SET session=?,generation=?,state='ready' WHERE id=? AND session=?").run(next.sessionId,next.generation,p.id,p.session);
        this.db.exec("COMMIT");
      }catch(error){this.db.exec("ROLLBACK");throw error;}
      await this.syncWorkspacesFor(this.project(p.id));
      return {sessionId:next.sessionId,generation:next.generation};
    }finally {this.db.prepare("UPDATE pr_projects SET state='ready' WHERE id=? AND state='handoff'").run(p.id);}
  }
  review(input: { commandId: string; taskId: string }) {
    this.authorize();
    const run = this.latestTaskRun(input.taskId);
    if (!run) throw new TaskError("NOT_FOUND", "Task has no run");
    return this.ledger.reviewRun(input.commandId, {
      runId: run.runId,
      decision: "accepted",
      reason: "在任务中心审核通过",
    });
  }
  actOnTask(input: {
    commandId: string;
    taskId: string;
    expectedVersion: string;
    runId: string | null;
    confirmationRevision: number;
    retryPrompt?: string;
    retryRouting?: {nodeId?: string; executionModel?: ExecutionModelChoice};
    expectedExecutionMs?: number;
    returnMessageId?: string;
    action:
      | "complete-materials"
      | "complete"
      | "handle"
      | "restore"
      | "cancel"
      | "approve"
      | "accept"
      | "reject"
      | "confirm-stopped"
      | "status"
      | "retry"
      | "repair"
      | "retry-return"
      | "check";
  }) {
    this.authorize();
    const view = this.ledger.taskActionState(input.taskId),
      task = this.ledger.getTask(input.taskId);
    if(input.action==="retry-return") {
      if(view.version!==input.expectedVersion)throw new TaskError("CONFLICT","Task changed; refresh before retrying its return");
      if(!input.returnMessageId)throw new TaskError("INVALID","Return retry requires the original message ID");
      const message=this.ledger.getSessionMessage(input.returnMessageId);
      if(message.taskId!==task.taskId || (!message.completion && message.checkIn?.kind!=="execution-deadline"))throw new TaskError("FORBIDDEN","Return does not belong to this Task");
      return this.ledger.retryTaskReturn(input.commandId,message.messageId);
    }
    if (input.action === "check") {
      if (view.version !== input.expectedVersion) throw new TaskError("CONFLICT", "Task changed; refresh before checking");
      return this.ledger.checkins.request(input.commandId,input.taskId,{manualVerification:true});
    }
    if (input.action === "retry") return this.retryTask(input);
    if (input.action === "repair") {
      if(!input.runId)throw new TaskError("INVALID","Repair requires the current Run ID");
      return this.ledger.repairDispatch(input.commandId,{taskId:input.taskId,runId:input.runId,expectedActionVersion:input.expectedVersion});
    }
    const common = {
      taskId: input.taskId,
      expectedActionVersion: input.expectedVersion,
    };
    if (input.action === "complete" || input.action === "complete-materials")
      return this.ledger.confirmTaskCompletion(input.commandId, {
        ...common,
        requireMaterials: input.action === "complete-materials",
      });
    // Let each ledger command perform its own transactional version check and idempotency.
    if (input.action === "handle" || input.action === "restore")
      return this.ledger.setTaskHandled(input.commandId, {
        ...common,
        handled: input.action === "handle",
      });
    if (input.action === "cancel") {
      if (!view.canCancel && !this.ledger.commandReceipt(input.commandId))
        throw new TaskError("CONFLICT", "Task cannot be cancelled");
      return this.ledger.cancel(input.commandId, {
        ...common,
        reason: "用户在任务中心取消任务",
      });
    }
    if (input.action === "approve") {
      if (
        !view.confirmationPending &&
        !this.ledger.commandReceipt(input.commandId)
      )
        throw new TaskError(
          "CONFLICT",
          "Task is not awaiting execution approval",
        );
      return this.ledger.setTaskConfirmation(input.commandId, {
        ...common,
        expectedRevision: input.confirmationRevision,
        approved: true,
        actor: "operator:task-center",
        reason: "用户在任务中心批准执行",
      });
    }
    const run = input.runId ? this.ledger.getRun(input.runId) : null;
    if (run && run.taskId !== input.taskId)
      throw new TaskError("FORBIDDEN", "Run belongs to another task");
    if (
      run &&
      !this.ledger.commandReceipt(input.commandId) &&
      this.latestTaskRun(input.taskId)?.runId !== run.runId
    )
      throw new TaskError("CONFLICT", "Task changed; refresh before acting");
    if (!run) throw new TaskError("NOT_FOUND", "Task has no run");
    if (input.action === "status")
      return this.ledger.requestExecutionStatus(input.commandId, {
        runId: run.runId,
        expectedActionVersion: input.expectedVersion,
      });
    if (input.action === "confirm-stopped") {
      if (!view.canReconcile && !this.ledger.commandReceipt(input.commandId))
        throw new TaskError(
          "CONFLICT",
          "Execution does not await stop verification",
        );
      return this.ledger.resolveUncertain(input.commandId, {
        runId: run.runId,
        outcome: task.state === "cancelled" ? "cancelled" : "failed",
        reason: "用户已核实执行端停止，确认此运行已经结束",
        expectedActionVersion: input.expectedVersion,
      });
    }
    return this.ledger.reviewRun(input.commandId, {
      runId: run.runId,
      decision: input.action === "accept" ? "accepted" : "rejected",
      reason: "用户在任务中心审核结果",
      expectedActionVersion: input.expectedVersion,
    });
  }
  setTaskPresentation(input:{commandId:string;taskId:string;visibility:"primary"|"execution"}) {
    this.authorize();
    return this.ledger.managementCommand(input.commandId,"task-presentation",input,()=>{
      const task=this.ledger.getTask(input.taskId);
      if(!["primary","execution"].includes(input.visibility))throw new TaskError("INVALID","Unknown task presentation");
      const card=this.demandViews.current(()=>this.demandViews.card(input.taskId,{kind:'planner'}));
      if(input.visibility==='execution'&&!this.taskHasExecutionDetails(task,card.runId?this.ledger.demandReads.fact('run',card.runId):undefined))
        throw new TaskError("INVALID","Only tasks with an owning execution can be shown in execution details only");
      this.db.prepare("INSERT INTO pr_task_presentation(task,visibility) VALUES(?,?) ON CONFLICT(task) DO UPDATE SET visibility=excluded.visibility").run(input.taskId,input.visibility);
      return {taskId:input.taskId,visibility:input.visibility};
    });
  }
  reportPresentation(input:{reportId:string;contentVersion:string}) {
    if(this.role==="executor")throw new TaskError("FORBIDDEN","Report preview unavailable");
    const report=this.ledger.getReport(input.reportId);
    if(report.kind!=="result")throw new TaskError("NOT_FOUND","Result report not found");
    if(reportReadingVersion(report)!==input.contentVersion)throw new TaskError("CONFLICT","Report changed; refresh before reading");
    return {reportId:report.reportId,taskId:report.taskId,runId:report.runId??null,contentVersion:input.contentVersion,presentation:reportHtmlPresentation(report)};
  }
  readReport(input:{commandId:string;reportId:string;contentVersion:string}) {
    this.authorize();
    return this.ledger.managementCommand(input.commandId,"report-read",input,()=>{
      const report=this.ledger.getReport(input.reportId);
      if(!report||report.kind!=="result")throw new TaskError("NOT_FOUND","Result report not found");
      if(reportReadingVersion(report)!==input.contentVersion)throw new TaskError("CONFLICT","Report changed; read the current version before marking it read");
      this.db.prepare("INSERT OR IGNORE INTO pr_report_reads(report,version,read_at) VALUES(?,?,?)").run(report.reportId,input.contentVersion,now());
      return {reportId:report.reportId,contentVersion:input.contentVersion};
    });
  }
  setReportRetryLimit(input:{commandId:string;taskId:string;expectedRevision:number;maxRetries:number}) {
    this.authorize();
    return this.ledger.updateTask(input.commandId,{taskId:input.taskId,expectedRevision:input.expectedRevision,maxResultRetries:input.maxRetries});
  }
  private async retryTask(input: {
    commandId: string;
    taskId: string;
    expectedVersion: string;
    retryPrompt?: string;
    automaticResultRetry?: boolean;
    retryRouting?: {nodeId?: string; executionModel?: ExecutionModelChoice};
    expectedExecutionMs?: number;
    retryActor?: string;
  }, authorize = () => this.authorize(), signal?: AbortSignal) {
    authorize();
    const retryPrompt = input.retryPrompt === undefined || input.retryPrompt === "" ? "" : text(input.retryPrompt, 20000);
    const requestId = `task-retry:${text(input.commandId, 200)}`;
    const prior = this.ledger.commandReceipt(`apply-decision:${requestId}`);
    if (prior) {
      const record = this.ledger.getDecision(requestId)
        ?.input as unknown as PlanningInput;
      if (
        record.taskId !== input.taskId ||
        record.expectedActionVersion !== input.expectedVersion ||
        (record.retryPrompt ?? "") !== retryPrompt ||
        canonical(record.retryRouting ?? null) !== canonical(input.retryRouting ?? null) ||
        record.retryActor !== input.retryActor || record.expectedExecutionMs !== input.expectedExecutionMs
      )
        throw new TaskError("CONFLICT", "Retry command reused");
      this.enqueueDecision(requestId, input.taskId);
      return prior;
    }
    const view = this.ledger.taskActionState(input.taskId);
    if (view.version !== input.expectedVersion)
      throw new TaskError("CONFLICT", "Task changed; refresh before acting");
    if (!view.canRetry)
      throw new TaskError("CONFLICT", "Task is not safe to dispatch again");
    if (!this.planner)
      throw new TaskError("CONFIGURATION", "Task planner unavailable");
    const task = this.ledger.getTask(input.taskId),
      projectId = this.taskProject(input.taskId);
    // Operator retry keeps the last execution choice while it remains legal.
    // Queue admission still checks live readiness, capacity and Task policy.
    const previous = this.latestTaskRun(input.taskId);
    let route = previous?.route && { ...previous.route };
    // DSH session selection resolves its own workspace. Official backends use
    // an explicit workspace grant and do not create a DSH task-session binding.
    // Retain that original grant so their retry remains claimable by the worker.
    if (route && !task.workspaceId && !route.backend) delete route.workspaceId;
    if (input.retryRouting) {
      if (!route) throw new TaskError("INVALID", "Retry routing requires a previous execution route");
      if ((route.backend || route.execution) && (input.retryRouting.executionModel || (input.retryRouting.nodeId && input.retryRouting.nodeId !== route.nodeId)))
        throw new TaskError("INVALID", "Native model overrides cannot replace the stored backend or program route");
      const nodeId = input.retryRouting.nodeId ?? route.nodeId;
      if (!route.backend && !route.execution && this.ledger.executionModels.view(nodeId).catalog.state !== "fresh") {
        await this.ledger.refreshNodeModels(nodeId);
        authorize();
      }
      const selected = route.backend || route.execution ? {choice: route} : this.ledger.selectExecutionModel(nodeId, input.retryRouting.executionModel);
      const {reasoningEffort: _oldEffort, ...base} = route;
      route = {...base, nodeId, ...selected.choice};
      this.ledger.validateRoute(route, {admission: true});
    }
    if (route && !input.retryRouting) {
      try {
        this.ledger.validateRoute(route);
      } catch {
        route = undefined;
      }
    }
    if(input.automaticResultRetry && !route) throw new TaskError("CONFIGURATION", "Original execution route is unavailable for automatic retry");
    await this.planner.plan({
      requestId,
      taskId: input.taskId,
      expectedActionVersion: input.expectedVersion,
      ...(input.retryRouting ? {retryRouting: input.retryRouting} : {}),
      ...(input.retryActor ? {retryActor: input.retryActor} : {}),
      ...(input.expectedExecutionMs !== undefined ? {expectedExecutionMs: input.expectedExecutionMs} : {}),
      ...(route ? { route } : {}),
      ...(projectId ? { projectId } : {}),
      title: task.title,
      description: retryPrompt ? `${task.description}\n\n本次返工补充提示词：\n${retryPrompt}` : task.description,
      ...(retryPrompt ? { retryPrompt } : {}),
      ...(previous ? {retrySourceRunId:previous.runId,automaticResultRetry:!!input.automaticResultRetry}:{}),
      ...(task.workspaceId ? { workspaceId: task.workspaceId } : {}),
    }, {signal});
    authorize();
    const receipt = this.planner.apply(requestId, { deferExecution: true });
    this.enqueueDecision(requestId, input.taskId);
    return receipt;
  }
  private taskProject(taskId:string):string|undefined {
    const row=this.db.prepare(`WITH RECURSIVE ancestors(id,depth) AS (SELECT ?,0 UNION ALL SELECT f.parent,a.depth+1 FROM demand_entity_facts f JOIN ancestors a ON f.id=a.id WHERE f.kind='task' AND f.parent IS NOT NULL AND a.depth<100)
      SELECT b.project_id FROM ancestors a JOIN wb_backlog_tasks l ON l.task_id=a.id JOIN wb_backlogs b ON b.backlog_id=l.backlog_id ORDER BY a.depth LIMIT 1`).get(taskId);
    return row?String(row.project_id):undefined;
  }
  private projectTaskCard(taskId:string) {
    const facts=this.ledger.demandReads,task=facts.fact('task',taskId);
    if(!task)return undefined;
    const latest=this.db.prepare("SELECT data FROM demand_entity_facts WHERE kind='run' AND task_id=? ORDER BY seq DESC LIMIT 1").get(taskId);
    const run=latest?JSON.parse(String(latest.data)) as CompactRun:undefined;
    const reports:CompactReport[]=run?[
      this.db.prepare("SELECT data FROM demand_entity_facts WHERE kind='report' AND run_id=? AND json_extract(data,'$.kind')='result' ORDER BY seq DESC LIMIT 1").get(run.runId),
      this.db.prepare("SELECT data FROM demand_entity_facts WHERE kind='report' AND run_id=? AND json_extract(data,'$.kind')='note' AND json_extract(data,'$.supplemental')=1 ORDER BY seq DESC LIMIT 1").get(run.runId),
    ].flatMap(row=>row?[JSON.parse(String(row.data))]:[]):[];
    const unreadCount=Number(this.db.prepare(`SELECT COUNT(*) n FROM demand_entity_facts f WHERE f.kind='report' AND f.task_id=? AND json_extract(f.data,'$.kind')='result' AND NOT EXISTS(SELECT 1 FROM pr_report_reads rr WHERE rr.report=f.id AND rr.version=json_extract(f.data,'$.contentVersion'))`).get(taskId)?.n??0);
    const dispatch=this.db.prepare('SELECT state,candidates,attempted FROM pr_dispatch WHERE task=?').get(taskId) as {state:string;candidates:string;attempted:string}|undefined;
    const projectId=this.taskProject(taskId),visibility=this.db.prepare('SELECT visibility FROM pr_task_presentation WHERE task=?').get(taskId)?.visibility;
    const hasWorkflows=!!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_task_bindings'").get();
    const bindingRow=hasWorkflows?this.db.prepare("SELECT data FROM workflow_task_bindings WHERE task_id=?").get(taskId):undefined;
    const workflowBinding=bindingRow?JSON.parse(String(bindingRow.data)):undefined;
    const workflowRunState=run&&this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_run_headers'").get()?this.db.prepare('SELECT state FROM workflow_run_headers WHERE run_id=? LIMIT 1').get(run.runId)?.state:undefined;
    const attempt=run?.currentAttemptId?facts.fact('attempt',run.currentAttemptId):undefined;
    const event=run?this.db.prepare("SELECT data FROM demand_entity_facts WHERE kind='event' AND run_id=? AND json_extract(data,'$.type')='run.settled' ORDER BY seq DESC LIMIT 1").get(run.runId):undefined;
    const settled=event?JSON.parse(String(event.data)):undefined;
    const data={runs:run?[run]:[],reports,attempts:attempt?[attempt]:[],events:settled?[settled as FactMap['event']]:[]};
    const legacy=this.presentTask(task,{data,dispatch,projectId,visibility:visibility?String(visibility):undefined,workflowBinding,workflowRunState:workflowRunState?String(workflowRunState):undefined,unreadCount});
    const {description: _description,supplementaryReports:_supplementary,reportHistory:_history,report:_report,artifact:_artifact,recommendation:_recommendation,candidateChecks:_checks,...small}=legacy;
    const projectTitle=projectId?String(this.db.prepare('SELECT title FROM wb_projects WHERE project_id=?').get(projectId)?.title??projectId):'未归属项目';
    const card:TaskCard={...small,projectTitle,reportPreview:reports.find(report=>report.reportId===legacy.reportId)?.bodyPreview||settled?.summary?.slice(0,300)||'尚未收到执行报告',childAttentionCount:0,deviceLabel:legacy.node};
    const next=legacy.checkin.nextCheckAt?Date.parse(legacy.checkin.nextCheckAt):NaN;
    const sessions=run?this.db.prepare('SELECT session_id FROM run_context_sessions WHERE run_id=?').all(run.runId).map(row=>String(row.session_id)):[];
    return {card,search:[card.title,card.node,card.id,card.parentTaskId,card.runId,card.checkin.owner?.kind==='session'?card.checkin.owner.sessionId:null,attempt?.sessionId,...sessions,card.stateLabel].filter(Boolean).join(' '),nextTransition:Number.isFinite(next)?next:null};
  }
  private attentionSource(taskId:string,scope:ReadScope,parentRunId?:string) {
    const access=this.demandViews.scope(scope),prefix=access.cte?`${access.cte},`:'WITH RECURSIVE';
    const cte=`${prefix} attention_descendants(id) AS (SELECT id FROM demand_entity_facts WHERE kind='task' AND parent=? UNION SELECT f.id FROM demand_entity_facts f JOIN attention_descendants x ON f.parent=x.id WHERE f.kind='task')`;
    const args=[...access.args,taskId,...(parentRunId?[parentRunId]:[])];
    const from=`FROM demand_entity_facts r JOIN demand_task_display d ON d.id=r.task_id WHERE r.kind='run' AND r.task_id IN (SELECT id FROM attention_descendants) AND ${access.predicate} AND d.coordinator=0 AND json_extract(d.data,'$.parentTaskId') IS NOT NULL AND COALESCE(json_extract(r.data,'$.reviewStatus'),'')<>'accepted'
      AND (json_extract(r.data,'$.reviewStatus') IN ('pending_user','rejected') OR (r.id=json_extract(d.data,'$.runId') AND d.status='error'))
      AND NOT(r.id=json_extract(d.data,'$.runId') AND d.status='handled') ${parentRunId?"AND COALESCE(json_extract(r.data,'$.parentRunId'),json_extract(d.data,'$.parentRunId'))=?":''}`;
    return {cte,args,from};
  }
  private childAttentionRows(taskId:string,page:number,pageSize:number,scope:ReadScope={kind:'planner'},parentRunId?:string) {
    if(this.ledger.demandReads.fact('task',taskId)?.parentTaskId)return this.demandViews.envelope([],0,{page:0,pageSize});
    const {cte,args,from}=this.attentionSource(taskId,scope,parentRunId);
    const total=Number(this.db.prepare(`${cte} SELECT COUNT(*) n ${from}`).get(...args)?.n??0);page=Math.min(page,Math.max(0,Math.ceil(total/pageSize)-1));
    const items=this.db.prepare(`${cte} SELECT r.id,r.state,r.data,d.id task_id,d.data task_data ${from} ORDER BY r.seq LIMIT ? OFFSET ?`).all(...args,pageSize,page*pageSize).map(row=>{const run=JSON.parse(String(row.data)),task=JSON.parse(String(row.task_data));return {taskId:String(row.task_id),runId:String(row.id),parentRunId:run.parentRunId??task.parentRunId??null,parentCreatedAt:(run.parentRunId??task.parentRunId)?this.ledger.demandReads.fact('run',run.parentRunId??task.parentRunId)?.createdAt??null:null,state:String(row.state),node:run.route?.nodeId??task.node,summary:this.attentionSummary(run)};});
    return this.demandViews.envelope(items,total,{page,pageSize});
  }
  private attentionGroups(taskId:string,input:{page?:number;pageSize?:number},scope:ReadScope) {
    this.demandViews.card(taskId,scope);
    const bounds=pageBounds(input,5,20);
    if(this.ledger.demandReads.fact('task',taskId)?.parentTaskId)return {...this.demandViews.envelope([],0,{...bounds,page:0}),totalAttention:0,unbound:0};
    const q=this.attentionSource(taskId,scope),parent="COALESCE(json_extract(r.data,'$.parentRunId'),json_extract(d.data,'$.parentRunId'))";
    const groups=`${q.cte}, attention_groups AS (SELECT ${parent} parentRunId,COUNT(*) count ${q.from} GROUP BY ${parent}), dated_groups AS (SELECT g.*,p.task_id taskId,json_extract(p.data,'$.createdAt') createdAt,COALESCE((julianday(json_extract(p.data,'$.createdAt'))-2440587.5)*86400000,0) createdMs FROM attention_groups g LEFT JOIN demand_entity_facts p ON p.kind='run' AND p.id=g.parentRunId)`;
    const summary=this.db.prepare(`${groups} SELECT COUNT(CASE WHEN parentRunId IS NOT NULL THEN 1 END) total,COALESCE(SUM(count),0) totalAttention,COALESCE(SUM(CASE WHEN parentRunId IS NULL THEN count ELSE 0 END),0) unbound FROM dated_groups`).get(...q.args)!;
    const total=Number(summary.total);bounds.page=Math.min(bounds.page,Math.max(0,Math.ceil(total/bounds.pageSize)-1));
    const items=this.db.prepare(`${groups} SELECT parentRunId,count,createdAt,taskId FROM dated_groups WHERE parentRunId IS NOT NULL ORDER BY createdMs DESC,parentRunId COLLATE NOCASE ASC LIMIT ? OFFSET ?`).all(...q.args,bounds.pageSize,bounds.page*bounds.pageSize).map(row=>({parentRunId:String(row.parentRunId),count:Number(row.count),createdAt:row.createdAt?String(row.createdAt):null,taskId:row.taskId&&this.visibleTask(String(row.taskId),scope)?String(row.taskId):null}));
    return {...this.demandViews.envelope(items,total,bounds),totalAttention:Number(summary.totalAttention),unbound:Number(summary.unbound)};
  }
  private attentionSummary(run:{state:string;reviewStatus?:string|null}) {
    return run.reviewStatus==='rejected'?'审核未通过':run.state==='partial'?'部分完成 · 详见本次报告':run.state==='failed'?'执行失败':run.state==='uncertain'?'结果待核实':run.state==='blocked'?'执行受阻':'结果需核对';
  }
  private taskSessionPage(input:DemandReadInputs['taskSessionPage'],scope:ReadScope) {
    const card=this.demandViews.card(input.taskId,scope);
    const bounds=pageBounds(input),db=this.db;
    const cte=`WITH refs(nodeId,sessionId,firstSeenAt,lastSeenAt,source,native,runId,runState) AS (
      SELECT json_extract(t.data,'$.dispatchOrigin.nodeId'),json_extract(t.data,'$.dispatchOrigin.sessionId'),json_extract(t.data,'$.createdAt'),json_extract(t.data,'$.createdAt'),1,1,NULL,NULL
      FROM demand_entity_facts t WHERE t.kind='task' AND t.id=? AND json_extract(t.data,'$.dispatchOrigin.kind')='session'
      UNION ALL
      SELECT json_extract(r.data,'$.dispatchOrigin.nodeId'),json_extract(r.data,'$.dispatchOrigin.sessionId'),json_extract(r.data,'$.createdAt'),json_extract(r.data,'$.createdAt'),1,1,r.id,r.state
      FROM demand_entity_facts r WHERE r.kind='run' AND r.task_id=? AND json_extract(r.data,'$.dispatchOrigin.kind')='session'
      UNION ALL
      SELECT json_extract(r.data,'$.coordinatorSession.nodeId'),json_extract(r.data,'$.coordinatorSession.sessionId'),json_extract(r.data,'$.createdAt'),json_extract(r.data,'$.updatedAt'),1,1,r.id,r.state
      FROM demand_entity_facts r WHERE r.kind='run' AND r.task_id=? AND json_extract(r.data,'$.coordinatorSession.sessionId') IS NOT NULL
      UNION ALL
      SELECT a.node_id,json_extract(a.data,'$.sessionId'),json_extract(a.data,'$.createdAt'),json_extract(a.data,'$.updatedAt'),0,
        COALESCE(json_extract(r.data,'$.observationOnly'),0)=0 AND COALESCE(json_extract(r.data,'$.historyOnly'),0)=0 AND COALESCE(json_extract(r.data,'$.workflowInvocation'),0)=0 AND json_extract(r.data,'$.route.backend') IS NULL AND json_extract(r.data,'$.route.execution') IS NULL,r.id,r.state
      FROM demand_entity_facts a JOIN demand_entity_facts r ON r.kind='run' AND r.id=a.run_id WHERE a.kind='attempt' AND r.task_id=?
    ), eligible_runs AS (SELECT id FROM demand_entity_facts WHERE kind='run' AND task_id=? ${scope.kind==='node'?"AND (node_id=? OR json_extract(data,'$.coordinatorSession.nodeId')=?)":''}), sessions AS (SELECT nodeId,sessionId,MIN(firstSeenAt) firstSeenAt,MAX(lastSeenAt) lastSeenAt,MAX(source) source,MAX(native) native,COUNT(DISTINCT CASE WHEN runId IN (SELECT id FROM eligible_runs) THEN runId END) runCount FROM refs WHERE nodeId IS NOT NULL AND sessionId IS NOT NULL AND sessionId<>'' ${scope.kind==='node'?'AND nodeId=?':''} GROUP BY nodeId,sessionId)`;
    const args=[input.taskId,input.taskId,input.taskId,input.taskId,input.taskId,...(scope.kind==='node'?[scope.nodeId,scope.nodeId,scope.nodeId]:[])];
    const total=Number(db.prepare(`${cte} SELECT COUNT(*) n FROM sessions`).get(...args)?.n??0);
    bounds.page=Math.min(bounds.page,Math.max(0,Math.ceil(total/bounds.pageSize)-1));
    const rows=db.prepare(`${cte} SELECT s.*,
      (SELECT runId FROM refs x WHERE x.nodeId=s.nodeId AND x.sessionId=s.sessionId AND x.runId IN (SELECT id FROM eligible_runs) ORDER BY lastSeenAt DESC,runId DESC LIMIT 1) latestRunId,
      (SELECT runState FROM refs x WHERE x.nodeId=s.nodeId AND x.sessionId=s.sessionId AND x.runId IN (SELECT id FROM eligible_runs) ORDER BY lastSeenAt DESC,runId DESC LIMIT 1) latestRunState,
      (SELECT COUNT(*) FROM demand_entity_facts p WHERE p.kind='report' AND p.run_id IN (SELECT runId FROM refs x WHERE x.nodeId=s.nodeId AND x.sessionId=s.sessionId AND x.runId IN (SELECT id FROM eligible_runs))) reportCount
      FROM sessions s ORDER BY firstSeenAt,nodeId,sessionId LIMIT ? OFFSET ?`).all(...args,bounds.pageSize,bounds.page*bounds.pageSize);
    return this.demandViews.envelope(rows.map(row=>({nodeId:String(row.nodeId),sessionId:String(row.sessionId),firstSeenAt:row.firstSeenAt?String(row.firstSeenAt):null,lastSeenAt:row.lastSeenAt?String(row.lastSeenAt):null,source:!!row.source,native:!card.observationOnly&&!!row.native,runCount:Number(row.runCount),latestRunId:row.latestRunId?String(row.latestRunId):null,latestRunState:row.latestRunState?String(row.latestRunState):null,reportCount:Number(row.reportCount)})),total,bounds);
  }

  personalOverview(input:unknown){
    return this.demandViews.current(()=>overview(this.db,this.ledger.managementNow(),input));
  }
  demandRead<M extends DemandReadMethod>(method:M,input:DemandReadInputs[M],scope:ReadScope={kind:'planner'}):DemandReadOutputs[M] {
    const parsed=parseDemandRead(method,input);
    return this.demandViews.current(()=>this.readDemandProduct(method,parsed,scope)) as DemandReadOutputs[M];
  }
  private readDemandProduct(method:DemandReadMethod,input:DemandReadInputs[DemandReadMethod],scope:ReadScope):unknown {
    const views=this.demandViews;
    switch(method) {
      case 'taskPage':return views.taskPage(input as DemandReadInputs['taskPage'],scope);
      case 'taskBoard': {
        const query=input as DemandReadInputs['taskBoard'];
        if(!Array.isArray(query.columns)||query.columns.length>13||new Set(query.columns.map(c=>c.status)).size!==query.columns.length)throw new TaskError('INVALID','Invalid board columns');
        const counts=views.counts({...query,status:'all'},scope);
        const columns=Object.fromEntries(query.columns.map(column=>[column.status,views.selectTaskPage({...query,status:column.status,page:column.page,pageSize:query.pageSize??5},scope,counts.matchedByStatus[column.status])]));
        return {columns,counts,revision:this.ledger.demandReads.revision,sampledAt:now(),viewContext:views.context(scope),nodes:this.publicNodes(scope)};
      }
      case 'taskDetail': {
        const {taskId}=input as DemandReadInputs['taskDetail'],card=views.card(taskId,scope),task=this.ledger.getTask(taskId);
        const dispatch=this.db.prepare('SELECT candidates,attempted FROM pr_dispatch WHERE task=?').get(taskId);
        return {sessions:this.taskSessionPage({taskId},scope),canCollapseInCoordinator:scope.kind==='planner'&&this.taskHasExecutionDetails(task,card.runId?this.ledger.demandReads.fact('run',card.runId):undefined),task:{...card,description:task.description,artifact:card.reportId?this.ledger.demandReads.fact('report',card.reportId)?.title??'等待执行报告':'等待执行报告',recommendation:scope.kind==='planner'&&dispatch?JSON.parse(String(dispatch.candidates)):[],candidateChecks:scope.kind==='planner'&&dispatch?JSON.parse(String(dispatch.attempted)):[]},runs:views.runPage({taskId,pageSize:5},scope),reports:views.reportPage({taskId},scope),childAttention:this.childAttentionRows(taskId,0,20,scope)};
      }
      case 'taskSessionPage':return this.taskSessionPage(input as DemandReadInputs['taskSessionPage'],scope);
      case 'taskHistoryPage': {const q=input as DemandReadInputs['taskHistoryPage'];views.card(q.taskId,scope);return views.runPage(q,scope,5);}
      case 'executionPage':return views.runPage(input as DemandReadInputs['executionPage'],scope);
      case 'reportListPage':return views.reportPage(input as DemandReadInputs['reportListPage'],scope);
      case 'taskReportDetail': {
        const q=input as DemandReadInputs['taskReportDetail'];views.card(q.taskId,scope);const fact=this.ledger.demandReads.fact('report',q.reportId);
        if(!fact||fact.taskId!==q.taskId||q.runId&&fact.runId!==q.runId)throw new TaskError('NOT_FOUND','Report unavailable');
        const report=this.ledger.getReport(q.reportId);return {...views.reportHeader(fact),body:report.body,workflowOutputs:report.workflowOutputs??[]};
      }
      case 'taskRunDetail': {
        const q=input as DemandReadInputs['taskRunDetail'];views.card(q.taskId,scope);const run=this.ledger.getRun(q.runId);if(run.taskId!==q.taskId)throw new TaskError('NOT_FOUND','Run unavailable');
        return {run:this.publicRunDetail(run),attempts:this.ledger.demandReads.facts('attempt',run.runId).map(a=>({attemptId:a.attemptId,taskId:a.taskId,runId:a.runId,nodeId:a.nodeId,fence:a.fence,state:a.state,sessionId:a.sessionId,executionId:a.executionId})),reports:views.reportPage({taskId:q.taskId,runId:q.runId},scope),children:views.runPage({parentRunId:q.runId},scope)};
      }
      case 'taskAttentionGroupPage': {const q=input as DemandReadInputs['taskAttentionGroupPage'];return this.attentionGroups(q.taskId,q,scope);}
      case 'taskAttentionPage': {const q=input as DemandReadInputs['taskAttentionPage'];views.card(q.taskId,scope);const bounds=pageBounds(q);return this.childAttentionRows(q.taskId,bounds.page,bounds.pageSize,scope,q.parentRunId);}
      default:return this.readSecondaryProduct(method,input,scope);
    }
  }
  private sessionHeaderPage(input:DemandReadInputs['sessionTaskPage'],scope:ReadScope) {
    const q=input as DemandReadInputs['sessionTaskPage']&{rootTaskIds?:string[];excludeTaskIds?:string[];offset?:number;limit?:number},access=this.demandViews.scope(scope),readerNode=scope.kind==='node'?scope.nodeId:this.nodeId;
    const prefix=access.cte?`${access.cte},`:'WITH RECURSIVE',roots=JSON.stringify(q.rootTaskIds??[]);
    const cte=`${prefix} session_seeds(id) AS (
      SELECT value FROM json_each(?)
      UNION SELECT r.task_id FROM demand_entity_facts r WHERE r.kind='run' AND r.node_id=? AND (
        EXISTS(SELECT 1 FROM demand_entity_facts a WHERE a.kind='attempt' AND a.run_id=r.id AND json_extract(a.data,'$.sessionId')=?)
        OR EXISTS(SELECT 1 FROM run_context_sessions c WHERE c.run_id=r.id AND c.session_id=?))),
      session_tasks(id) AS (SELECT id FROM session_seeds UNION SELECT f.id FROM demand_entity_facts f JOIN session_tasks s ON f.parent=s.id WHERE f.kind='task')`;
    const cteArgs=[...access.args,roots,readerNode,q.sessionId,q.sessionId],excluded=JSON.stringify(q.excludeTaskIds??[]),args=[...cteArgs,excluded],base=`d.id IN (SELECT id FROM session_tasks) AND ${access.predicate} AND d.id NOT IN (SELECT value FROM json_each(?))`;
    const counts:Record<string,number>={all:0};for(const row of this.db.prepare(`${cte} SELECT d.status,COUNT(*) n FROM demand_task_display d WHERE ${base} GROUP BY d.status`).all(...args)){counts[String(row.status)]=Number(row.n);counts.all!+=Number(row.n);}
    const filters=[base],matchArgs=[...args];
    if(q.status&&q.status!=='all'){filters.push('d.status=?');matchArgs.push(q.status);}if(q.search){filters.push('instr(lower(d.search_text),lower(?))>0');matchArgs.push(q.search);}
    const where=filters.join(' AND '),total=Number(this.db.prepare(`${cte} SELECT COUNT(*) n FROM demand_task_display d WHERE ${where}`).get(...matchArgs)?.n??0);
    const bounds=pageBounds(q),offset=q.offset??Math.min(bounds.page,Math.max(0,Math.ceil(total/bounds.pageSize)-1))*bounds.pageSize,limit=q.limit??bounds.pageSize;
    const returned=`COALESCE(json_extract(d.data,'$.returnedAt'),CASE WHEN d.status IN ('review','done','accepted','error','cancelled') THEN d.updated_at END)`;
    const rows=this.db.prepare(`${cte} SELECT d.data,d.header_digest,d.id IN (SELECT id FROM session_seeds) direct,${returned} returnedAt FROM demand_task_display d WHERE ${where} ORDER BY COALESCE(unixepoch(${returned},'subsec'),0) DESC,COALESCE(unixepoch(d.updated_at,'subsec'),0) DESC,d.id COLLATE BINARY ASC LIMIT ? OFFSET ?`).all(...matchArgs,limit,offset);
    const items=rows.map(row=>{const card=this.demandViews.mask(JSON.parse(String(row.data)),scope);return {...card,direct:!!row.direct,source:'task-system',detailVersion:String(row.header_digest),returnedAt:row.returnedAt?String(row.returnedAt):null};});
    const directCount=Number(this.db.prepare(`${cte} SELECT COUNT(*) n FROM demand_task_display d WHERE ${base} AND d.id IN (SELECT id FROM session_seeds)`).get(...args)?.n??0);
    const unavailableTasks=Number(this.db.prepare(`${cte} SELECT COUNT(*) n FROM (SELECT DISTINCT value id FROM json_each(?)) roots WHERE roots.id NOT IN (SELECT value FROM json_each(?)) AND NOT EXISTS(SELECT 1 FROM demand_task_display d WHERE d.id=roots.id AND ${access.predicate})`).get(...cteArgs,roots,excluded)?.n??0);
    const headers=this.db.prepare(`${cte} SELECT group_concat(header_digest,'') digest FROM (SELECT d.header_digest FROM demand_task_display d INDEXED BY demand_session_digest WHERE ${base} ORDER BY d.id)`).get(...args)?.digest??'';
    const revision=digest({headers,counts,directCount,unavailableTasks,roots:[...(q.rootTaskIds??[])].sort(),excluded:[...(q.excludeTaskIds??[])].sort(),sessionId:q.sessionId,readerNode});
    return {...this.demandViews.envelope(items,total,{page:Math.floor(offset/Math.max(1,limit)),pageSize:limit}),revision,sessionId:q.sessionId,counts,directCount,unavailableTasks,runs:[]};
  }
  private readSecondaryProduct(method:DemandReadMethod,input:DemandReadInputs[DemandReadMethod],scope:ReadScope):unknown {
    const views=this.demandViews,db=this.db;
    switch(method) {
      case 'sessionTaskPage':return this.sessionHeaderPage(input as DemandReadInputs['sessionTaskPage'],scope);
      case 'executorClaimsPage':return views.envelope([],0,pageBounds(input as DemandReadInputs['executorClaimsPage']));
      case 'readBootstrap': {
        const service=this.ctx.get('taskSystem') as TaskSystemService|undefined;
        const counts=views.counts({presentation:'all',project:{kind:'unassigned'}},scope),access=views.scope(scope);
        return {personalAvailable:!!service?.steward,settings:scope.kind==='planner'?{...this.settings(),enabled:true}:{enabled:false},viewCapabilities:{planner:true,executor:true},viewContext:views.context(scope),
          nodes:this.publicNodes(scope),
          scheduleRuntime:{enabled:!!service?.config.schedulerEnabled,ticking:!!service?.config.keepAlive},temporaryTaskCount:counts.baseTotal,
          scheduleCount:Number(db.prepare(`${access.cte} SELECT COUNT(*) n FROM demand_entity_facts s JOIN demand_task_display d ON d.id=s.task_id WHERE s.kind='schedule' AND ${access.predicate}`).get(...access.args)?.n??0)};
      }
      case 'projectCreateOptions':if(scope.kind!=='planner')throw new TaskError('FORBIDDEN','Planner settings required');return {settings:this.settings(),workspaceOptions:this.workspaceOptions()};
      case 'projectListPage': {
        const q=input as DemandReadInputs['projectListPage'],bounds=pageBounds(q),access=this.projectReadAccess(scope),args=[...access.args],conditions=[access.where];
        if(q.search){conditions.push("instr(lower(p.title||' '||p.description||' '||p.goal),lower(?))>0");args.push(q.search);}
        const where=conditions.join(' AND '),total=Number(db.prepare(`${access.cte} SELECT COUNT(*) n FROM wb_projects p WHERE ${where}`).get(...args)?.n??0);
        bounds.page=Math.min(bounds.page,Math.max(0,Math.ceil(total/bounds.pageSize)-1));
        const items=db.prepare(`${access.cte} SELECT p.project_id,substr(p.description,1,300) preview FROM wb_projects p WHERE ${where} ORDER BY p.updated_at DESC,p.project_id LIMIT ? OFFSET ?`).all(...args,bounds.pageSize,bounds.page*bounds.pageSize).map(row=>{
          const project=this.publicProject(String(row.project_id),scope,false),{description:_description,goal:_goal,next:_next,coordinatorWorkspace:_coordinator,context:_context,messages:_messages,executionSettings:_settings,...card}=project;
          const query={project:{kind:'project' as const,projectId:project.id},presentation:'coordinator' as const},taskCounts=views.counts(query,scope);
          const priority=['error','review','cancelling','running','queued','draft'] as const,focusStatus=priority.find(status=>taskCounts.byStatus[status]>0),focus=focusStatus?views.taskPage({...query,status:focusStatus,pageSize:1},scope).items[0]:undefined;
          const collaboration=this.collaboration?db.prepare(`SELECT substr(json_extract(data,'$.summary'),1,300) summary,json_extract(data,'$.updatedAt') updatedAt,json_extract(data,'$.state') state FROM collaboration_bindings WHERE project_id=? ${scope.kind==='node'?'AND owner_node_id=?':''} ORDER BY json_extract(data,'$.updatedAt') DESC LIMIT 1`).get(project.id,...(scope.kind==='node'?[scope.nodeId]:[])):undefined;
          const pending=!!this.collaboration&&!!db.prepare(`SELECT 1 FROM collaboration_bindings WHERE project_id=? AND json_extract(data,'$.state')='pending_review' ${scope.kind==='node'?'AND owner_node_id=?':''} LIMIT 1`).get(project.id,...(scope.kind==='node'?[scope.nodeId]:[]));
          const status=focus&&['error','review'].includes(focus.status)?focus.status:pending?'review':focus?.status??(['done','accepted','handled','cancelled','archived'] as const).find(status=>taskCounts.byStatus[status]>0)??'observed';
          const labels:Record<string,string>={error:'需处理',review:'待确认',cancelling:'取消中',running:'执行中',queued:'等待执行',draft:'待开始',done:'已完成',accepted:'已验收',handled:'已处理',cancelled:'已取消',archived:'已归档',observed:'暂无任务'};
          return {...card,taskCounts,descriptionPreview:String(row.preview),...(collaboration?{collaborationPreview:collaboration}:{}),activity:{status,label:pending&&status==='review'&&focus?.status!=='review'?'会话成果待复核':focus?.stateLabel??labels[status]??status,focus:focus?{id:focus.id,title:focus.title,status:focus.status,stateLabel:focus.stateLabel}:null}};
        });return views.envelope(items,total,bounds);
      }
      case 'projectDetail': {
        const q=input as DemandReadInputs['projectDetail'];this.assertProjectRead(q.projectId,scope);
        return {project:this.publicProject(q.projectId,scope),taskCounts:views.counts({project:{kind:'project',projectId:q.projectId},presentation:'all'},scope),collaborations:this.resourcePage({kind:'collaborations',projectId:q.projectId},scope),registrations:this.resourcePage({kind:'registrations',projectId:q.projectId},scope)};
      }
      case 'projectResourcesPage':return this.resourcePage(input as DemandReadInputs['projectResourcesPage'],scope);
      case 'taskSessionAccess': {
        const q=input as DemandReadInputs['taskSessionAccess'],card=views.card(q.taskId,scope);
        if(card.observationOnly||q.nodeId!==(scope.kind==='node'?scope.nodeId:this.nodeId))throw new TaskError('FORBIDDEN','Open the session on its own device');
        const origin=this.ledger.demandReads.fact('task',q.taskId)?.dispatchOrigin;
        const source=origin?.kind==='session'&&origin.nodeId===q.nodeId&&origin.sessionId===q.sessionId||!!db.prepare(`SELECT 1 FROM demand_entity_facts r WHERE r.kind='run' AND r.task_id=? AND ((json_extract(r.data,'$.dispatchOrigin.kind')='session' AND json_extract(r.data,'$.dispatchOrigin.nodeId')=? AND json_extract(r.data,'$.dispatchOrigin.sessionId')=?) OR (json_extract(r.data,'$.coordinatorSession.nodeId')=? AND json_extract(r.data,'$.coordinatorSession.sessionId')=?)) LIMIT 1`).get(q.taskId,q.nodeId,q.sessionId,q.nodeId,q.sessionId);
        const execution=!!db.prepare(`SELECT 1 FROM demand_entity_facts r WHERE r.kind='run' AND r.task_id=? AND COALESCE(json_extract(r.data,'$.workflowInvocation'),0)=0 AND COALESCE(json_extract(r.data,'$.observationOnly'),0)=0 AND json_extract(r.data,'$.route.backend') IS NULL AND json_extract(r.data,'$.route.execution') IS NULL AND COALESCE(json_extract(r.data,'$.historyOnly'),0)=0 AND (
          EXISTS(SELECT 1 FROM demand_entity_facts a WHERE a.kind='attempt' AND a.run_id=r.id AND a.node_id=? AND json_extract(a.data,'$.sessionId')=?)) LIMIT 1`).get(q.taskId,q.nodeId,q.sessionId);
        if(!source&&!execution)throw new TaskError('FORBIDDEN','Session is not part of this task');return {allowed:true};
      }
      case 'taskGraphPage': {
        const q=input as DemandReadInputs['taskGraphPage'],bounds=pageBounds(q),access=views.scope(scope),args=[...access.args],where=[access.predicate];
        if(q.taskId)views.card(q.taskId,scope);
        if(q.projectId){where.push('d.project=?');args.push(q.projectId);}if(q.parentTaskId||q.taskId){where.push("json_extract(d.data,'$.parentTaskId')=?");args.push(q.parentTaskId??q.taskId!);}else if(q.runId){where.push("json_extract(d.data,'$.parentRunId')=?");args.push(q.runId);}else if(!q.projectId)where.push("json_extract(d.data,'$.parentTaskId') IS NULL");
        const condition=where.join(' AND '),total=Number(db.prepare(`${access.cte} SELECT COUNT(*) n FROM demand_task_display d WHERE ${condition}`).get(...args)?.n??0);bounds.page=Math.min(bounds.page,Math.max(0,Math.ceil(total/bounds.pageSize)-1));
        const items=db.prepare(`${access.cte} SELECT d.data FROM demand_task_display d WHERE ${condition} ORDER BY d.seq LIMIT ? OFFSET ?`).all(...args,bounds.pageSize,bounds.page*bounds.pageSize).map(row=>views.mask(JSON.parse(String(row.data)),scope));
        return {...views.envelope(items,total,bounds),edges:items.flatMap(task=>task.parentTaskId?[{from:task.parentTaskId,to:task.id,kind:'task'}]:[]),boundary:items.map(task=>({id:task.id,parentId:task.parentTaskId,remaining:Number(db.prepare(`${access.cte} SELECT COUNT(*) n FROM demand_task_display d WHERE json_extract(d.data,'$.parentTaskId')=? AND ${access.predicate}`).get(...access.args,task.id)?.n??0)}))};
      }
      case 'scheduleListPage': {
        const q=input as DemandReadInputs['scheduleListPage'],bounds=pageBounds(q),access=views.scope(scope),args=[...access.args],where=["f.kind='schedule'",access.predicate];
        if(q.project?.kind==='project'){where.push('d.project=?');args.push(q.project.projectId);}else if(q.project?.kind==='unassigned')where.push("d.project='unassigned'");
        const from=`FROM demand_entity_facts f JOIN demand_task_display d ON d.id=f.task_id WHERE ${where.join(' AND ')}`,total=Number(db.prepare(`${access.cte} SELECT COUNT(*) n ${from}`).get(...args)?.n??0);bounds.page=Math.min(bounds.page,Math.max(0,Math.ceil(total/bounds.pageSize)-1));
        return views.envelope(db.prepare(`${access.cte} SELECT f.id ${from} ORDER BY f.seq DESC LIMIT ? OFFSET ?`).all(...args,bounds.pageSize,bounds.page*bounds.pageSize).map(row=>this.publicSchedule(String(row.id),scope)),total,bounds);
      }
      case 'scheduleDetail':{const q=input as DemandReadInputs['scheduleDetail'],schedule=this.publicSchedule(q.scheduleId,scope);return {schedule,task:views.card(schedule.taskId,scope)};}
      case 'scheduleHistoryPage': {
        const q=input as DemandReadInputs['scheduleHistoryPage'];this.publicSchedule(q.scheduleId,scope);const bounds=pageBounds(q),total=Number(db.prepare("SELECT COUNT(*) n FROM entities WHERE kind='occurrence' AND parent=?").get(q.scheduleId)?.n??0);bounds.page=Math.min(bounds.page,Math.max(0,Math.ceil(total/bounds.pageSize)-1));
        const items=db.prepare("SELECT data FROM entities WHERE kind='occurrence' AND parent=? ORDER BY rowid DESC LIMIT ? OFFSET ?").all(q.scheduleId,bounds.pageSize,bounds.page*bounds.pageSize).map(row=>{const occurrence=JSON.parse(String(row.data));const run=occurrence.runId?this.ledger.demandReads.fact('run',occurrence.runId):undefined;return {...occurrence,run:run?views.runHeader(run,run.sourceSeq):null};});return views.envelope(items,total,bounds);
      }
      case 'workflowListPage': {
        const q=input as DemandReadInputs['workflowListPage'],bounds=pageBounds(q);
        if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_definition_headers'").get())return views.envelope([],0,bounds);
        const projectAccess=this.projectReadAccess(scope),conditions=[scope.kind==='planner'?'1':`w.project_id IN (${projectAccess.cte} SELECT p.project_id FROM wb_projects p WHERE ${projectAccess.where})`],args=scope.kind==='planner'?[]:[...projectAccess.args];
        if(q.projectId){conditions.push('w.project_id=?');args.push(q.projectId);}const where=conditions.join(' AND '),total=Number(db.prepare(`SELECT COUNT(*) n FROM workflow_definition_headers w WHERE ${where}`).get(...args)?.n??0);bounds.page=Math.min(bounds.page,Math.max(0,Math.ceil(total/bounds.pageSize)-1));
        const rows=db.prepare(`SELECT id,project_id project,title,description,revision,result_steps results,step_count steps,node_ids nodes FROM workflow_definition_headers w WHERE ${where} ORDER BY seq DESC LIMIT ? OFFSET ?`).all(...args,bounds.pageSize,bounds.page*bounds.pageSize);
        return views.envelope(rows.map(row=>({workflowId:String(row.id),projectId:row.project??null,title:String(row.title),description:String(row.description),revision:Number(row.revision),resultStepIds:row.results?JSON.parse(String(row.results)):null,nodeIds:JSON.parse(String(row.nodes??'[]')),stepCount:Number(row.steps)})),total,bounds);
      }
      case 'workflowDetail': {
        const q=input as DemandReadInputs['workflowDetail'];
        const row=db.prepare('SELECT data FROM workflow_definitions WHERE id=?').get(q.workflowId);if(!row)throw new TaskError('NOT_FOUND','Workflow unavailable');
        const service=this.ctx.get('taskSystem') as TaskSystemService|undefined;if(!service)throw new TaskError('UNAVAILABLE','Workflow service unavailable');
        const definition=JSON.parse(String(row.data)) as import('./workflow-contracts.js').WorkflowDefinition;
        if(scope.kind==='planner')return {...service.workflows.demandCatalog(q.workflowId),definition};
        if(!definition.projectId)throw new TaskError('NOT_FOUND','Workflow unavailable');this.assertProjectRead(definition.projectId,scope);
        return {readOnly:true,definition:this.publicWorkflowDefinition(definition),nodes:this.publicNodes(scope),workspaces:[],programs:[],models:[],taskBindings:[]};
      }
      case 'workflowRunPage': {
        const q=input as DemandReadInputs['workflowRunPage'],bounds=pageBounds(q);
        if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_run_headers'").get())return views.envelope([],0,bounds);
        if(q.taskId)views.card(q.taskId,scope);
        const access=views.scope(scope),conditions=['w.workflow_id=?',access.predicate],args=[...access.args,q.workflowId];
        if(q.taskId){conditions.push("COALESCE(w.task_id,json_extract(a.data,'$.taskId'))=?");args.push(q.taskId);}
        if(q.runId){conditions.push('w.run_id=?');args.push(q.runId);}if(q.legacyOnly)conditions.push('w.run_id IS NULL');
        const from=`FROM workflow_run_headers w LEFT JOIN workflow_adoptions a ON a.workflow_id=w.workflow_id LEFT JOIN demand_task_display d ON d.id=COALESCE(w.task_id,json_extract(a.data,'$.taskId')) WHERE ${conditions.join(' AND ')}`;
        const total=Number(db.prepare(`${access.cte} SELECT COUNT(*) n ${from}`).get(...args)?.n??0);bounds.page=Math.min(bounds.page,Math.max(0,Math.ceil(total/bounds.pageSize)-1));
        const rows=db.prepare(`${access.cte} SELECT w.data,COALESCE(w.task_id,json_extract(a.data,'$.taskId')) taskId,COALESCE(w.project_id,json_extract(a.data,'$.projectId')) projectId ${from} ORDER BY w.seq DESC LIMIT ? OFFSET ?`).all(...args,bounds.pageSize,bounds.page*bounds.pageSize);
        return views.envelope(rows.map(row=>({...JSON.parse(String(row.data)),taskId:row.taskId??null,projectId:row.projectId??null})),total,bounds);
      }
      case 'workflowRunDetail':case 'workflowStepDetail': {
        const q=input as DemandReadInputs['workflowRunDetail']&{stepId?:string};const service=this.ctx.get('taskSystem') as TaskSystemService|undefined;if(!service)throw new TaskError('UNAVAILABLE','Workflow service unavailable');
        const run=service.workflows.getRunView(q.workflowRunId);if(scope.kind==='node'){if(!run.taskId)throw new TaskError('NOT_FOUND','Workflow execution unavailable');views.card(run.taskId,scope);}
        if(method==='workflowStepDetail'){const step=run.steps.find(step=>step.stepId===q.stepId);if(!step||scope.kind==='node'&&step.nodeId!==scope.nodeId&&!(step.taskId&&this.visibleTask(step.taskId,scope)))throw new TaskError('NOT_FOUND','Step unavailable');return scope.kind==='planner'?step:this.publicWorkflowStep(step);}
        const definition=scope.kind==='planner'?run.definition:this.publicWorkflowDefinition(run.definition);
        return {run:{workflowRunId:run.workflowRunId,workflowId:run.workflowId,projectId:run.projectId??null,taskId:run.taskId??null,runId:run.runId??null,definitionRevision:run.definitionRevision,title:run.title,createdAt:run.createdAt,state:run.state,definition,dispatches:scope.kind==='planner'?run.dispatches:[],steps:run.steps.filter(step=>scope.kind==='planner'||step.nodeId===scope.nodeId||step.taskId&&this.visibleTask(step.taskId,scope)).map(step=>scope.kind==='planner'?(({output:_output,...rest})=>rest)(step):this.publicWorkflowStep(step))},definition};
      }
      default:throw new TaskError('UNSUPPORTED',`Demand read ${method} is not implemented`);
    }
  }
  private publicWorkflowStep(step:import('./workflow-contracts.js').WorkflowStepView) {
    return {stepId:step.stepId,nodeId:step.nodeId,title:step.title,kind:step.kind,state:step.state,reason:step.reason??null,taskId:step.taskId??null,runId:step.runId??null,reportId:step.reportId??null,summary:step.summary??null,attemptCount:step.attemptCount};
  }
  private publicWorkflowDefinition(definition:import('./workflow-contracts.js').WorkflowDefinition) {
    return {workflowId:definition.workflowId,projectId:definition.projectId??null,title:definition.title,description:definition.description,revision:definition.revision,resultStepIds:definition.resultStepIds??null,stages:definition.stages??[],calls:definition.calls??[],steps:definition.steps.map(step=>({stepId:step.stepId,stageId:step.stageId??null,nodeId:step.nodeId,title:step.title,position:step.position??null,dependsOn:step.dependsOn,kind:step.execution.kind,execution:{kind:step.execution.kind}}))};
  }
  private visibleTask(taskId:string,scope:ReadScope) {
    const access=this.demandViews.scope(scope);
    return !!this.db.prepare(`${access.cte} SELECT 1 FROM demand_task_display d WHERE d.id=? AND ${access.predicate}`).get(...access.args,taskId);
  }
  private publicNodes(scope:ReadScope) {
    const access=this.demandViews.scope(scope);
    return this.ledger.nodeStatuses().filter(node=>scope.kind==='planner'||node.nodeId===scope.nodeId||!!this.db.prepare(`${access.cte} SELECT 1 FROM demand_entity_facts r JOIN demand_task_display d ON d.id=r.task_id WHERE r.kind='run' AND r.node_id=? AND ${access.predicate} LIMIT 1`).get(...access.args,node.nodeId)).map(node=>({nodeId:node.nodeId,displayName:node.nodeId===this.nodeId?(this.ctx.get('taskSystem') as TaskSystemService|undefined)?.config.nodeDisplayName?.trim()||node.nodeId:node.nodeId,state:node.state,availableSlots:node.availableSlots??null}));
  }
  private projectReadAccess(scope:ReadScope) {
    const access=this.demandViews.scope(scope);
    if(scope.kind==='planner')return {cte:'',args:[] as import('node:sqlite').SQLInputValue[],where:'1'};
    const collaboration=!!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_bindings'").get();
    return {cte:access.cte,args:[...access.args,scope.nodeId,...(collaboration?[scope.nodeId]:[])],where:`(p.project_id IN (SELECT d.project FROM demand_task_display d WHERE ${access.predicate}) OR p.project_id IN (SELECT project_id FROM wb_project_workspaces WHERE node_id=?) ${collaboration?'OR p.project_id IN (SELECT project_id FROM collaboration_bindings WHERE owner_node_id=?)':''})`};
  }
  private assertProjectRead(projectId:string,scope:ReadScope) {
    const access=this.projectReadAccess(scope);
    if(!this.db.prepare(`${access.cte} SELECT 1 FROM wb_projects p WHERE ${access.where} AND p.project_id=?`).get(...access.args,projectId))throw new TaskError('NOT_FOUND','Project unavailable');
  }
  private publicProject(projectId:string,scope:ReadScope,detail=true) {
    this.assertProjectRead(projectId,scope);
    const p=this.db.prepare(`SELECT project_id,title,${detail?'description,goal,next_step':"'' description,'' goal,'' next_step"},state FROM wb_projects WHERE project_id=?`).get(projectId)!;
    const runtime=this.db.prepare('SELECT * FROM pr_projects WHERE id=?').get(projectId),binding=this.projectWorkspace(projectId);
    const collaboration=this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_bindings'").get()?this.db.prepare('SELECT cwd FROM collaboration_bindings WHERE project_id=? LIMIT 1').get(projectId):undefined;
    const fallback=this.db.prepare("SELECT json_extract(f.data,'$.path') path FROM wb_project_workspaces w JOIN demand_entity_facts f ON f.kind='workspace' AND f.id=w.workspace_id WHERE w.project_id=? AND w.is_default=1 LIMIT 1").get(projectId);
    const sessionId=runtime?String(runtime.session):null,canChat=scope.kind==='planner'?runtime?.state==='ready':!!sessionId&&!!this.nativeSession(sessionId);
    return {id:projectId,title:String(p.title),description:String(p.description),goal:String(p.goal),next:String(p.next_step||'继续项目工作'),stage:runtime?.state==='ready'?'正在推进':runtime?'准备工作区':collaboration?'会话协作':'历史项目',workspaceNodeId:binding?.nodeId??this.nodeId,coordinatorWorkspace:runtime?String(runtime.cwd):null,workspace:binding?.path||runtime?.cwd||collaboration?.cwd||fallback?.path||'未绑定',session:Number(runtime?.generation??0),sessionId:scope.kind==='planner'||canChat?sessionId:null,context:0,phase:String(p.state),messages:[],canChat,canConfigure:!!runtime&&scope.kind==='planner',executionSettings:runtime&&scope.kind==='planner'?this.ledger.projectExecutionSettings.read(projectId):null};
  }
  private publicSchedule(scheduleId:string,scope:ReadScope) {
    const s=this.ledger.demandReads.fact('schedule',scheduleId);if(!s)throw new TaskError('NOT_FOUND','Schedule unavailable');const task=this.demandViews.card(s.taskId,scope);
    return {scheduleId,taskId:s.taskId,title:task.title,project:task.project,enabled:s.enabled,revision:s.revision??1,retiredAt:s.retiredAt??null,intervalMs:s.intervalMs??null,cron:s.cron??null,timeZone:s.timeZone??null,nextDueAt:s.nextDueAt,overlap:s.overlap,misfire:s.misfire??'once',node:s.route?.nodeId??null,model:s.route?.model??null,blocked:['cancelled','archived'].includes(task.nativeState)};
  }
  private resourcePage(input:{kind:'artifacts'|'milestones'|'registrations'|'collaborations';projectId?:string;page?:number;pageSize?:number},scope:ReadScope) {
    if(input.projectId)this.assertProjectRead(input.projectId,scope);
    const bounds=pageBounds(input),views=this.demandViews,access=this.projectReadAccess(scope),projectSql=`${access.cte} SELECT p.project_id FROM wb_projects p WHERE ${access.where}${input.projectId?' AND p.project_id=?':''}`;
    let args:import('node:sqlite').SQLInputValue[]=[...access.args,...(input.projectId?[input.projectId]:[])];
    let from:string,ids:string;
    if(input.kind==='artifacts'){
      const taskAccess=views.scope(scope),conditions:string[]=[];args=[];
      if(scope.kind==='node'){conditions.push(`r.task_id IN (${taskAccess.cte} SELECT d.id FROM demand_task_display d WHERE ${taskAccess.predicate})`);args.push(...taskAccess.args);}
      if(input.projectId){conditions.push('(EXISTS(SELECT 1 FROM demand_task_display d WHERE d.id=r.task_id AND d.project=?) OR EXISTS(SELECT 1 FROM wb_artifact_relations a WHERE a.artifact_id=r.artifact_id AND a.project_id=?))');args.push(input.projectId,input.projectId);}
      from=`FROM wb_artifacts r WHERE ${conditions.length?conditions.join(' AND '):'1'}`;ids='r.artifact_id';
    }
    else if(input.kind==='milestones'){from=`FROM wb_milestones r WHERE r.project_id IN (${projectSql})`;ids='r.milestone_id';}
    else if(input.kind==='collaborations'){if(!this.collaboration)return views.envelope([],0,bounds);from=`FROM collaboration_bindings r WHERE r.project_id IN (${projectSql})${scope.kind==='node'?' AND r.owner_node_id=?':''}`;if(scope.kind==='node')args.push(scope.nodeId);ids='r.binding_id';}
    else {from=`FROM registration_read_headers r WHERE r.project_id IN (${projectSql})`;ids='r.id';}
    const total=Number(this.db.prepare(`SELECT COUNT(*) n ${from}`).get(...args)?.n??0);bounds.page=Math.min(bounds.page,Math.max(0,Math.ceil(total/bounds.pageSize)-1));
    const rows=this.db.prepare(`SELECT ${ids} id ${from} ORDER BY ${ids} LIMIT ? OFFSET ?`).all(...args,bounds.pageSize,bounds.page*bounds.pageSize);
    const items=rows.map(row=>{
      const id=String(row.id);
      if(input.kind==='artifacts')return {id,...this.workbench.getArtifact(id)};
      if(input.kind==='milestones')return this.workbench.getMilestone(id);
      if(input.kind==='collaborations')return JSON.parse(String(this.db.prepare('SELECT data FROM collaboration_bindings WHERE binding_id=?').get(id)!.data));
      const record=JSON.parse(String(this.db.prepare('SELECT data FROM registration_read_headers WHERE id=?').get(id)!.data));
      // Existing headers and pre-upgrade triggers may encode these two arrays as JSON text.
      for (const key of ["sourceAcceptance", "artifactAvailability"]) {
        if (typeof record[key] === "string") record[key] = JSON.parse(record[key]);
      }
      return {...record,unknownOriginalTimes:!!record.unknownOriginalTimes};
    });
    return views.envelope(items,total,bounds);
  }
  private publicRunDetail(run:import('./contracts.js').Run) {
    const fact=this.ledger.demandReads.fact('run',run.runId)!;
    const seq=Number(this.db.prepare("SELECT seq FROM demand_entity_facts WHERE kind='run' AND id=?").get(run.runId)?.seq??0),header=this.demandViews.runHeader(fact,seq);
    const detail=this.latestSettlement(run.runId)?.detail;
    const resultRow=!run.observationOnly&&run.route?.backend?this.db.prepare("SELECT id FROM demand_entity_facts WHERE kind='report' AND run_id=? AND json_extract(data,'$.attemptId')=? AND json_extract(data,'$.kind')='result' ORDER BY seq DESC LIMIT 1").get(run.runId,run.currentAttemptId??null):undefined;
    const candidate=resultRow?this.ledger.getReport(String(resultRow.id)).data:undefined;
    const evidence=candidate&&typeof candidate==='object'&&!Array.isArray(candidate)&&candidate.backend===run.route?.backend?candidate:{};
    const diagnostic=(key:string)=>typeof evidence[key]==='string'&&evidence[key].length<=256?evidence[key]:null;
    const diagnosticRow=this.db.prepare("SELECT id FROM demand_entity_facts WHERE kind='report' AND run_id=? AND json_extract(data,'$.kind') IN ('note','progress') AND json_extract(data,'$.schemaId')='execution-diagnostic.v1' ORDER BY seq DESC LIMIT 1").get(run.runId);
    const diagnosticReport=diagnosticRow?this.ledger.getReport(String(diagnosticRow.id)):undefined;

    const noteReports=(run.contextNotes??[]).flatMap(note=>{try{return [this.ledger.getReport(typeof note==='string'?note:note.reportId)];}catch{return [];}});
    return {...header,sessionIds:run.sessionIds??[],retryPrompt:noteReports.flatMap(report=>{const d=report.data;return d&&typeof d==='object'&&!Array.isArray(d)&&d.actor==='operator:task-center'&&typeof d.retryPrompt==='string'?[d.retryPrompt]:[];}).at(-1)??null,
      inputSnapshot:run.intentSnapshot?{title:run.intentSnapshot.title,description:run.intentSnapshot.description,goal:run.intentSnapshot.goal??null,project:run.projectContext?.project??null,criteria:run.intentSnapshot.acceptanceCriteria,notes:noteReports.map(report=>({id:report.reportId,title:report.title,body:report.body}))}:null,
      settlementSummary:detail&&typeof detail==='object'&&!Array.isArray(detail)&&typeof detail.summary==='string'?detail.summary:null,diagnosticReport:diagnosticReport?{id:diagnosticReport.reportId,title:diagnosticReport.title,body:diagnosticReport.body}:null,runtimeVersion:diagnostic('cliVersion'),runtimeSource:diagnostic('cliSource'),actualModel:diagnostic('verifiedModel'),actualReasoningEffort:diagnostic('verifiedReasoningEffort'),productThreadId:diagnostic('productThreadId')};
  }
  private taskHasExecutionDetails(task: Pick<Task,'parentTaskId'>,run: Run|CompactRun|undefined) {
    const parentRun=run?.parentRunId?this.ledger.demandReads.fact('run',run.parentRunId):undefined;
    const workflowStep=!!(run && ('workflow' in run ? run.workflow : run.configuration&&typeof run.configuration==='object'&&!Array.isArray(run.configuration)&&run.configuration.workflow));
    return workflowStep||!!parentRun&&(!task.parentTaskId||parentRun.taskId===task.parentTaskId);
  }
  private presentTask(t: import("./contracts.js").Task | CompactTask, context: {
    data: {runs:(import('./contracts.js').Run|CompactRun)[];reports:(Report|CompactReport)[];attempts?:(import('./contracts.js').Attempt|CompactAttempt)[];events:(import('./contracts.js').Event|FactMap['event'])[]};
    dispatch: {candidates:string;state:string;attempted:string}|undefined;
    projectId: string|undefined; visibility:string|undefined; workflowRunState:string|undefined;
    workflowBinding: {taskId:string;projectId:string;workflowId:string;revision:number}|undefined; unreadCount:number;
  }) {
      const { data, dispatch, projectId, visibility, workflowRunState, workflowBinding, unreadCount } = context;
      const runs = data.runs.filter((r) => r.taskId === t.taskId),
        run = runs.at(-1);
      const supplementaryReports = data.reports.filter(
        (r) =>
          r.taskId === t.taskId &&
          !!run &&
          r.runId === run.runId &&
          r.kind === "note" &&
          ('supplemental' in r ? r.supplemental : r.data && typeof r.data === 'object' && !Array.isArray(r.data) && r.data.supplemental === true),
      );
      const resultReports = data.reports.filter(
        (r) =>
          r.taskId === t.taskId &&
          !!run &&
          r.runId === run.runId &&
          r.kind === "result",
      );
      // A supplement updates the report view, not the historical execution outcome.
      const report = supplementaryReports.at(-1) ?? resultReports.at(-1);
      const reportHistory = [...resultReports, ...supplementaryReports].filter(
        (r) => r.reportId !== report?.reportId,
      );

      const attention = this.ledger.taskActionState(t.taskId);
      const communication=this.ledger.checkins.communicationState(t.taskId);
      const resultReturn=communication.failure;
      const checkin=this.ledger.checkins.view(t.taskId);
      const responsibility=checkin.responsibility;
      const requiresUser=checkin.approvalRequired;
      const missingOwnerForFailure=checkin.category==="needs_owner" &&
        (t.state==="failed" || ["failed","partial","uncertain","blocked"].includes(run?.state??"") || run?.reviewStatus==="rejected" || run?.dispatchIssue?.kind==="needs_action");
      const capabilityBlocked=!!resultReturn || communication.deliveryBlocked || missingOwnerForFailure;
      const cancelled = t.state === "cancelled";
      const cancellationBlocker = cancelled && (communication.uncertain || communication.materialsPending);
      const cancellationReason = communication.uncertain ? "任务已取消，但执行结果仍未核实；请核实执行端停止及已有副作用" : "任务已取消，仍有待补交或核对的材料";
      const manual = t.state === "completed" ? t.manualCompletion : undefined;
      const materialRequest = manual?.requestMessageId
        ? (()=>{const row=this.db.prepare("SELECT data FROM demand_entity_facts WHERE kind='sessionMessage' AND task_id=? AND json_extract(data,'$.supplementFor')=? ORDER BY seq DESC LIMIT 1").get(t.taskId,manual.decisionId);return row?JSON.parse(String(row.data)) as FactMap['sessionMessage']:this.ledger.demandReads.fact('sessionMessage',manual.requestMessageId!);})()
        : undefined;
      const materialsStatus = !manual
        ? null
        : manual.materials !== "pending"
          ? "closed"
          : supplementaryReports.length
            ? "received"
            : materialRequest?.state === "failed"
              ? "failed"
              : materialRequest?.state === "uncertain"
                ? "uncertain"
                : "requested";
      const materialsLabel = {
        received: "已收到材料，待核对",
        requested: "已请求补交，等待回复",
        failed: "补交请求失败",
        uncertain: "补交回复未确认",
        closed: "已完成人工确认",
      }[materialsStatus ?? "closed"];


      const status = resultReturn
        ? "error"
        : manual
        ? "done"
        : cancelled
            ? communication.uncertain || communication.materialsPending
            ? "error"
            : communication.active
              ? "cancelling"
              : "cancelled"
          : t.state === "archived"
            ? "archived"
            : run?.dispatchIssue?.kind === "needs_action"
              ? "error"
            : workflowRunState === "needs_attention"
              ? "error"
            : t.state === "inbox" && dispatch?.state === "inbox"
              ? "queued"
              : attention.confirmationPending ||
                  run?.reviewStatus === "pending_user"
                ? "review"
                : run?.reviewStatus === "accepted"
                  ? "accepted"
                  : attention.handled
                  ? "handled"
                  : run?.reviewStatus === "rejected"
                    ? "error"
                    : run?.state === "succeeded" || t.state === "completed"
                      ? "done"
                      : ["failed", "partial", "uncertain", "blocked"].includes(
                            run?.state || "",
                          ) || t.state === "failed"
                        ? "error"
                        : run?.state === "running"
                          ? "running"
                          : run?.state === "cancelled"
                            ? "cancelled"
                            : !run && t.state === "ready" ? "draft" : "queued";
      const canCollapseInCoordinator=this.taskHasExecutionDetails(t,run);
      return {
        id: t.taskId,
        showInCoordinator:!canCollapseInCoordinator||visibility==="primary",
        kind: t.kind,
        parentTaskId: t.parentTaskId ?? null,
        parentRunId: t.parentRunId ?? null,
        delegationDisplay: t.delegationDisplay?.mode ?? "task",
        observationOnly: t.kind === "observed" || !!run?.observationOnly,
        project: projectId || "unassigned",
        title: t.title,
        description: 'description' in t ? t.description : '',
        status,
        checkin:{...checkin,owner: t.dispatchOrigin?.kind === "session"
          ? {kind:"session",nodeId:t.dispatchOrigin.nodeId,sessionId:t.dispatchOrigin.sessionId,cwd:t.dispatchOrigin.cwd??null,
            model:t.dispatchOrigin.composition?.model??null,reasoningEffort:t.dispatchOrigin.composition?.reasoningEffort??null,preset:t.dispatchOrigin.composition?.preset??null}
          : t.dispatchOrigin ? {kind:"system",nodeId:t.dispatchOrigin.nodeId} : null,returnDelivery:resultReturn ? {messageId:resultReturn.messageId,state:resultReturn.state,reason:resultReturn.reply ?? "原会话回信需处理",nextAttemptAt:resultReturn.nextAttemptAt ?? null} : null,
        responsibility:{state:requiresUser || cancellationBlocker?"needs_user":responsibility?.state??(capabilityBlocked?"needs_user":status==="error"?"unreviewed":"none"),
          summary:requiresUser?"":cancellationBlocker?cancellationReason:responsibility?.summary??(capabilityBlocked?resultReturn?.reply??checkin.reason:status==="error"?"执行有异常，尚无负责会话对当前证据的处理声明":""),
          at:responsibility?.at??null,nodeId:responsibility?.nodeId??null,sessionId:responsibility?.sessionId??null}},
        actionVersion: attention.version,
        dispatchIssue: run?.dispatchIssue ?? null,
        canRepair: attention.canRepair,
        runId: run?.runId ?? null,
        revision:t.revision??1,
        workflowBinding:(()=>{const binding=workflowBinding;return binding?{taskId:binding.taskId,projectId:binding.projectId,workflowId:binding.workflowId,revision:binding.revision}:null;})(),
        canRunDirect:!!this.db.prepare("SELECT task FROM pr_task_routes WHERE task=?").get(t.taskId),
        unreadResultCount:unreadCount,
        maxResultRetries:t.policy?.maxResultRetries??2,
        resultRetry:run?this.ledger.resultRetryInfo(run.runId):null,
        executionStartedAt: run?.executionStartedAt ?? null,
        executionEndedAt:
          run && !["queued", "running"].includes(run.state)
            ? run.updatedAt
            : null,
        canRequestStatus:
          !workflowBinding && run?.state === "running" && !run.cancellationRequested,
        progressRequest:
          data.attempts?.find((a) => a.attemptId === run?.currentAttemptId)
            ?.progressRequest ?? null,
        confirmationRevision: t.confirmation?.revision ?? 1,
        canHandle: attention.canHandle && !attention.handled,
        canConfirm:
          t.kind !== "observed" &&
          (attention.canHandle ||
            attention.canCancel ||
            manual?.materials === "pending"),
        canComplete:
          t.kind !== "observed" &&
          (attention.canHandle || manual?.materials === "pending"),
        canRequestMaterials:
          attention.canHandle &&
          !!data.attempts?.find(
            (a) =>
              a.attemptId === run?.currentAttemptId &&
              this.ledger
                .sessionMessageTargets(t.taskId)
                .some(
                  (s) =>
                    s.nodeId === a.nodeId &&
                    s.sessionId === a.sessionId &&
                    s.workspaceId,
                ),
          ),
        manualCompletion: manual ?? null,
        supplementaryReports,
        materialsStatus,
        materialsLabel: manual ? materialsLabel : null,
        reportHistory,
        reportSource: supplementaryReports.some(
          (r) => r.reportId === report?.reportId,
        )
          ? "supplement"
          : "execution",
        reportUpdatedAt: report?.recordedAt ?? null,
        canCancel: attention.canCancel,
        canRetry: attention.canRetry,
        retryDisabledReason: attention.canRetry
          ? null
          : attention.uncertain
            ? "执行结果不确定，请先核实执行端"
            : attention.active
              ? "已有等待接收或正在执行的记录，请勿重复执行"
              : attention.confirmationPending ||
                  run?.reviewStatus === "pending_user"
                ? "请先批准执行或审核结果"
                : run?.state === "partial"
                  ? "部分完成，请先明确剩余工作"
                  : t.state === "inbox"
                    ? "已在等待执行端接收，无需重复提交"
                    : "仅已结束且失败、受阻或审核未通过的任务可重新执行",
        conversationKind: projectId ? "project" : "temporary",
        canRestore: attention.handled && run?.reviewStatus !== "accepted",
        canReconcile: attention.canReconcile,
        confirmationPending: attention.confirmationPending,
        stateLabel: resultReturn
          ? "需处理 · 原会话未回信"
          : manual
          ? manual.materials === "pending"
            ? `已完成 · ${materialsLabel}`
            : "已完成 · 人工确认"
          : cancelled && communication.uncertain
            ? "取消待核实"
            : attention.confirmationPending
              ? "待批准执行"
              : run?.reviewStatus === "pending_user" && !cancelled
                ? "待审核结果"
                : run?.reviewStatus === "accepted" && !cancelled && t.state !== "archived"
                  ? "已验收"
                  : t.state === "inbox" && dispatch?.state === "inbox"
                  ? "等待执行端接收"
                  : run?.dispatchIssue?.kind === "needs_action"
                    ? "需处理"
                    : run?.dispatchIssue?.kind === "waiting"
                      ? "等待执行端目录"
                    : status === "error" && run?.reviewStatus === "rejected"
                      ? "审核未通过"
                    : status === "error" && run?.state === "partial" && !run.dispatchIssue
                      ? report ? "部分完成 · 报告已生成" : "部分完成"
                    : status === "error" && run?.state === "failed" ? "执行失败"
                    : status === "error" && run?.state === "blocked" ? "执行受阻"
                    : status === "error" && run?.state === "uncertain" ? "结果待核实"
                    : run?.state === "queued"
                    ? "待领取"
                    : null,
        runStatus:
          run?.state === "cancelled"
            ? "cancelled"
            : run?.state === "succeeded"
              ? "done"
              : run?.state === "running"
                ? "running"
                : [
                      "failed",
                      "cancelled",
                      "partial",
                      "uncertain",
                      "blocked",
                    ].includes(run?.state || "")
                  ? "error"
                  : "queued",
        resultStatus: report
          ? manual
            ? materialsStatus === "received"
              ? "review"
              : "done"
            : run?.reviewStatus === "pending_user" && !cancelled
              ? "review"
              : run?.reviewStatus === "accepted"
                ? "accepted"
                : run?.state === "succeeded"
                  ? "done"
                  : "error"
          : "queued",
        runState: run?.state ?? null,
        node: run?.route?.nodeId || (run?.observationOnly ? "来源执行（仅观察）" : "待选择执行端"),
        model: run?.route?.model || (run?.observationOnly ? "来源未声明" : "待选择"),
        effort: run?.route?.reasoningEffort || "默认",
        report:
          (report && 'body' in report ? report.body : '') ||
          (() => {
            const settled = data.events.findLast(
              (event) =>
                event.runId === run?.runId && event.type === "run.settled",
            );
            const detail = settled && 'detail' in settled ? settled.detail : settled && 'summary' in settled ? {summary:settled.summary} : undefined;
            const summary =
              detail && typeof detail === "object" && !Array.isArray(detail)
                ? detail.summary
                : undefined;
            return typeof summary === "string"
              ? `执行回执：${summary}`
              : "尚未收到执行报告";
          })(),
        reportId: report?.reportId || null,
        artifact: report?.title || "等待执行报告",
        time: t.updatedAt,
        returnedAt: run && !["queued", "running"].includes(run.state) ? data.events.findLast(event => event.runId === run.runId && event.type === "run.settled")?.at ?? null : null,
        run: run?.runId || "待创建",
        nativeState: t.state,
        dispatchState: dispatch?.state ?? null,
        recommendation: dispatch ? JSON.parse(dispatch.candidates) : [],
        candidateChecks: dispatch ? JSON.parse(dispatch.attempted) : [],
        reviewStatus: run?.reviewStatus || null,
      };
  }
  snapshot() {
    return this.ledger.checkins.withReadScope(() => this.snapshotWithCheckins());
  }
  private snapshotWithCheckins() {
    const wb = this.workbench.snapshot(),
      data = this.ledger.snapshot();
    const presentation=new Map(this.db.prepare("SELECT task,visibility FROM pr_task_presentation").all().map(row=>[String(row.task),String(row.visibility)]));
    const readReports=new Map(this.db.prepare("SELECT report,version,read_at FROM pr_report_reads").all().map(row=>[JSON.stringify([row.report,row.version]),String(row.read_at)]));
    const reading=(report:Report)=>{const contentVersion=reportReadingVersion(report),readAt=readReports.get(JSON.stringify([report.reportId,contentVersion]))??null;return {contentVersion,readAt,unread:report.kind==="result"&&!readAt};};
    const reportReadings=new Map(data.reports.map(report=>[report.reportId,reading(report)]));
    const unreadByTask=new Map<string,number>();
    for(const report of data.reports)if(reportReadings.get(report.reportId)?.unread)unreadByTask.set(report.taskId,(unreadByTask.get(report.taskId)??0)+1);
    const projectCollaborations = this.collaboration?.collaborationSummaries() ?? [];
    const runtimes = new Map(
      (
        this.db
          .prepare("SELECT * FROM pr_projects")
          .all() as unknown as ProjectRow[]
      ).map((p) => [p.id, p]),
    );
    const taskProjects = new Map(
      wb.backlogTasks.map((link) => [
        link.taskId,
        wb.backlogs.find((b) => b.backlogId === link.backlogId)?.projectId,
      ]),
    );
    for (const t of data.tasks) {
      let parent = t.parentTaskId;
      const seen = new Set<string>();
      while (!taskProjects.get(t.taskId) && parent && !seen.has(parent)) {
        seen.add(parent);
        if (taskProjects.get(parent)) taskProjects.set(t.taskId, taskProjects.get(parent));
        parent = data.tasks.find(x => x.taskId === parent)?.parentTaskId;
      }
    }
    const projects = wb.projects.map((p) => {
      const collaboration = projectCollaborations.find(c => c.projectId === p.projectId);
      const binding = this.projectWorkspace(p.projectId);
      const runtime = runtimes.get(p.projectId),
        workspace = wb.projectWorkspaces.find(
          (w) => w.projectId === p.projectId && w.isDefault,
        );
      return {
        id: p.projectId,
        title: p.title,
        description: p.description,
        goal: p.goal,
        next: p.nextStep || "继续项目工作",
        stage:
          runtime?.state === "ready"
            ? "正在推进"
            : runtime
              ? "准备工作区"
              : collaboration ? "会话协作" : "历史项目",
        workspaceNodeId: binding?.nodeId ?? this.nodeId,
        coordinatorWorkspace: runtime?.cwd ?? null,
        workspace:
          binding?.path || runtime?.cwd || collaboration?.cwd ||
          (data.workspaces ?? []).find(
            (w) => w.workspaceId === workspace?.workspaceId,
          )?.path ||
          "未绑定",
        session: runtime?.generation || 0,
        sessionId: runtime?.session || null,
        context: 0,
        phase: p.state,
        messages: [],
        canChat: runtime?.state === "ready",
        canConfigure: !!runtime,
        executionSettings: runtime ? this.ledger.projectExecutionSettings.read(p.projectId) : null,
      };
    });
    const dispatches = new Map(
      (
        this.db.prepare("SELECT * FROM pr_dispatch").all() as unknown as {
          task: string;
          candidates: string;
          state: string;
          attempted: string;
        }[]
      ).map((r) => [r.task, r]),
    );
    const taskSystem=this.ctx.get("taskSystem") as TaskSystemService | undefined;
    const workflowSnapshot=taskSystem?.workflows.snapshot();
    const workflowDefinitionView=(definition:import('./workflow-contracts.js').WorkflowDefinition)=>this.publicWorkflowDefinition(definition);
    const workflowBindings=workflowSnapshot?.taskBindings??[];
    const tasks = data.tasks.map(t => this.presentTask(t, {data,dispatch:dispatches.get(t.taskId),projectId:taskProjects.get(t.taskId),visibility:presentation.get(t.taskId),
      workflowRunState:workflowSnapshot?.runs.find(flow=>flow.runId===data.runs.findLast(run=>run.taskId===t.taskId)?.runId)?.state,
      workflowBinding:workflowBindings.find(binding=>binding.taskId===t.taskId),unreadCount:unreadByTask.get(t.taskId)??0}));
    const taskById=new Map(data.tasks.map(task=>[task.taskId,task])),runById=new Map(data.runs.map(run=>[run.runId,run]));
    const projectedTasks=new Map(tasks.map(task=>[task.id,task]));
    const attentionByRoot=new Map<string,{taskId:string;runId:string|null;parentRunId:string|null;parentCreatedAt:string|null;state:string;node:string;summary:string}[]>();
    for(const run of data.runs){
      const task=projectedTasks.get(run.taskId);
      if(!task||task.showInCoordinator||!task.parentTaskId||run.reviewStatus==="accepted")continue;
      if(run.reviewStatus!=="pending_user"&&run.reviewStatus!=="rejected"&&!(run.runId===task.runId&&task.status==="error"))continue;
      // A newer successful Run does not resolve an older Run's source gap.
      if(run.runId===task.runId&&task.status==="handled")continue;
      let ancestor=taskById.get(task.parentTaskId);const seen=new Set<string>();
      while(ancestor?.parentTaskId&&!seen.has(ancestor.taskId)){seen.add(ancestor.taskId);ancestor=taskById.get(ancestor.parentTaskId);}
      if(!ancestor)continue;
      const parentRunId=run.parentRunId??task.parentRunId,parent=parentRunId?runById.get(parentRunId):undefined,rows=attentionByRoot.get(ancestor.taskId)??[];
      rows.push({taskId:task.id,runId:run.runId,parentRunId:parentRunId??null,parentCreatedAt:parent?.createdAt??null,state:run.state,node:run.route?.nodeId??task.node,summary:this.attentionSummary(run)});
      attentionByRoot.set(ancestor.taskId,rows);
    }
    // Explicit public views only. Never expose Run.configuration or provider credentials.
    return {
      settings: this.settings(),
      workflowDefinitions:(workflowSnapshot?.definitions??[]).map(workflowDefinitionView),
      workflowRuns:(workflowSnapshot?.runs??[]).map(flow=>({workflowRunId:flow.workflowRunId,workflowId:flow.workflowId,projectId:flow.projectId??null,taskId:flow.taskId??null,runId:flow.runId??null,definitionRevision:flow.definitionRevision,title:flow.title,createdAt:flow.createdAt,state:flow.state,definition:workflowDefinitionView(flow.definition),dispatches:flow.dispatches??[],steps:flow.steps.map(step=>this.publicWorkflowStep(step))})),
      viewContext: {role:"planner",scope:"all",nodeId:this.nodeId,observedAt:data.generatedAt},
      projectCollaborations,
      projectRegistrations: (data.projectRegistrations ?? []).map(r => ({
        registrationId:r.registrationId,projectId:r.projectId,namespace:r.namespace,mode:r.mode,
        sourceRevision:r.sourceRevision,observedAt:r.observedAt,staleAfterMs:r.staleAfterMs,
        origin:{harness:r.origin.harness},central:r.central,
        unknownOriginalTimes:r.packet.project.createdAt===null,
        sourceAcceptance:r.packet.outcomes.map(o=>({title:o.title,acceptance:o.acceptance})),
        artifactAvailability:r.packet.artifacts.map(a=>({uri:a.uri,availability:a.availability})),
      })),
      attempts: (data.attempts ?? []).map(a=>({attemptId:a.attemptId,taskId:a.taskId,runId:a.runId,nodeId:a.nodeId,fence:a.fence,state:a.state,sessionId:a.sessionId,executionId:a.executionId})),
      projects,
      tasks:tasks.map(task=>({...task,childAttention:attentionByRoot.get(task.id)??[]})),
      nodes: this.ledger.nodeStatuses().map((n) => ({
        nodeId: n.nodeId,
        displayName: n.nodeId === this.nodeId ? taskSystem?.config.nodeDisplayName?.trim() || n.nodeId : n.nodeId,
        state: n.state,
        availableSlots: n.availableSlots ?? null,
      })),
      runs: data.runs.map((r) => {
        // Only this Run's current attempt result carries executor diagnostics.
        // Notes, older attempts and historical source reports cannot claim a live runtime.
        const candidate = !r.observationOnly && r.route?.backend
          ? data.reports.findLast(report => report.runId === r.runId && report.attemptId === r.currentAttemptId && report.kind === "result")?.data
          : undefined;
        const evidence = candidate && typeof candidate === "object" && !Array.isArray(candidate) && candidate.backend === r.route?.backend ? candidate : {};
        const diagnostic = (key: string) => typeof evidence[key] === "string" && evidence[key].length <= 256 ? evidence[key] : null;
        return {
        retryPrompt: (r.contextNotes ?? []).flatMap(note => {
          const report = data.reports.find(report => report.reportId === (typeof note === "string" ? note : note.reportId));
          const metadata = report?.data;
          return metadata && typeof metadata === "object" && !Array.isArray(metadata) && metadata.actor === "operator:task-center" && typeof metadata.retryPrompt === "string" ? [metadata.retryPrompt] : [];
        }).at(-1) ?? null,
        inputSnapshot: r.intentSnapshot ? {
          title:r.intentSnapshot.title,description:r.intentSnapshot.description,goal:r.intentSnapshot.goal??null,
          project:r.projectContext?.project??null,
          criteria:r.intentSnapshot.acceptanceCriteria,
          notes:(r.contextNotes??[]).flatMap(note=>{const report=data.reports.find(x=>x.reportId===(typeof note==='string'?note:note.reportId));return report?[{id:report.reportId,title:report.title,body:report.body}]:[]}),
        } : null,
        settlementSummary: (() => {const d=data.events.findLast(e=>e.runId===r.runId&&e.type==="run.settled")?.detail;return d&&typeof d==="object"&&!Array.isArray(d)&&typeof d.summary==="string"?d.summary:null;})(),
        diagnosticReport: (() => {const d=data.reports.findLast(x=>x.runId===r.runId&&["note","progress"].includes(x.kind)&&x.schemaId==="execution-diagnostic.v1");return d?{id:d.reportId,title:d.title,body:d.body}:null;})(),
        executionStartedAt:r.executionStartedAt??null,
        executionEndedAt:["queued","running"].includes(r.state)?null:r.updatedAt,
        runtimeVersion: diagnostic("cliVersion"),
        runtimeSource: diagnostic("cliSource"),
        actualModel: diagnostic("verifiedModel"),
        actualReasoningEffort: diagnostic("verifiedReasoningEffort"),
        productThreadId: diagnostic("productThreadId"),
        id: r.runId,
        occurrenceId: r.occurrenceId ?? null,
        createdAt: r.createdAt,
        parentRunId:r.parentRunId ?? null,
        parentTaskId:data.tasks.find(t=>t.taskId===r.taskId)?.parentTaskId ?? null,
        outcome:r.outcome ?? null,
        observationOnly:!!r.observationOnly,
        executionDriver:(r.configuration&&typeof r.configuration==="object"&&!Array.isArray(r.configuration)&&r.configuration.workflowInvocation?"workflow":r.observationOnly ? "source" : r.route?.backend ? "official-codex" : "dsh"),
        reasoningEffort:r.route?.reasoningEffort ?? null,
        sessionIds:r.sessionIds,
        taskId: r.taskId,
        state: r.state,
        node: r.route?.nodeId || null,
        model: r.route?.model || null,
        reviewStatus: r.reviewStatus ?? null,
      }; }),
      reports: data.reports.map((r) => ({
        id: r.reportId,
        ...reportReadings.get(r.reportId),
        hasHtmlPresentation:!!reportHtmlPresentation(r),
        kind: r.kind,
        taskId: r.taskId,
        runId: r.runId,
        title: r.title,
        body: r.body,
        workflowOutputs: r.workflowOutputs ?? [],
      })),
      artifacts: wb.artifacts.map((a) => ({ id: a.artifactId, ...a })),
      milestones: wb.milestones,
      schedules: (data.schedules ?? []).map((s) => ({
        scheduleId:s.scheduleId,taskId:s.taskId,title:data.tasks.find(t=>t.taskId===s.taskId)?.title??s.scheduleId,
        project:taskProjects.get(s.taskId)??"unassigned",enabled:s.enabled,revision:s.revision??1,retiredAt:s.retiredAt??null,
        intervalMs:s.intervalMs??null,cron:s.cron??null,timeZone:s.timeZone??null,nextDueAt:s.nextDueAt,
        overlap:s.overlap,misfire:s.misfire??"once",node:s.route?.nodeId??null,model:s.route?.model??null,
        blocked:["cancelled","archived"].includes(data.tasks.find(t=>t.taskId===s.taskId)?.state??""),
        occurrences:this.ledger.scheduleHistory(s.scheduleId),
      })),
      scheduleRuntime:{enabled:!!(this.ctx.get("taskSystem") as {config?:{schedulerEnabled?:boolean;keepAlive?:boolean}}|undefined)?.config?.schedulerEnabled,
        ticking:!!(this.ctx.get("taskSystem") as {config?:{keepAlive?:boolean}}|undefined)?.config?.keepAlive},
      workspaceOptions: this.workspaceOptions(),
      sampledAt: now(),
    };
  }
  createDirectTask(input:{commandId:string;projectId:string;title:string;description:string;routeId:string;start:boolean;expectedExecutionMs?:number}) {
    this.authorize();
    if(input.expectedExecutionMs!==undefined)ExpectedExecutionMs.parse(input.expectedExecutionMs);
    const created=this.ledger.managementCommand(input.commandId,"project-agent-task",input,()=>{
      const project=this.db.prepare("SELECT project_id projectId,goal FROM wb_projects WHERE project_id=? AND state<>'archived'").get(input.projectId);
      if(!project)throw new TaskError("NOT_FOUND","Project unavailable");
      const selected=new ScheduledPlans(this.ledger).options().routes.find(r=>r.id===input.routeId);
      if(!selected)throw new TaskError("CONFLICT","Execution route changed; refresh before creating a task");
      const task=this.ledger.prepareWorkflowTask({title:input.title,description:input.description,tags:["project-task"],...(selected.route.backend?{policy:{allowedBackends:[selected.route.backend]}}:{})});
      const backlogId=`direct-backlog:${input.projectId}`;
      this.db.prepare("INSERT OR IGNORE INTO wb_backlogs(backlog_id,revision,project_id,title,goal,state,priority,criteria) VALUES(?,1,?,'项目任务',?,'open','normal','[]')").run(backlogId,input.projectId,String(project.goal));
      this.db.prepare("INSERT INTO wb_backlog_tasks(backlog_id,task_id) VALUES(?,?)").run(backlogId,task.taskId);
      this.db.prepare("INSERT INTO pr_task_routes(task,route,expected_execution_ms) VALUES(?,?,?)").run(task.taskId,canonical(selected.route),input.expectedExecutionMs??null);
      return {taskId:task.taskId};
    });
    const run=input.start?this.runDirectTask({commandId:`project-task-start:${input.commandId}`,taskId:created.taskId}):null;
    return {taskId:created.taskId,...(run?{runId:run.runId}:{})};
  }
  runDirectTask(input:{commandId:string;taskId:string;expectedExecutionMs?:number}) {
    this.authorize();
    const row=this.db.prepare("SELECT route,expected_execution_ms FROM pr_task_routes WHERE task=?").get(input.taskId);
    if(!row)throw new TaskError("NOT_FOUND","Task execution settings unavailable");
    const route=JSON.parse(String(row.route)) as import("./contracts.js").ExecutionRoute;
    this.ledger.validateRoute(route);
    const expectedExecutionMs=input.expectedExecutionMs ?? (row.expected_execution_ms===null?undefined:Number(row.expected_execution_ms));
    if(expectedExecutionMs!==undefined)ExpectedExecutionMs.parse(expectedExecutionMs);
    return this.ledger.createRun(input.commandId,{taskId:input.taskId,route,...(expectedExecutionMs!==undefined?{expectedExecutionMs}:{})}).value;
  }
  scheduleOptions() { this.authorize(); return new ScheduledPlans(this.ledger).options(); }
  createScheduledPlan(input:unknown) { this.authorize(); return new ScheduledPlans(this.ledger).create(input); }
  controlScheduledPlan(input:unknown) { this.authorize(); return new ScheduledPlans(this.ledger).control(input); }
  /** Central authority projection: authenticated peer selects its own node scope. */
  snapshotForNode(nodeId: string) {
    const all = this.snapshot(), raw = this.ledger.snapshot(), wb = this.workbench.snapshot();
    const projectIds = new Set(wb.projectWorkspaces.filter(w=>w.nodeId===nodeId).map(w=>w.projectId));
    for (const c of all.projectCollaborations) if (c.ownerNodeId === nodeId) projectIds.add(c.projectId);
    const ownedProjects = new Set(all.projectCollaborations.filter(c => c.ownerNodeId === nodeId).map(c => c.projectId));
    const workspaceIds = new Set((raw.workspaces ?? []).filter(w=>w.nodeId===nodeId).map(w=>w.workspaceId));
    const ids = new Set<string>();
    for (const t of all.tasks) if (ownedProjects.has(t.project)) ids.add(t.id);
    for(const s of raw.schedules??[]) if(s.route?.nodeId===nodeId) ids.add(s.taskId);
    for(const r of raw.runs) if(r.route?.nodeId===nodeId) ids.add(r.taskId);
    for(const a of raw.attempts ?? []) if(a.nodeId===nodeId) ids.add(a.taskId);
    for(const t of raw.tasks) if(t.workspaceId && workspaceIds.has(t.workspaceId)) ids.add(t.taskId);
    let changed=true;
    while(changed){changed=false;for(const t of raw.tasks)if(t.parentTaskId&&ids.has(t.parentTaskId)&&!ids.has(t.taskId)){ids.add(t.taskId);changed=true;}}
    // Ancestors supply context, without granting visibility into unrelated sibling branches.
    for(const taskId of [...ids]){let t=raw.tasks.find(t=>t.taskId===taskId);const seen=new Set<string>();while(t?.parentTaskId&&!seen.has(t.parentTaskId)){seen.add(t.parentTaskId);ids.add(t.parentTaskId);t=raw.tasks.find(x=>x.taskId===t!.parentTaskId);}}
    const tasks=all.tasks.filter(t=>ids.has(t.id)).map(t=>({...t,childAttention:t.childAttention.filter(row=>ids.has(row.taskId)),canHandle:false,canConfirm:false,canComplete:false,canRequestMaterials:false,canCancel:t.canCancel && raw.tasks.some(task=>task.taskId===t.id && task.dispatchOrigin?.kind==="session" && task.dispatchOrigin.nodeId===nodeId),canRetry:false,canRestore:false,canReconcile:false,canRequestStatus:t.canRequestStatus && raw.tasks.some(task=>task.taskId===t.id && task.dispatchOrigin?.kind==="session" && task.dispatchOrigin.nodeId===nodeId)}));
    for(const t of tasks)if(t.project!=="unassigned")projectIds.add(t.project);
    const runs=all.runs.filter(r=>ids.has(r.taskId)),runIds=new Set(runs.map(r=>r.id));
    return {...all,workspaceOptions:{nodeId,roots:[],workspaces:[]},settings:{enabled:false},projects:all.projects.filter(p=>projectIds.has(p.id)).map(p=>({...p,canChat:!!p.sessionId && !!this.nativeSession(p.sessionId),sessionId:p.sessionId && this.nativeSession(p.sessionId) ? p.sessionId : null})),tasks,runs,
      attempts:all.attempts.filter(a=>runIds.has(a.runId)),reports:all.reports.filter(r=>ids.has(r.taskId)),
      artifacts:all.artifacts.filter(a=>a.taskId&&ids.has(a.taskId)),milestones:all.milestones.filter(m=>projectIds.has(m.projectId)),schedules:all.schedules.filter(s=>ids.has(s.taskId)),
      projectCollaborations:all.projectCollaborations.filter(c=>c.ownerNodeId===nodeId),
      projectRegistrations:all.projectRegistrations.filter(r=>projectIds.has(r.projectId)),
      workflowDefinitions:all.workflowDefinitions.filter(flow=>flow.projectId&&projectIds.has(flow.projectId)),
      workflowRuns:all.workflowRuns.filter(flow=>flow.taskId&&ids.has(flow.taskId)).map(flow=>({...flow,steps:flow.steps.filter(step=>step.nodeId===nodeId||step.taskId&&ids.has(step.taskId))})),
      nodes:all.nodes.filter(n=>n.nodeId===nodeId||runs.some(r=>r.node===n.nodeId)),
      viewContext:{role:"executor",scope:"node",nodeId,observedAt:all.sampledAt},
    };
  }
  async close() {
    await Promise.allSettled([...this.placementHandles].map(handle => handle.dispose()));
    this.placementHandles.clear();
    this.accepting = false;
    await Promise.allSettled(this.resultRetries.values());
    await Promise.allSettled([...this.creations.values()].map((j) => j.done));
    for (const job of this.jobs.values()) job.abort.abort();
    await Promise.allSettled([...this.jobs.values()].map((j) => j.done));
  }
}

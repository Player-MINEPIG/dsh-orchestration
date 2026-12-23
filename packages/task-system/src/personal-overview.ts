import { createHash } from "node:crypto";
import { manualOrder, sortedProjects, sortInput } from "./personal-order.js";
import { groupInput, projectDomains } from "./personal-domains.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { TaskError } from "./ledger.js";

const key = z.string().min(1).max(180);
export const personalOverview = z.strictObject({
  sort: sortInput.optional(),
  groups: groupInput.optional(),
  detail: z.boolean().optional(),
  project: key.optional(),
  search: z.string().max(500).optional(),
  page: z.number().int().nonnegative().default(0),
});
export type Leaf = {
  id: string;
  title: string;
  project: string;
  personal: boolean;
  revision: number;
  parent: string | null;
  action: string | null;
  due: string | null;
  done: boolean;
  completed: string | null;
  running: boolean;
  unstarted: boolean;
  branches: string[];
  milestones: string[];
};
type Group = { id: string; title: string };
type Project = Group & {
  caption: string;
  domains?: string[];
  domainCount?: number;
  branches: Group[];
  milestones: (Group & { branches: string[] })[];
};

function phase(t: Leaf) {
  if (t.done) return "done";
  if (t.action) return "mine";
  if (t.running) return "running";
  return t.unstarted ? "unstarted" : "waiting";
}

function summarize(rows: Leaf[]) {
  const counts = { done: 0, mine: 0, running: 0, unstarted: 0, waiting: 0 };
  for (const row of rows) counts[phase(row)]++;
  const open = rows
    .filter((t) => !t.done)
    .sort((a, b) =>
      (a.due ?? "9999-12-31").localeCompare(b.due ?? "9999-12-31"),
    );
  const focus =
    open.find((t) => t.action) ?? open.find((t) => t.running) ?? open[0];
  return {
    total: rows.length,
    done: counts.done,
    counts,
    due: open[0]?.due ?? null,
    focus: focus
      ? { title: focus.title, action: focus.action, phase: phase(focus) }
      : null,
  };
}

export function progress(
  project: Project,
  tasks: Leaf[],
  now: string,
  days: number,
) {
  const all = new Map(tasks.map((t) => [t.id, t]));
  const parents = new Set(tasks.map((t) => t.parent));
  const leaves = [...all.values()]
    .filter((t) => !parents.has(t.id))
    .map((t) => {
      // Membership flows down the business tree. An execution step is never a business child.
      const branches = new Set(t.branches),
        milestones = new Set(t.milestones),
        seen = new Set([t.id]);
      let parent = t.parent;
      while (parent && !seen.has(parent)) {
        seen.add(parent);
        const row = all.get(parent);
        if (!row) break;
        row.branches.forEach((id) => branches.add(id));
        row.milestones.forEach((id) => milestones.add(id));
        parent = row.parent;
      }
      for (const milestone of project.milestones) {
        if (milestone.branches.some((b) => branches.has(b)))
          milestones.add(milestone.id);
      }
      return { ...t, branches: [...branches], milestones: [...milestones] };
    });
  const cutoff = Date.parse(now) - days * 86400000;
  const selected = leaves.filter((t) =>
    project.milestones.length
      ? t.milestones.length > 0
      : t.done
        ? !!t.completed &&
          Date.parse(t.completed) >= cutoff &&
          Date.parse(t.completed) <= Date.parse(now)
        : !!t.action ||
          t.running ||
          (t.unstarted && !!t.due && t.due < now.slice(0, 10)),
  );
  const groups = (kind: "branches" | "milestones") =>
    project[kind].map((group) => {
      const rows = selected.filter((t) => t[kind].includes(group.id));
      return {
        id: group.id,
        title: group.title,
        ...summarize(rows),
        ids: rows.map((t) => t.id),
      };
    });
  const branches = groups("branches").filter((b) => b.ids.length);
  const other = selected.filter(
    (t) => !branches.some((b) => b.ids.includes(t.id)),
  );
  if (other.length)
    branches.push({
      id: "",
      title: "未分组",
      ...summarize(other),
      ids: other.map((t) => t.id),
    });
  const summary = summarize(selected);
  const namedBranches = branches.filter((b) => b.id);
  const caption =
    namedBranches.length > 1
      ? namedBranches
          .slice(0, 3)
          .map((b) => b.title)
          .join("、")
          .slice(0, 120) + (namedBranches.length > 3 ? "…" : "")
      : project.caption;
  // A scheduled future start is not active yet, but its deadline is still useful.
  if (!project.milestones.length) summary.due = summarize(leaves).due;
  return {
    summary: {
      id: project.id,
      title: project.title,
      caption,
      domains: project.domains ?? [],
      domainCount: project.domainCount ?? 0,
      ...summary,
      missing: leaves.filter((t) => t.done && !t.completed).length,
      active: project.milestones.length,
    },
    branches,
    milestones: groups("milestones"),
    tasks: selected,
  };
}

type Rollup = ReturnType<typeof progress>;
const pageSize = 20;
const publicGroup = ({ ids, ...group }: Rollup["branches"][number]) => group;

// The manual-order revision does not change when a task is renamed or regrouped.
function detailVersion(row: Rollup) {
  return createHash("sha256").update(JSON.stringify(row)).digest("base64url");
}

// Reuse the rollup already computed for this page. Keep the optional preview
// small enough for the remote steward and never send a partial group as complete.
function previews(rows: Rollup[], listBytes: number) {
  // Reserve space for a detailVersion field on every row that may need paging.
  let remaining = Math.min(24 * 1024, 96 * 1024 - listBytes) - 64 * rows.length;
  const take = (value: unknown) => {
    const bytes = Buffer.byteLength(JSON.stringify(value)) + 16;
    if (bytes > remaining) return false;
    remaining -= bytes;
    return true;
  };
  // Reserve space for branch headers before spending any on leaf tasks.
  const visible = rows.map((row) => {
    if (row.branches.length > pageSize || row.milestones.length > pageSize)
      return;
    const groups = {
      branches: row.branches.map(publicGroup),
      milestones: row.milestones.map(publicGroup),
    };
    return take(groups) ? groups : undefined;
  });
  return rows.map((row, i) => {
    const groups = visible[i];
    if (groups && row.tasks.length <= pageSize && take(row.tasks))
      return { preview: { ...groups, tasks: row.tasks } };
    return {
      ...(groups && { preview: groups }),
      detailVersion: detailVersion(row),
    };
  });
}

function links(db: DatabaseSync, sql: string) {
  const values = new Map<string, string[]>();
  for (const row of db.prepare(sql).all()) {
    const id = String(row.id),
      ids = values.get(id) ?? [];
    ids.push(String(row.target));
    values.set(id, ids);
  }
  return values;
}

// Caller holds the ledger's current read transaction. Only the owner's steward can
// combine private items and cross-project business metadata.
export function overview(db: DatabaseSync, now: string, input: unknown) {
  const q = personalOverview.parse(input);
  const days = Number(
    db.prepare("SELECT days FROM personal_preferences WHERE id=1").get()
      ?.days ?? 7,
  );
  const projects = new Map<string, Project>();
  for (const p of db
    .prepare(
      "SELECT project_id id,title,substr(coalesce(nullif(trim(description),''),goal),1,120) caption FROM wb_projects WHERE (? IS NULL OR project_id=?) AND instr(lower(title||' '||description||' '||goal),lower(?))>0 ORDER BY created_at,project_id",
    )
    .all(q.project ?? null, q.project ?? null, q.search ?? "")) {
    const id = String(p.id);
    projects.set(id, {
      id,
      title: String(p.title),
      caption: String(p.caption),
      branches: [],
      milestones: [],
    });
  }
  const tasks = new Map<string, Leaf[]>();
  const add = (row: Leaf) => {
    const list = tasks.get(row.project) ?? [];
    list.push(row);
    tasks.set(row.project, list);
  };
  const milestoneBranches = links(
    db,
    "SELECT milestone_id id,backlog_id target FROM wb_milestone_backlogs",
  );
  const membership = links(
    db,
    "SELECT l.task_id id,l.milestone_id target FROM wb_milestone_tasks l JOIN wb_milestones m USING(milestone_id) WHERE m.state='active'",
  );
  const branches = links(
    db,
    "SELECT l.task_id id,l.backlog_id target FROM wb_backlog_tasks l JOIN wb_backlogs b USING(backlog_id) WHERE b.state NOT IN ('cancelled','archived')",
  );
  const owners = new Map<string, string>();
  for (const m of db
    .prepare(
      "SELECT milestone_id id,title,project_id FROM wb_milestones WHERE state='active' ORDER BY rowid",
    )
    .all()) {
    const id = String(m.id),
      project = String(m.project_id);
    owners.set(id, project);
    projects.get(project)?.milestones.push({
      id,
      title: String(m.title),
      branches: milestoneBranches.get(id) ?? [],
    });
  }
  for (const b of db
    .prepare(
      "SELECT backlog_id id,title,project_id FROM wb_backlogs WHERE state NOT IN ('cancelled','archived') ORDER BY rowid",
    )
    .all()) {
    projects
      .get(String(b.project_id))
      ?.branches.push({ id: String(b.id), title: String(b.title) });
  }
  for (const t of db
    .prepare(
      "SELECT * FROM personal_todos WHERE project IS NOT NULL AND (? IS NULL OR project=?)",
    )
    .all(q.project ?? null, q.project ?? null)) {
    add({
      id: String(t.id),
      title: String(t.title),
      personal: true,
      revision: Number(t.revision),
      project: String(t.project),
      parent: null,
      action: t.completed ? null : String(t.action),
      due: t.due ? String(t.due) : null,
      done: !!t.completed,
      completed: t.completed ? String(t.completed) : null,
      running: false,
      unstarted: false,
      branches: t.branch ? [String(t.branch)] : [],
      milestones: [],
    });
  }
  const event = db.prepare(
    "SELECT json_extract(data,'$.at') at FROM demand_entity_facts WHERE kind='event' AND run_id=? AND json_extract(data,'$.type')=? ORDER BY seq DESC LIMIT 1",
  );
  for (const row of db
    .prepare(
      `SELECT d.id,d.title,d.project,d.status,d.responsibility,json_extract(f.data,'$.targetAt') due,
 json_extract(d.data,'$.runId') runId,json_extract(d.data,'$.manualCompletion.decidedAt') decided,
 json_extract(d.data,'$.reviewStatus') reviewStatus,json_extract(d.data,'$.confirmationPending') confirmationPending,
 json_extract(d.data,'$.checkin.responsibility.at') declared,json_extract(d.data,'$.revision') revision,
 json_extract(d.data,'$.parentTaskId') parentTaskId,json_extract(d.data,'$.executionStartedAt') executionStartedAt
 FROM demand_task_display d JOIN demand_entity_facts f ON f.kind='task' AND d.id=f.id
 LEFT JOIN demand_entity_facts r ON r.kind='run' AND r.id=json_extract(d.data,'$.runId')
 WHERE (? IS NULL OR d.project=? OR d.project='unassigned')
 AND coalesce(json_extract(r.data,'$.workflow'),0)=0
 AND coalesce(json_extract(d.data,'$.observationOnly'),0)=0
 AND coalesce(json_extract(d.data,'$.delegationDisplay'),'task')<>'step'
 AND d.status NOT IN ('archived','cancelled','observed') AND f.state NOT IN ('candidate','cancelled','archived') ORDER BY d.seq`,
    )
    .all(q.project ?? null, q.project ?? null)) {
    const t = row;
    const id = String(row.id),
      direct = membership.get(id) ?? [];
    const project =
      row.project === "unassigned"
        ? owners.get(direct[0] ?? "")
        : String(row.project);
    if (!project || !projects.has(project)) continue;
    const done = t.status === "accepted" || t.status === "done";
    const at = done
      ? (t.decided ??
        (t.runId
          ? event.get(
              t.runId,
              t.status === "accepted" ? "run.reviewed" : "run.settled",
            )?.at
          : null))
      : null;
    const action =
      done || row.responsibility !== "needs_user"
        ? null
        : t.reviewStatus === "pending_user"
          ? "验收"
          : t.confirmationPending
            ? "授权"
            : t.declared
              ? "解阻"
              : null;
    add({
      id,
      title: String(row.title).slice(0, 240),
      revision: Number(t.revision),
      project,
      personal: false,
      parent: t.parentTaskId ? String(t.parentTaskId) : null,
      action,
      due: row.due ? String(row.due).slice(0, 10) : null,
      done,
      completed: at ? String(at) : null,
      running: t.status === "running",
      unstarted:
        !t.executionStartedAt && ["draft", "queued"].includes(String(t.status)),
      branches: branches.get(id) ?? [],
      milestones: direct.filter((m) => owners.get(m) === project),
    });
  }
  const { groups, filter } = projectDomains(
    db,
    projects,
    q.groups,
    pageSize,
    q.project,
  );
  const rows = [...projects.values()].map((p) =>
    progress(p, tasks.get(p.id) ?? [], now, days),
  );
  if (q.project) {
    const result = rows[0];
    if (!result) throw new TaskError("NOT_FOUND", "项目不存在");
    if (!q.detail) return { summary: result.summary, days };
    const start = q.page * pageSize;
    return {
      summary: result.summary,
      detailVersion: detailVersion(result),
      days,
      tasks: result.tasks.slice(start, start + pageSize),
      branches: result.branches.slice(start, start + pageSize).map(publicGroup),
      milestones: result.milestones
        .slice(start, start + pageSize)
        .map(publicGroup),
      pages: Math.ceil(
        Math.max(
          result.tasks.length,
          result.branches.length,
          result.milestones.length,
        ) / pageSize,
      ),
    };
  }
  const order = manualOrder(db);
  const sorted = sortedProjects(
    rows.map((r) => r.summary).filter((r) => !filter || filter.has(r.id)),
    order,
    q.sort,
  );
  const total = sorted.length,
    pages = Math.ceil(total / pageSize),
    page = Math.max(0, Math.min(q.page, pages - 1)),
    start = page * pageSize;
  const list = {
    revision: order.revision,
    attention: rows.filter((r) => r.summary.counts.mine > 0).length,
    ...((q.detail || q.groups) && { groups }),
    previousAnchor: sorted[start - 1]?.id ?? null,
    nextAnchor: sorted[start + pageSize]?.id ?? null,
    items: sorted.slice(start, start + pageSize).map((r, i) => ({
      ...r,
      up: sorted[start + i - 1]?.pinned === r.pinned,
      down: sorted[start + i + 1]?.pinned === r.pinned,
    })),
    total,
    pages,
    page,
    days,
  };
  if (!q.detail) return list;
  const byId = new Map(rows.map((r) => [r.summary.id, r]));
  const details = previews(
    list.items.map((item) => byId.get(item.id)!),
    Buffer.byteLength(JSON.stringify(list)),
  );
  return {
    ...list,
    items: list.items.map((item, i) => ({ ...item, ...details[i] })),
  };
}

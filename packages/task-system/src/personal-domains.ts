import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { TaskError } from "./ledger.js";

const key = z.string().min(1).max(200);
const page = z.number().int().nonnegative().default(0);
export const groupInput = z.strictObject({
  page,
  id: key.nullable().optional(),
});
export const domainRead = z.strictObject({
  kind: z.literal("domains"),
  project: key,
  page,
});
export const domainEdit = z.strictObject({
  kind: z.literal("domains"),
  project: key,
  commandId: key,
  changes: z
    .array(
      z.strictObject({
        id: key,
        revision: z.number().int().positive(),
        linked: z.boolean(),
      }),
    )
    .max(100),
  create: z.string().trim().min(1).max(100).optional(),
});
export const domainOrder = z.strictObject({
  kind: z.literal("domain-order"),
  commandId: key,
  domain: key,
  anchor: key,
  placement: z.enum(["before", "after"]),
  revision: key,
});

function active(db: DatabaseSync) {
  return db
    .prepare(
      `SELECT domain_id id,title,position,revision FROM wb_domains
    WHERE state='active' ORDER BY position,domain_id`,
    )
    .all()
    .map((r) => ({
      id: String(r.id),
      title: String(r.title),
      position: Number(r.position),
      revision: Number(r.revision),
    }));
}

function version(rows: ReturnType<typeof active>) {
  return createHash("sha256")
    .update(JSON.stringify(rows.map((r) => [r.id, r.revision])))
    .digest("base64url");
}

function projectExists(db: DatabaseSync, project: string) {
  if (!db.prepare("SELECT 1 FROM wb_projects WHERE project_id=?").get(project))
    throw new TaskError("NOT_FOUND", "项目不存在");
}

const size = 12;
const pageOf = (count: number, requested: number) => {
  const pages = Math.ceil(count / size);
  const page = Math.max(0, Math.min(requested, pages - 1));
  return { total: count, pages, page };
};

export function domainOptions(db: DatabaseSync, q: z.infer<typeof domainRead>) {
  projectExists(db, q.project);
  const total = Number(
    db.prepare("SELECT count(*) n FROM wb_domains WHERE state='active'").get()!
      .n,
  );
  const paging = pageOf(total, q.page);
  const items = db
    .prepare(
      `SELECT d.domain_id id,d.title,d.revision,l.project_id IS NOT NULL linked
    FROM wb_domains d LEFT JOIN wb_domain_projects l ON d.domain_id=l.domain_id AND l.project_id=?
    WHERE d.state='active' ORDER BY linked DESC,d.position,d.domain_id LIMIT ? OFFSET ?`,
    )
    .all(q.project, size, paging.page * size)
    .map((r) => ({ ...r, linked: !!r.linked }));
  return { ...paging, items };
}

// Runs inside the same ledger command and idempotency receipt as other owner edits.
// Only change explicitly toggled links. Archived and off-page links remain intact.
export function editDomains(db: DatabaseSync, q: z.infer<typeof domainEdit>) {
  projectExists(db, q.project);
  if (
    (!q.changes.length && !q.create) ||
    new Set(q.changes.map((c) => c.id)).size !== q.changes.length
  )
    throw new TaskError("INVALID", "请选择要修改的领域");
  const state =
    db.prepare(`SELECT revision,EXISTS(SELECT 1 FROM wb_domain_projects
    WHERE domain_id=d.domain_id AND project_id=?) linked FROM wb_domains d WHERE domain_id=? AND state='active'`);
  const add = db.prepare(
    "INSERT INTO wb_domain_projects(domain_id,project_id) VALUES(?,?)",
  );
  const remove = db.prepare(
    "DELETE FROM wb_domain_projects WHERE domain_id=? AND project_id=?",
  );
  for (const change of q.changes) {
    const row = state.get(q.project, change.id);
    if (row?.revision !== change.revision || !!row.linked === change.linked)
      throw new TaskError("CONFLICT", "所属领域已变化，请重新打开");
    (change.linked ? add : remove).run(change.id, q.project);
  }
  if (q.create) {
    if (
      db
        .prepare(
          "SELECT 1 FROM wb_domains WHERE state='active' AND trim(title)=? COLLATE NOCASE",
        )
        .get(q.create)
    )
      throw new TaskError("CONFLICT", "领域已存在，请在列表中勾选");
    const id = randomUUID();
    db.prepare(
      `INSERT INTO wb_domains(domain_id,revision,title,summary,state,position)
      SELECT ?,1,?,'','active',coalesce(max(position),-1)+1 FROM wb_domains WHERE state='active'`,
    ).run(id, q.create);
    add.run(id, q.project);
  }
  return { project: q.project };
}

export function reorderDomains(
  db: DatabaseSync,
  q: z.infer<typeof domainOrder>,
) {
  const rows = active(db);
  const from = rows.findIndex((r) => r.id === q.domain);
  if (from < 0 || version(rows) !== q.revision)
    throw new TaskError("CONFLICT", "领域顺序已变化");
  const [moving] = rows.splice(from, 1);
  const anchor = rows.findIndex((r) => r.id === q.anchor);
  if (anchor < 0) throw new TaskError("INVALID", "请选择有效的相邻领域");
  const to = anchor + Number(q.placement === "after");
  if (to !== from) {
    rows.splice(to, 0, moving!);
    const update = db.prepare(
      "UPDATE wb_domains SET position=?,revision=revision+1 WHERE domain_id=?",
    );
    for (const [i, row] of rows.entries())
      if (row.position !== i) update.run(i, row.id);
  }
  return { page: Math.floor(to / size) };
}

function shortTitle(title: string) {
  return title.length > 72
    ? Array.from(title).slice(0, 71).join("") + "…"
    : title;
}

// Compute the projection separately from business rollups. A shared project has
// one summary and one task tree, however many groups point to it.
export function projectDomains(
  db: DatabaseSync,
  projects: Map<string, { domains?: string[]; domainCount?: number }>,
  selected: z.infer<typeof groupInput> | undefined,
  inlineLimit: number,
  project?: string,
) {
  // Detail pages only need the field on this project, not all domain memberships.
  if (project) {
    const p = projects.get(project);
    if (p) {
      const links = db
        .prepare(
          `SELECT title, count(*) OVER() n FROM wb_domain_projects
        JOIN wb_domains USING(domain_id) WHERE project_id=? AND state='active'
        ORDER BY position,domain_id LIMIT 2`,
        )
        .all(project);
      p.domains = links.map((r) => shortTitle(String(r.title)));
      p.domainCount = Number(links[0]?.n ?? 0);
    }
    return { groups: undefined, filter: undefined };
  }
  const rows = active(db);
  const members = new Map(rows.map((r) => [r.id, new Set<string>()]));
  const unassigned = new Set(projects.keys());
  const titles = new Map(rows.map((r) => [r.id, shortTitle(r.title)]));
  for (const link of db
    .prepare(
      `SELECT l.project_id,l.domain_id FROM wb_domain_projects l
    JOIN wb_domains d USING(domain_id) WHERE d.state='active'
    ORDER BY d.position,d.domain_id`,
    )
    .iterate()) {
    const id = String(link.project_id),
      domain = String(link.domain_id),
      p = projects.get(id);
    if (!p) continue;
    members.get(domain)!.add(id);
    unassigned.delete(id);
    p.domainCount = (p.domainCount ?? 0) + 1;
    if (p.domainCount <= 2) (p.domains ??= []).push(titles.get(domain)!);
  }
  const groups = [
    ...rows.map((r) => ({
      id: r.id,
      title: titles.get(r.id)!,
      ids: members.get(r.id)!,
    })),
    { id: null, title: "未归入领域", ids: unassigned },
  ];
  const index = groups.findIndex((g) => g.id === selected?.id);
  const paging = pageOf(
    groups.length,
    index >= 0 ? Math.floor(index / size) : (selected?.page ?? 0),
  );
  const start = paging.page * size;
  const visible = groups.slice(start, start + size);
  // The common one-page case switches groups without another trip to the central ledger.
  const inline =
    projects.size <= inlineLimit &&
    Buffer.byteLength(JSON.stringify(visible.map((g) => [...g.ids]))) <=
      12 * 1024;
  return {
    filter: inline ? undefined : groups[index]?.ids,
    groups: {
      ...paging,
      revision: version(rows),
      projectCount: projects.size,
      inline,
      previousAnchor: rows[start - 1]?.id ?? null,
      nextAnchor: rows[start + size]?.id ?? null,
      items: visible.map((g) => ({
        id: g.id,
        title: g.title,
        count: g.ids.size,
        ...(inline && { members: [...g.ids] }),
      })),
    },
  };
}

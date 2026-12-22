import { type DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { TaskError } from "./ledger.js";

export const orderInput = z.strictObject({
  kind: z.literal("order"),
  commandId: z.string().min(1).max(180),
  project: z.string().min(1).max(180),
  operation: z.union([
    z.enum(["up", "down", "pin", "unpin"]),
    z.strictObject({
      anchor: z.string().min(1).max(180),
      placement: z.enum(["before", "after"]),
    }),
  ]),
  revision: z.number().int().nonnegative(),
});
export const sortInput = z.strictObject({
  column: z.enum(["title", "progress", "focus", "due"]),
  reverse: z.boolean(),
});

export function manualOrder(db: DatabaseSync) {
  const saved = db
    .prepare("SELECT revision,ids,pins FROM personal_order WHERE id=1")
    .get();
  const pins = new Set<string>(JSON.parse(String(saved?.pins ?? "[]")));
  const ids = new Set(
    db
      .prepare(
        "SELECT project_id FROM wb_projects ORDER BY created_at,project_id",
      )
      .all()
      .map((r) => String(r.project_id)),
  );
  const order: string[] = JSON.parse(String(saved?.ids ?? "[]"));
  const current = order.filter((id) => ids.delete(id)).concat([...ids]);
  return { current, pins, revision: Number(saved?.revision ?? 0) };
}

export function changeOrder(db: DatabaseSync, q: z.infer<typeof orderInput>) {
  const { current, pins, revision } = manualOrder(db);
  if (revision !== q.revision || !current.includes(q.project))
    throw new TaskError("CONFLICT", "顺序已变化，请刷新");
  if (q.operation === "pin") pins.add(q.project);
  else if (q.operation === "unpin") pins.delete(q.project);
  else {
    // A drag moves one project in one revision. Leave the other section's slots intact.
    const pinned = pins.has(q.project);
    const section = current.filter((id) => pins.has(id) === pinned);
    const from = section.indexOf(q.project);
    section.splice(from, 1);
    let to: number;
    if (typeof q.operation === "object") {
      const index = section.indexOf(q.operation.anchor);
      if (index < 0) throw new TaskError("INVALID", "只能在同一分区内移动项目");
      to = index + Number(q.operation.placement === "after");
    } else {
      to = from + (q.operation === "up" ? -1 : 1);
      if (to < 0 || to > section.length)
        throw new TaskError("INVALID", "已到分区边界");
    }
    if (from === to) return { revision };
    section.splice(to, 0, q.project);
    let cursor = 0;
    for (const [i, id] of current.entries())
      if (pins.has(id) === pinned) current[i] = section[cursor++]!;
  }
  db.prepare("INSERT OR REPLACE INTO personal_order VALUES(1,?,?,?)").run(
    revision + 1,
    JSON.stringify(current),
    JSON.stringify([...pins]),
  );
  return { revision: revision + 1 };
}

type Summary = {
  id: string;
  title: string;
  total: number;
  done: number;
  due: string | null;
  focus: { action: string | null } | null;
};
export function sortedProjects<T extends Summary>(
  items: T[],
  order: ReturnType<typeof manualOrder>,
  sort?: z.infer<typeof sortInput>,
) {
  const { current, pins } = order;
  const ranks = new Map(current.map((id, i) => [id, i]));
  const dir = sort?.reverse ? -1 : 1;
  const names = new Intl.Collator("zh-CN", { numeric: true });
  return items
    .map((row) => ({ ...row, pinned: pins.has(row.id) }))
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return Number(b.pinned) - Number(a.pinned);
      let delta = 0;
      switch (sort?.column) {
        case "title":
          delta = names.compare(a.title, b.title);
          break;
        case "focus":
          delta = Number(!!b.focus?.action) - Number(!!a.focus?.action);
          break;
        case "due":
          if (!a.due !== !b.due) return a.due ? -1 : 1;
          delta = (a.due ?? "").localeCompare(b.due ?? "");
          break;
        case "progress":
          if (!a.total !== !b.total) return a.total ? -1 : 1;
          delta = b.done * a.total - a.done * b.total;
          break;
      }
      return dir * delta || ranks.get(a.id)! - ranks.get(b.id)!;
    });
}

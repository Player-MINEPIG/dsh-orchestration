import { type DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { TaskError } from "./ledger.js";

export const orderInput = z.strictObject({
  kind: z.literal("order"),
  commandId: z.string().min(1).max(180),
  project: z.string().min(1).max(180),
  operation: z.enum(["up", "down", "pin", "unpin"]),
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
    const section = current.filter(
      (id) => pins.has(id) === pins.has(q.project),
    );
    const neighbor =
      section[section.indexOf(q.project) + (q.operation === "up" ? -1 : 1)];
    if (!neighbor) throw new TaskError("INVALID", "已到分区边界");
    const from = current.indexOf(q.project),
      to = current.indexOf(neighbor);
    current[from] = neighbor;
    current[to] = q.project;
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

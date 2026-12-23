import { orderInput, changeOrder } from "./personal-order.js";
import {
  domainRead,
  domainOptions,
  domainEdit,
  editDomains,
  domainOrder,
  reorderDomains,
} from "./personal-domains.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { TaskError, type TaskLedger } from "./ledger.js";

const key = z.string().min(1).max(180);
export const personalCapture = z.strictObject({
  commandId: key,
  text: z
    .string()
    .max(6000)
    .refine((value) => !!value.trim()),
  source: z.enum(["web", "feishu"]),
});
export const personalInbox = z.strictObject({
  before: z.number().int().positive().optional(),
});

export const personalRead = z.discriminatedUnion("kind", [
  domainRead,
  z.strictObject({
    kind: z.literal("options"),
    project: key.optional(),
    offset: z.number().int().nonnegative().default(0),
  }),
  z.strictObject({
    kind: z.literal("todos"),
    done: z.boolean(),
    page: z.number().int().nonnegative(),
  }),
]);
export const personalWrite = z.discriminatedUnion("kind", [
  orderInput,
  domainEdit,
  domainOrder,
  z.strictObject({
    kind: z.literal("window"),
    commandId: key,
    days: z.number().int().min(1).max(3650),
  }),
  z.strictObject({
    kind: z.literal("file"),
    commandId: key,
    id: key,
    title: z.string().trim().min(1).max(240),
    project: key.nullable(),
    branch: key.nullable(),
    newBranch: z.string().trim().min(1).max(100).optional(),
    due: z.iso.date().nullable(),
    action: z.enum(["决策", "授权", "验收", "执行", "解阻"]),
  }),
  z.strictObject({
    kind: z.literal("complete"),
    commandId: key,
    id: key,
    done: z.boolean(),
    revision: z.number().int().positive(),
  }),
]);

// No task, run or model side effects. The original input is immutable even after filing.
export class PersonalLedger {
  private readonly db;
  constructor(
    private readonly ledger: Pick<
      TaskLedger,
      | "managementDatabase"
      | "managementCommand"
      | "managementNow"
      | "assertAcceptanceProjectPlan"
      | "assertManagementWritable"
    >,
  ) {
    this.db = ledger.managementDatabase();
    this.db.exec(`CREATE TABLE IF NOT EXISTS personal_inputs(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,command TEXT NOT NULL,original TEXT NOT NULL,
      received TEXT NOT NULL, UNIQUE(source,command));
    CREATE TABLE IF NOT EXISTS personal_todos(id TEXT PRIMARY KEY REFERENCES personal_inputs(id),title TEXT NOT NULL,project TEXT,branch TEXT,action TEXT NOT NULL,due TEXT,completed TEXT,revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS personal_order(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,ids TEXT NOT NULL,pins TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS personal_preferences(id INTEGER PRIMARY KEY CHECK(id=1),days INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS personal_project ON personal_todos(project,branch)`);
  }
  capture(input: unknown) {
    this.ledger.assertManagementWritable();
    const { source, commandId, text } = personalCapture.parse(input);
    this.db
      .prepare(
        `INSERT INTO personal_inputs(id,source,command,original,received)
      VALUES(?,?,?,?,?) ON CONFLICT(source,command) DO NOTHING`,
      )
      .run(randomUUID(), source, commandId, text, new Date().toISOString());
    const row = this.db
      .prepare(
        "SELECT id,original,received FROM personal_inputs WHERE source=? AND command=?",
      )
      .get(source, commandId)!;
    if (row.original !== text)
      throw new TaskError("CONFLICT", "收件编号已用于不同原文，请核对记录");
    return { id: String(row.id), received: String(row.received) };
  }
  read(input: unknown) {
    const q = personalRead.parse(input);
    if (q.kind === "domains") return domainOptions(this.db, q);
    if (q.kind === "options") {
      const rows = q.project
        ? this.db
            .prepare(
              "SELECT backlog_id id,title FROM wb_backlogs WHERE project_id=? AND state='open' ORDER BY title,backlog_id LIMIT 31 OFFSET ?",
            )
            .all(q.project, q.offset)
        : this.db
            .prepare(
              "SELECT project_id id,title FROM wb_projects WHERE state<>'archived' ORDER BY title,project_id LIMIT 31 OFFSET ?",
            )
            .all(q.offset);
      return {
        items: rows.slice(0, 30),
        next: rows.length > 30 ? q.offset + 30 : null,
      };
    }
    const where = q.done ? "completed IS NOT NULL" : "completed IS NULL";
    const total = Number(
      this.db
        .prepare("SELECT COUNT(*) n FROM personal_todos WHERE " + where)
        .get()!.n,
    );
    const pages = Math.ceil(total / 4),
      page = Math.max(0, Math.min(q.page, pages - 1));
    const items = this.db
      .prepare(
        `SELECT t.*,i.original,i.source,p.title projectTitle,b.title branchTitle
      FROM personal_todos t JOIN personal_inputs i ON i.id=t.id
      LEFT JOIN wb_projects p ON p.project_id=t.project LEFT JOIN wb_backlogs b ON b.backlog_id=t.branch
      WHERE ${where} ORDER BY completed DESC,due IS NULL,due,i.seq DESC LIMIT 4 OFFSET ?`,
      )
      .all(page * 4);
    return { items, page, pages, total };
  }
  write(input: unknown) {
    const q = personalWrite.parse(input);
    return this.ledger.managementCommand(
      "personal:" + q.commandId,
      "personal",
      q,
      () => {
        if (q.kind === "order") return changeOrder(this.db, q);
        if (q.kind === "domains") return editDomains(this.db, q);
        if (q.kind === "domain-order") return reorderDomains(this.db, q);
        if (q.kind === "window") {
          this.db
            .prepare(
              "INSERT INTO personal_preferences VALUES(1,?) ON CONFLICT(id) DO UPDATE SET days=excluded.days",
            )
            .run(q.days);
          return { days: q.days };
        }
        if (q.kind === "complete") {
          const completed = q.done ? this.ledger.managementNow() : null;
          const changed = this.db
            .prepare(
              "UPDATE personal_todos SET completed=?,revision=revision+1 WHERE id=? AND revision=? AND (completed IS NULL)=?",
            )
            .run(completed, q.id, q.revision, Number(q.done));
          if (!changed.changes)
            throw new TaskError("CONFLICT", "事项已变化，请刷新");
          return { id: q.id, completed };
        }
        if (
          !this.db
            .prepare("SELECT 1 FROM personal_inputs WHERE id=?")
            .get(q.id) ||
          this.db.prepare("SELECT 1 FROM personal_todos WHERE id=?").get(q.id)
        )
          throw new TaskError("CONFLICT", "收件已归类或不存在");
        if (
          q.project &&
          !this.db
            .prepare(
              "SELECT 1 FROM wb_projects WHERE project_id=? AND state<>'archived'",
            )
            .get(q.project)
        )
          throw new TaskError("NOT_FOUND", "项目不可用");
        let branch = q.branch;
        if (q.newBranch) {
          if (!q.project || branch)
            throw new TaskError("INVALID", "请选择项目和一个分支");
          this.ledger.assertAcceptanceProjectPlan(q.project);
          const existing = this.db
            .prepare(
              "SELECT backlog_id FROM wb_backlogs WHERE project_id=? AND title=? AND state='open'",
            )
            .get(q.project, q.newBranch);
          branch = existing ? String(existing.backlog_id) : randomUUID();
          if (!existing)
            this.db
              .prepare(
                "INSERT INTO wb_backlogs(backlog_id,revision,project_id,title,goal,state,priority,criteria) VALUES(?,1,?,?,'','open','normal','[]')",
              )
              .run(branch, q.project, q.newBranch);
        }
        if (
          branch &&
          !this.db
            .prepare(
              "SELECT 1 FROM wb_backlogs WHERE project_id=? AND backlog_id=? AND state='open'",
            )
            .get(q.project, branch)
        )
          throw new TaskError("INVALID", "分支不属于所选项目");
        this.db
          .prepare("INSERT INTO personal_todos VALUES(?,?,?,?,?,?,NULL,1)")
          .run(q.id, q.title, q.project, branch, q.action, q.due);
        return { id: q.id, completed: null };
      },
    );
  }
  inbox(input: unknown) {
    const { before } = personalInbox.parse(input);
    const items = this.db
      .prepare(
        `SELECT seq,id,source,original,received FROM personal_inputs
      WHERE NOT EXISTS (SELECT 1 FROM personal_todos WHERE id=personal_inputs.id) AND seq<? ORDER BY seq DESC LIMIT 5`,
      )
      .all(before ?? Number.MAX_SAFE_INTEGER);
    return {
      items: items.slice(0, 4),
      next: items.length > 4 ? items[3]!.seq : null,
    };
  }
}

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

// No task, run or model side effects. The original input is immutable even after filing.
export class PersonalLedger {
  private readonly db;
  constructor(ledger: Pick<TaskLedger, "managementDatabase">) {
    this.db = ledger.managementDatabase();
    this.db.exec(`CREATE TABLE IF NOT EXISTS personal_inputs(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,command TEXT NOT NULL,original TEXT NOT NULL,
      received TEXT NOT NULL, UNIQUE(source,command))`);
  }
  capture(input: unknown) {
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
  inbox(input: unknown) {
    const { before } = personalInbox.parse(input);
    const items = this.db
      .prepare(
        `SELECT seq,id,source,original,received FROM personal_inputs
      WHERE seq<? ORDER BY seq DESC LIMIT 5`,
      )
      .all(before ?? Number.MAX_SAFE_INTEGER);
    return {
      items: items.slice(0, 4),
      next: items.length > 4 ? items[3]!.seq : null,
    };
  }
}

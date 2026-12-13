import type { Context } from "@deepseek-ai/cordis";
import { TaskError } from "./ledger.js";

type Catalog = ReturnType<Context["sessionController"]["modelCatalog"]>;

export function hostModelCatalog(ctx: Context): Catalog {
  const models = ctx.get("modelController") as unknown as
    | { catalog(): Catalog }
    | undefined;
  if (models) return models.catalog();
  const sessions = ctx.get("sessionController");
  if (typeof sessions?.modelCatalog === "function") return sessions.modelCatalog();
  throw new TaskError("UNAVAILABLE", "Native model catalog is unavailable");
}

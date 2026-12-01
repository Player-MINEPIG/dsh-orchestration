import type { Context } from "@deepseek-ai/cordis";

type ToolScope = Parameters<Context["tools"]["schemas"]>[0];
type NamedTools = readonly { name: string }[];
type HostTools =
  | { schemas(scope?: ToolScope): NamedTools }
  | { getAll(scope?: ToolScope): NamedTools };

export function hostToolNames(tools: HostTools, scope?: ToolScope): string[] {
  return ("getAll" in tools ? tools.getAll(scope) : tools.schemas(scope)).map(
    (tool) => tool.name,
  );
}

export function hostHasProgramRoot(tools: HostTools, scope?: ToolScope): boolean {
  return "getAll" in tools && tools.getAll(scope).some(tool => tool.name === "run_code");
}

export function captureHostTools(tools: HostTools, scope?: ToolScope): { tools: string[]; toolScope?: "root" } {
  return "getAll" in tools
    ? { tools: hostToolNames(tools, scope), toolScope: "root" }
    : { tools: hostToolNames(tools, scope) };
}

import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ScopeKey } from "@deepseek-ai/dsh-scope";

type ToolScope = ScopeKey;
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

export async function useScopedNativeTools(agent: Agent): Promise<void> {
  if (!hostHasProgramRoot(agent.ctx.tools, agent)) return;
  const moduleName = "@deepseek-ai/dsh-tool-registry-native";
  await agent.ctx.plugin(await import(moduleName));
}

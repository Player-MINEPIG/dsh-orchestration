import type { StewardRuntime } from "./steward-runtime.js";
import { insist, isRecord } from "./remote/protocol.js";

/** Owner-authorized conversation access. This grant never follows an executor grant implicitly. */
export const STEWARD_CONVERSATION_CAPABILITY = "steward:main";
export const stewardRemoteMethods = ["personalOverview","personalRead","personalWrite","personalCapture","personalInbox","snapshot", "reconcile", "send", "sourceSession", "topicList", "topicDetail", "topicSource", "topicSessions", "permissionCatalog", "validatePermission", "modelCatalog", "validateModel", "progressRead", "documentOpen", "upload", "uploadRead", "attachmentRead", "resolve"] as const;
export type StewardRemoteMethod = typeof stewardRemoteMethods[number];
export function validateStewardRemote(method: unknown, args: unknown): asserts method is StewardRemoteMethod {
  insist(stewardRemoteMethods.includes(method as StewardRemoteMethod), "STEWARD_METHOD_DENIED", 403);
  insist(Array.isArray(args) && args.length <= 1, "INVALID_STEWARD_ARGUMENTS");
  if (args.length) {
    insist(isRecord(args[0]), "INVALID_STEWARD_ARGUMENTS");
    const input = args[0];
    if (input.conversationId !== undefined) insist(input.conversationId === "main", "STEWARD_CONVERSATION_DENIED", 403);
    if (isRecord(input.topic)) insist(input.topic.conversationId === "main", "STEWARD_CONVERSATION_DENIED", 403);
  }
}
export async function invokeStewardRemote(service: StewardRuntime, method: StewardRemoteMethod, args: unknown[], nodeId?: string): Promise<unknown> {
  validateStewardRemote(method, args);
  const input = args[0];
  let value: unknown;
  if (method === "send") value = await service.send(input, nodeId);
  else if (method === "permissionCatalog") return service.permissions.catalog();
  else if (method === "validatePermission") { insist(isRecord(input) && typeof input.preset === "string", "INVALID_PERMISSION"); return service.permissions.resolve(input.preset); }
  else if (method === "progressRead") return service.progress.read(input);
  else if (method === "documentOpen") return service.progress.open(input);
  else value = await (service[method] as (input: unknown) => unknown).call(service, input);
  if (["snapshot","reconcile","send","resolve"].includes(method) && isRecord(value)) {
    // Retain full messages and stable pagination while fitting the default carrier budget.
    let limit = isRecord(input) && typeof input.limit === "number" ? input.limit : 50;
    while (Buffer.byteLength(JSON.stringify(value)) > 110 * 1024 && limit > 1) {
      limit = Math.max(1, Math.floor(limit / 2));
      value = service.snapshot({...(isRecord(input) ? Object.fromEntries(Object.entries(input).filter(([key])=>["conversationId","commandId","afterSeq","beforeSeq","knownIds"].includes(key))) : {}),conversationId:"main",limit});
    }
    return {...value as object, remoteSteward: true};
  }
  return value;
}

export function remoteStewardProxy(call: (method: StewardRemoteMethod, args: unknown[]) => Promise<unknown>): StewardRuntime {
  const invoke = (method: StewardRemoteMethod) => (...args: unknown[]) => { validateStewardRemote(method,args); return call(method,args); };
  return new Proxy({}, { get(_target, key: string) {
    if (key === "permissions") return {catalog: invoke("permissionCatalog"), resolve: (preset: string) => call("validatePermission", [{preset}])};
    if (key === "progress") return {read: invoke("progressRead"), open: invoke("documentOpen")};
    if (key === "then") return undefined;
    if (!stewardRemoteMethods.includes(key as StewardRemoteMethod)) return undefined;
    return invoke(key as StewardRemoteMethod);
  }}) as StewardRuntime;
}

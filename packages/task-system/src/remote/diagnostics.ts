import { randomUUID } from "node:crypto";
import type { RemoteClient } from "./client.js";
import type { Config } from "./index.js";
import type { WorkspaceGrantCatalog } from "./workspace-grants.js";
import { isRecord, insist, ProtocolError, type Operation } from "./protocol.js";

export const grants: Record<string, Operation[]> = {
  身份核对: ["executorIdentity"],
  读取项目与任务: ["demandRead"],
  项目协作与任务控制: ["projectCollaborate"],
  领取与执行: [
    "heartbeat",
    "nodeStatus",
    "listWork",
    "claim",
    "renew",
    "bindSession",
    "markRunning",
    "getRun",
    "getAttempt",
    "executionDisposition",
    "retryBeforeEffects",
    "acknowledgeCancellation",
    "reportAdmission",
    "sessionContext",
    "selectTaskSession",
    "executionModelRequests",
    "completeExecutionModels",
    "executionModelView",
  ],
  提交结果与回执: ["submit", "receipt"],
  会话回传与回复: ["sessionMessages", "sessionMessageReply"],
  审批交互: ["offerApproval", "approvalStatus", "cancelApproval"],
  任务历史与等待: ["taskHistory", "taskWait"],
  "派发、取消与报告": ["delegate", "cancel", "taskNote", "taskReport"],
  上报观察: ["observe"],
  "中央管家（另需 steward:main）": ["steward"],
  "旧版快照（含读取权限）": ["projectSnapshot"],
};
export async function diagnose(
  client: RemoteClient,
  config: Config,
  catalog: () => Promise<WorkspaceGrantCatalog>,
) {
  const signal = AbortSignal.timeout(12000),
    options = { diagnostic: true, signal };
  const identity = await client.executorIdentity(options);
  const diagnostics = [
    "网络 · 已到达任务接口",
    config.coordinator?.managedIdentity || config.coordinator?.cloudflareAccess
      ? "Cloudflare · 携带服务凭据已通过入口"
      : "Cloudflare · 未配置服务凭据",
    config.authMode === "trusted-network"
      ? "身份 · 受信来源已确认"
      : "身份 · Ed25519 签名已通过",
  ];
  for (const method of ["readBootstrap", "taskBoard"]) {
    try {
      const input: import("./protocol.js").Json =
        method === "taskBoard"
          ? { columns: [{ status: "queued", page: 0 }], pageSize: 1 }
          : {};
      const receipt = await client.send(
        "demandRead",
        randomUUID(),
        { method, input },
        options,
      );
      insist(
        receipt.state === "done" &&
          isRecord(receipt.result) &&
          !receipt.result.readError,
        "READ_UNCONFIRMED",
      );
      diagnostics.push(method + " · 读取成功");
    } catch (error) {
      diagnostics.push(
        method +
          " · " +
          (error instanceof ProtocolError && error.code === "OPERATION_DENIED"
            ? "缺少 demandRead，请在中央端 → 协作连接 → " +
              identity.nodeId +
              " → 读取项目与任务中授权"
            : "读取失败（" +
              (error instanceof ProtocolError ? error.code : "网络或超时") +
              "）"),
      );
    }
  }
  try {
    const { result } = await client.send(
      "executorIdentity",
      randomUUID(),
      { inspect: true },
      options,
    );
    insist(
      isRecord(result) &&
        Array.isArray(result.operations) &&
        Array.isArray(result.workspaces),
      "INVALID_INSPECTION",
    );
    const ops = new Set(result.operations),
      scope = new Set(result.workspaces);
    for (const name of [
      "项目协作与任务控制",
      "领取与执行",
      "提交结果与回执",
      "会话回传与回复",
    ]) {
      const missing = grants[name]!.filter((op) => !ops.has(op));
      diagnostics.push(
        name +
          " · " +
          (missing.length
            ? "中央端 → 协作连接 → " +
              identity.nodeId +
              " 缺少 " +
              missing.join(", ")
            : "操作已授权"),
      );
    }
    if (config.executionEnabled) {
      const local = (await catalog()).items.filter(
        (item) => item.enabled && item.available,
      );
      const matches = local.filter(
        (row) => result.localGrants || scope.has(row.workspaceId),
      );
      diagnostics.push(
        "工作区 · " +
          (matches.length
            ? matches.length + " 个本机授权与中央范围匹配"
            : local.length
              ? "中央设备卡未授权本机工作区 ID"
              : "请在本机与工作区授权可用目录"),
      );
    } else diagnostics.push("工作区 · 本机执行关闭");
  } catch {
    diagnostics.push("执行与工作区授权未确认，请核对中央设备卡和本机可用目录");
  }
  diagnostics.push(
    config.paused
      ? "连接暂停，未启动轮询"
      : "本机执行" +
          (config.executionEnabled && config.pollIntervalMs
            ? "已配置轮询"
            : "未启用轮询") +
          "，检查不会领取任务",
  );
  return { identity, diagnostics };
}

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { mkdirSync, unlinkSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  IdentityVerifier,
  digest,
  identifier,
  insist,
  ProtocolError,
  signEnvelope,
  type Envelope,
} from "./protocol.js";
import { assertEndpoint } from "./http.js";

export const fingerprint = (pem: string) =>
  createHash("sha256")
    .update(createPublicKey(pem).export({ format: "der", type: "spki" }))
    .digest("hex");
type Application = {
  nodeId: string;
  keyId: string;
  publicKey: string;
  fingerprint: string;
  expiresAt: number;
};
// Owned by the running listener. Restarting it invalidates both the invitation and any outstanding approval.
export class Invitations {
  private invitation?: { hash: string; expiresAt: number };
  private pending?: Application;
  issue(now = Date.now()) {
    insist(!this.review(now), "PAIRING_PENDING", 409);
    const code = randomBytes(16).toString("hex"),
      expiresAt = now + 300000;
    this.invitation = { hash: digest(code), expiresAt };
    return { code, expiresAt };
  }
  review(now = Date.now()) {
    if (!this.pending || this.pending.expiresAt <= now) return null;
    const { publicKey, ...card } = this.pending;
    return card;
  }
  select(id: string) {
    insist(
      this.pending && this.review()?.fingerprint === id,
      "PAIRING_EXPIRED",
      409,
    );
    return { ...this.pending };
  }
  reject(id: string) {
    this.select(id);
    this.pending = undefined;
  }
  receive(request: Envelope, audience: string, now: number) {
    const { code, publicKey } = request.payload;
    insist(
      this.invitation &&
        this.invitation.expiresAt > now &&
        typeof code === "string" &&
        code.length === 32 &&
        digest(code) === this.invitation.hash,
      "INVALID_PAIRING_CODE",
      403,
    );
    insist(
      request.operation === "executorIdentity" &&
        typeof publicKey === "string" &&
        /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=]{60}\n-----END PUBLIC KEY-----\n$/.test(
          publicKey,
        ),
      "INVALID_PUBLIC_KEY",
    );
    const { keyId, nodeId } = request;
    new IdentityVerifier({
      audience,
      peers: [
        {
          nodeId,
          keyId,
          audience,
          publicKey,
          operations: ["executorIdentity"],
          workspaces: [],
          capabilities: [],
        },
      ],
    }).verify(request, now);
    const id = fingerprint(publicKey);
    this.invitation = undefined;
    this.pending = {
      nodeId,
      keyId,
      publicKey,
      fingerprint: id,
      expiresAt: now + 300000,
    };
    return {
      commandId: request.commandId,
      state: "done" as const,
      result: { fingerprint: id },
    };
  }
}

const header = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[!-~]+$/);
export const DeviceAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("issue") }),
  z.strictObject({
    action: z.enum(["approve", "reject"]),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.strictObject({
    action: z.literal("apply"),
    code: z.string().regex(/^[a-f0-9]{32}$/),
    endpoint: z.string().max(2048),
    audience: z.string().refine(identifier),
    clientId: header,
    clientSecret: header,
  }),
  z.strictObject({
    action: z.literal("retry"),
    code: z.string().regex(/^[a-f0-9]{32}$/),
  }),
]);
export type DeviceAction = z.infer<typeof DeviceAction>;
const material = z.strictObject({
  nodeId: z.string(),
  endpoint: z.string(),
  audience: z.string(),
  privateKey: z.string(),
  clientId: header,
  clientSecret: header,
});
export function deviceFile(statePath: string, keyId: string) {
  insist(/^device-[0-9a-f-]{36}$/.test(keyId), "INVALID_DEVICE_KEY");
  return join(dirname(resolve(statePath)), "device-keys", keyId + ".json");
}
export function createDevice(
  statePath: string,
  nodeId: string,
  input: Extract<DeviceAction, { action: "apply" }>,
) {
  const endpoint = assertEndpoint(input.endpoint).href;
  insist(identifier(nodeId) && nodeId !== "unconfigured", "INVALID_NODE_ID");
  const { privateKey } = generateKeyPairSync("ed25519");
  const keyId = "device-" + randomUUID(),
    path = deviceFile(statePath, keyId);
  const { audience, clientId, clientSecret } = input;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(
    path,
    JSON.stringify({
      nodeId,
      endpoint,
      audience,
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
      clientId,
      clientSecret,
    }),
    { mode: 0o600, flag: "wx" },
  );
  return {
    keyId,
    endpoint,
    audience,
    authMode: "ed25519",
    managedIdentity: true,
    nativeRoutes: [],
  };
}
export async function submitNewDevice(
  statePath: string,
  nodeId: string,
  input: Extract<DeviceAction, { action: "apply" }>,
) {
  const coordinator = createDevice(statePath, nodeId, input);
  try {
    await requestDevice(statePath, nodeId, coordinator, input.code);
    return coordinator;
  } catch (error) {
    unlinkSync(deviceFile(statePath, coordinator.keyId));
    throw error;
  }
}
export function loadDevice(
  statePath: string,
  nodeId: string,
  config: { keyId?: string; endpoint: string; audience: string },
) {
  const keyId = config.keyId ?? "";
  const stored = material.parse(
    JSON.parse(readFileSync(deviceFile(statePath, keyId), "utf8")),
  );
  const url = assertEndpoint(config.endpoint);
  insist(
    stored.nodeId === nodeId &&
      stored.endpoint === url.href &&
      stored.audience === config.audience,
    "ACCESS_ORIGIN_DENIED",
    403,
  );
  const privateKey = createPrivateKey(stored.privateKey);
  const publicKey = createPublicKey(privateKey)
    .export({ type: "spki", format: "pem" })
    .toString();
  return {
    keyId,
    privateKey,
    publicKey,
    cloudflareAccess: {
      origin: url.origin,
      clientId: stored.clientId,
      clientSecret: stored.clientSecret,
    },
  };
}
// Invitations must never pass through the durable outbound queue or command receipt store.
export async function requestDevice(
  statePath: string,
  nodeId: string,
  config: { keyId?: string; endpoint: string; audience: string },
  code: string,
  send = fetch,
) {
  const { keyId, privateKey, publicKey, cloudflareAccess } = loadDevice(
    statePath,
    nodeId,
    config,
  );
  const issuedAt = Date.now(),
    commandId = randomUUID();
  const request = signEnvelope(
    {
      version: 1,
      keyId,
      nodeId,
      audience: config.audience,
      commandId,
      nonce: randomUUID(),
      sequence: 1,
      issuedAt,
      expiresAt: issuedAt + 30000,
      operation: "executorIdentity",
      payload: { publicKey, code },
    },
    privateKey,
  );
  const response = await send(config.endpoint, {
    method: "POST",
    redirect: "manual",
    credentials: "omit",
    signal: AbortSignal.timeout(8000),
    headers: {
      "content-type": "application/json",
      "CF-Access-Client-Id": cloudflareAccess.clientId,
      "CF-Access-Client-Secret": cloudflareAccess.clientSecret,
    },
    body: JSON.stringify(request),
  });
  const reader = response.body?.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  if (reader)
    try {
      while (size <= 4096) {
        const chunk = await reader.read();
        if (chunk.done) break;
        chunks.push(chunk.value);
        size += chunk.value.length;
      }
    } finally {
      await reader.cancel();
    }
  let result;
  try {
    if (size <= 4096) result = JSON.parse(Buffer.concat(chunks).toString());
  } catch {}
  if (
    [
      "INVALID_PAIRING_CODE",
      "WRONG_AUDIENCE",
      "BAD_SIGNATURE",
      "STALE_REQUEST",
      "NODE_ID_COLLISION",
      "PAIRING_DISABLED",
    ].includes(result?.error)
  )
    throw new ProtocolError(result.error);
  insist(
    ![301, 302, 303, 307, 308, 401, 403].includes(response.status),
    "ACCESS_DENIED",
  );
  const id = fingerprint(publicKey);
  insist(
    response.ok &&
      result?.commandId === commandId &&
      result.state === "done" &&
      result.result?.fingerprint === id,
    "PAIRING_RESPONSE_INVALID",
  );
  return id;
}

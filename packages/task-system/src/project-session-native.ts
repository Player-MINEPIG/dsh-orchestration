import { hostModelCatalog } from "./host-model-catalog.js";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { gzipSync } from "node:zlib";
import { z } from "zod";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { MessageId, ToolCallId } from "@deepseek-ai/dsh-llm";
import { createScope } from "@deepseek-ai/dsh-scope";
import { AttachmentId } from "@deepseek-ai/dsh-attachment";
import type { ImageAttachmentLimits } from "@deepseek-ai/dsh-attachment";
import type {
  FileUploadReceiptId,
  FileUploadValue,
} from "@deepseek-ai/dsh-client-file-upload";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { SessionRequestId } from "@deepseek-ai/dsh-api-session-controller";
import type {
  SessionControlFrame,
  SessionProjectionValues,
  SessionProjectionsValue,
  SessionProjectionBaseline,
  SessionFollowFrame,
  SessionPromptRequest,
  SessionPageRequest,
} from "@deepseek-ai/dsh-api-session-controller";
import type {
  WorkspaceFollowFrame,
  WorkspaceBaseline,
  WorkspaceView,
} from "@deepseek-ai/dsh-api-workspace-controller";
import type { ApprovalRequestEvent } from "@deepseek-ai/dsh-user-approval/types";
import type { AskUserQuestionRequestEvent } from "@deepseek-ai/dsh-user-questions/types";
import type {} from "@deepseek-ai/dsh-settings";
import type {} from "@deepseek-ai/dsh-user-questions";
import type {} from "@deepseek-ai/dsh-agent-preset-registry";
import type {} from "@deepseek-ai/dsh-skill";
import type {} from "@deepseek-ai/dsh-permission-presets";
import type {} from "@deepseek-ai/dsh-commands";

const key = z.string().min(1).max(200);
const uploadMaxBytes = 8 * 1024 * 1024;
const logicalFrameMaxBytes = 8 * 1024 * 1024;
const imageMetadata = z.strictObject({
  mediaType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const imageUploadValue = z.object({
  receiptId: key.transform(value => brandString<FileUploadReceiptId>(value)),
  image: z.object({
    attachmentId: key.transform(AttachmentId),
    mediaType: imageMetadata.shape.mediaType,
    bytes: z.number().int().nonnegative(), width: z.number().int().positive(), height: z.number().int().positive(),
    name: z.string().optional(),
    originalDimensions: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
  }),
});
type NativeUploadValue = FileUploadValue | z.infer<typeof imageUploadValue>;
const imageContent = z.array(z.object({ type: z.string(), attachment: z.unknown().optional() }).passthrough());
const imageEvent = z.object({ type: z.string(), data: z.record(z.string(), z.unknown()) });
export function referencedProjectImage(events: readonly unknown[], attachmentId: string) {
  const streamImages = (stream: unknown) => {
    if (!Array.isArray(stream)) return [];
    const ended = z.object({ type: z.literal("chunk"), chunk: z.object({ type: z.literal("block-end"), block: z.unknown() }) });
    return stream.flatMap(record => { const parsed = ended.safeParse(record); return parsed.success ? [[parsed.data.chunk.block]] : []; });
  };
  const inContent = (content: unknown) => {
    const parsed = imageContent.safeParse(content);
    if (!parsed.success) return;
    for (const block of parsed.data) {
      if (block.type !== "image") continue;
      const ref = imageUploadValue.shape.image.safeParse(block.attachment);
      if (ref.success && ref.data.attachmentId === attachmentId) return ref.data;
    }
  };
  for (const event of events) {
    const parsed = imageEvent.safeParse(event);
    if (!parsed.success) continue;
    const { type, data } = parsed.data;
    let contents: unknown[];
    switch (type) {
      case "user/message": case "tool/ptc-dispatch": contents = [data.content]; break;
      case "system/message": case "developer/message": case "tool/result":
      case "team/message/queued": case "assistant/message": {
        const message = z.object({ content: z.unknown() }).safeParse(data.message);
        contents = message.success ? [message.data.content] : [];
        if (type === "assistant/message") contents.push(...streamImages(data.stream));
        break;
      }
      case "assistant/attempt": contents = streamImages(data.stream); break;
      case "agent/inbox/spliced": {
        const messages = z.array(z.object({ content: z.unknown() })).safeParse(data.inserted);
        contents = messages.success ? messages.data.map(message => message.content) : [];
        break;
      }
      case "compaction/summary": contents = [data.summary, data.rawOutput]; break;
      default: continue;
    }
    for (const content of contents) { const ref = inContent(content); if (ref) return ref; }
  }
}

const sequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const textPart = z.strictObject({
  type: z.literal("text"),
  text: z.string().max(48 * 1024),
});
const filePart = z.strictObject({
  type: z.literal("file"),
  receiptId: key.transform((value) => brandString<FileUploadReceiptId>(value)),
});
const imagePart = z.strictObject({
  type: z.literal("image"),
  mediaType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  data: z.string().max(22000),
  name: z.string().max(255).optional(),
});
const uploadedImagePart = z.strictObject({
  type: z.literal("image-upload"),
  uploadId: key,
});
const promptContent = z
  .array(
    z.discriminatedUnion("type", [
      textPart,
      filePart,
      imagePart,
      uploadedImagePart,
    ]),
  )
  .min(1)
  .max(100)
  .refine(
    (parts) =>
      parts.some((part) => part.type !== "text" || part.text.trim().length > 0),
    "A prompt must contain text or an attachment",
  );
const textContent = z
  .array(textPart)
  .min(1)
  .max(100)
  .refine(
    (parts) => parts.some((part) => part.text.trim().length > 0),
    "Text must contain non-whitespace content",
  );
const windowSchema = z.strictObject({
  minMessages: z.number().int().positive().max(500),
  minTurns: z.number().int().positive().max(100),
});
const followRequest = z.strictObject({
  assistantStream: z.literal(true).optional(),
  maxMessages: z.number().int().positive().max(500).optional(),
  turnWindow: windowSchema.optional(),
});
const readStream = z.enum([
  "events", "access", "workspace", "session-control", "session-follow",
]);
const readPoll = z.strictObject({
  stream: readStream,
  cursor: z.string().min(1).max(100).optional(),
  request: followRequest.optional(),
}).refine(value => value.request === undefined || value.stream === "session-follow",
  "Only a session follow accepts a read poll request");
const pageRequest = z.strictObject({
  throughSeq: sequence,
  beforeSeq: sequence.optional(),
  maxMessages: z.number().int().positive().max(500).optional(),
  turnWindow: windowSchema.optional(),
});
const questionWaitRequest = z.strictObject({ callId: key });
const queueAction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("edit"), content: textContent }),
  z.strictObject({ kind: z.literal("remove") }),
  z.strictObject({ kind: z.literal("steer") }),
]);
const approvalOutcome = z.enum([
  "allowed-once",
  "rejected",
  "cancelled",
  "unavailable",
]);
const answerSchema = z.strictObject({
  answers: z
    .array(
      z.strictObject({
        id: key,
        selected: z.array(z.string().max(10000)).max(100),
        custom: z.string().max(20000).optional(),
      }),
    )
    .max(100),
});
const interactionOutcome = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("next") }),
  z.strictObject({ kind: z.literal("result"), value: z.unknown() }),
  z.strictObject({
    kind: z.literal("rejected"),
    error: z.strictObject({
      name: key,
      message: z.string().max(20000),
      code: key.optional(),
    }),
  }),
]);

export const ProjectSessionNativeBindingSchema = z.strictObject({
  kind: z.literal("native"),
  projectId: key,
  generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  nodeId: key,
  sessionId: key,
  workspaceId: key,
  workspaceRevision: key,
  cwd: z.string().min(1).max(4096),
});
export type ProjectSessionNativeBinding = z.infer<
  typeof ProjectSessionNativeBindingSchema
>;
export const ProjectNativeOperation = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("stream-polls"),
    codec: z.literal("gzip").optional(),
    polls: z.array(readPoll).min(1).max(5),
  }).refine(value => new Set(value.polls.map(poll => poll.stream)).size === value.polls.length,
    "A native poll group requires distinct streams"),
  z.strictObject({ kind: z.literal("native-capabilities") }),
  z.strictObject({ kind: z.literal("session-list") }),
  z.strictObject({ kind: z.literal("session-projections") }),
  z.strictObject({ kind: z.literal("session-excerpt") }),
  z.strictObject({
    kind: z.literal("session-page"),
    throughSeq: sequence,
    beforeSeq: sequence.optional(),
    maxMessages: z.number().int().positive().max(500).optional(),
    turnWindow: windowSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("session-prompt"),
    requestId: key,
    mode: z.enum(["queue", "steer"]),
    content: promptContent,
    clientTimeZone: z.string().min(1).max(200).optional(),
  }),
  z.strictObject({ kind: z.literal("session-cancel") }),
  z.strictObject({
    kind: z.literal("session-queue"),
    itemId: key,
    action: queueAction,
  }),
  z.strictObject({
    kind: z.literal("settings-describe"),
    ns: z.literal("ui-conversation"),
  }),
  z
    .strictObject({
      kind: z.literal("stream-poll"),
      stream: z.enum([
        "events",
        "access",
        "workspace",
        "session-control",
        "session-follow",
        "session-page",
        "user-question-wait",
      ]),
      cursor: z.string().min(1).max(100).optional(),
      request: z
        .union([followRequest, questionWaitRequest, pageRequest])
        .optional(),
    })
    .refine(
      (value) =>
        value.request === undefined ||
        (value.stream === "session-follow"
          ? followRequest.safeParse(value.request).success
          : value.stream === "session-page"
            ? pageRequest.safeParse(value.request).success
            : value.stream === "user-question-wait" &&
              questionWaitRequest.safeParse(value.request).success),
      "The native stream request must match its stream",
    )
    .refine(
      (value) =>
        (value.stream !== "user-question-wait" &&
          value.stream !== "session-page") ||
        value.cursor !== undefined ||
        value.request !== undefined,
      "A new history page or question wait requires its request",
    ),
  z.strictObject({
    kind: z.literal("stream-close"),
    stream: z.enum([
      "events",
      "access",
      "workspace",
      "session-control",
      "session-follow",
      "session-page",
      "user-question-wait",
    ]),
    cursor: z.string().min(1).max(100),
  }),
  z.strictObject({ kind: z.literal("model-catalog") }),
  z.strictObject({
    kind: z.literal("model-select"),
    provider: key,
    model: key,
    reasoningEffort: key.optional(),
  }),
  z.strictObject({
    kind: z.literal("file-upload-start"),
    name: z.string().min(1).max(255).optional(),
    image: imageMetadata.optional(),
    promptImage: z.boolean().optional(),
    bytes: z.number().int().min(0).max(uploadMaxBytes),
  }),
  z.strictObject({
    kind: z.literal("file-upload-part"),
    uploadId: key,
    index: z.number().int().nonnegative().max(512),
    data: z.string().min(1).max(32768),
  }),
  z.strictObject({ kind: z.literal("file-upload-finish"), uploadId: key }),
  z.strictObject({ kind: z.literal("file-upload-abort"), uploadId: key }),
  z.strictObject({
    kind: z.literal("attachment-read"),
    attachment: imageUploadValue.shape.image.optional(),
    attachmentId: key,
    offset: sequence.optional(),
    maxBytes: z.number().int().positive().max(24576).optional(),
  }),
  z.strictObject({ kind: z.literal("skills-list") }),
  z.strictObject({ kind: z.literal("permissions-catalog") }),
  z.strictObject({ kind: z.literal("commands-list") }),
  z.strictObject({
    kind: z.literal("commands-execute"),
    command: z.literal("permission"),
    preset: key,
  }),
  z.strictObject({
    kind: z.literal("user-question-answer"),
    callId: key,
    answer: answerSchema,
  }),
  z.strictObject({
    kind: z.literal("interaction-result"),
    clientId: key,
    eventId: key,
    outcome: interactionOutcome,
  }),
]);
export type ProjectNativeOperation = z.infer<typeof ProjectNativeOperation>;
export const ProjectSessionNativeOperationSchema = ProjectNativeOperation;
export type ProjectSessionNativeOperation = ProjectNativeOperation;
export type ProjectNativeJson = z.infer<ReturnType<typeof z.json>>;

type StreamName = Extract<
  ProjectNativeOperation,
  { kind: "stream-poll" }
>["stream"];
type PollResult = {
  frames: ProjectNativeJson[];
  cursor: string;
  closed?: boolean;
  encodedFrames?: { encoding: "gzip"; decodedBytes: number; data: string };
  framePart?: {
    id: string;
    offset: number;
    totalBytes: number;
    data: string;
    eof: boolean;
    encoding?: "gzip-frame" | "gzip-frames";
    decodedBytes?: number;
  };
};
type HeldDelivery =
  | { kind: "frame"; value: ProjectNativeJson }
  | { kind: "failed"; error: unknown };
type InteractionResolution =
  | { kind: "next" }
  | { kind: "result"; value: unknown };
type PendingInteraction = {
  event: "approval/request" | "user-questions/request";
  request: ApprovalRequestEvent | AskUserQuestionRequestEvent;
  settle(value: InteractionResolution): void;
  reject(error: Error): void;
};
interface StreamState {
  readonly id: string;
  readonly binding: string;
  readonly stream: StreamName;
  readonly codec: "gzip" | undefined;
  readonly abort: AbortController;
  readonly iterator: AsyncIterator<unknown>;
  readonly cached: Map<string, PollResult>;
  next: number;
  touchedAt: number;
  pending?: Promise<IteratorResult<unknown>>;
  polling?: Promise<PollResult>;
  closed?: boolean;
  expiry?: ReturnType<typeof setTimeout>;
  delivery?:
    | HeldDelivery
    | { kind: "parts"; id: string; bytes: Buffer; offset: number;
        encoding?: "gzip-frame" | "gzip-frames"; decodedBytes?: number;
        following?: HeldDelivery };
}
type ScopedServices = <K extends string & keyof Context>(
  name: K,
) => Context[K] | undefined;
interface UploadState {
  readonly binding: string;
  readonly id: string;
  readonly name: string | undefined;
  readonly image: z.infer<typeof imageMetadata> | undefined;
  readonly promptImage: boolean;
  readonly bytes: number;
  readonly abort: AbortController;
  readonly chunks: Uint8Array[];
  phase: "receiving" | "finishing" | "completed" | "failed";
  receivedBytes: number;
  expiry?: ReturnType<typeof setTimeout>;
  result?: Promise<NativeUploadValue>;
}
interface EventState {
  readonly binding: string;
  readonly clientId: string;
  readonly queue: AsyncQueue;
  readonly pending: Map<string, PendingInteraction>;
  readonly disposers: (() => void)[];
}
export interface ProjectNativeOwnerOptions {
  readonly ctx: Context;
  readonly authorizeBinding: (
    binding: ProjectSessionNativeBinding,
    access: "read" | "write",
  ) => Promise<void>;
  readonly withAgent: <T>(
    binding: ProjectSessionNativeBinding,
    operation: (agent: Agent) => Promise<T>,
  ) => Promise<T>;
  readonly maxBytes?: number;
  readonly pollWaitMs?: number;
}
export class ProjectSessionNativeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ProjectSessionNativeError";
  }
}

class AsyncQueue implements AsyncIterable<unknown> {
  private readonly values: unknown[] = [];
  private wake?: () => void;
  private closed = false;
  private failure?: Error;
  push(value: unknown): void {
    if (this.closed) return;
    if (this.values.length >= 128) {
      this.failure = new ProjectSessionNativeError(
        "STREAM_OVERFLOW",
        "Native event consumer fell behind; reopen the stream",
      );
      this.values.length = 0;
      this.end();
      return;
    }
    this.values.push(value);
    this.wake?.();
  }
  end(): void {
    this.closed = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
    while (!this.closed || this.values.length) {
      if (!this.values.length) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        this.wake = undefined;
        continue;
      }
      yield this.values.shift();
    }
    if (this.failure) throw this.failure;
  }
}

function bindingKey(binding: ProjectSessionNativeBinding): string {
  return JSON.stringify(binding);
}
export function projectNativeOperationWrites(
  operation: ProjectNativeOperation,
): boolean {
  return (
    operation.kind === "session-prompt" ||
    operation.kind === "session-cancel" ||
    operation.kind === "session-queue" ||
    operation.kind === "commands-execute" ||
    operation.kind === "interaction-result" ||
    operation.kind === "user-question-answer" ||
    operation.kind === "model-select" ||
    operation.kind.startsWith("file-upload-") ||
    (operation.kind === "stream-poll" &&
      operation.stream === "user-question-wait")
  );
}
function json(value: unknown): ProjectNativeJson {
  return z.json().parse(JSON.parse(JSON.stringify(value)));
}
function error(code: string, message: string): never {
  throw new ProjectSessionNativeError(code, message);
}

export class ProjectNativeOwner {
  private readonly streams = new Map<string, StreamState>();
  private opening = 0;
  private stopped = false;
  private readonly uploads = new Map<string, UploadState>();
  private readonly events = new Map<string, EventState>();
  private readonly maxBytes: number;
  private readonly pollWaitMs: number;
  constructor(private readonly options: ProjectNativeOwnerOptions) {
    this.maxBytes = options.maxBytes ?? 48 * 1024;
    this.pollWaitMs = options.pollWaitMs ?? 50;
    if (
      !Number.isSafeInteger(this.maxBytes) ||
      this.maxBytes < 1024 ||
      this.maxBytes > 48 * 1024
    )
      error(
        "INVALID_BUDGET",
        "Native result budget must be between 1024 and 49152 bytes",
      );
    if (
      !Number.isFinite(this.pollWaitMs) ||
      this.pollWaitMs < 0 ||
      this.pollWaitMs > 1000
    )
      error(
        "INVALID_POLL_WAIT",
        "Native poll wait must be between 0 and 1000 ms",
      );
  }
  async invoke(
    rawBinding: ProjectSessionNativeBinding,
    rawOperation: ProjectNativeOperation,
    _commandId: string,
  ): Promise<ProjectNativeJson> {
    const binding = ProjectSessionNativeBindingSchema.parse(rawBinding);
    const operation = ProjectNativeOperation.parse(rawOperation);
    this.checkSize({ binding, operation }, "REQUEST_TOO_LARGE");
    const access = projectNativeOperationWrites(operation) ? "write" : "read";
    await this.options.authorizeBinding(binding, access);
    this.prune();
    const ctx = this.options.ctx;
    const sessionId = SessionId(binding.sessionId);
    const signal = new AbortController().signal;
    let result: unknown;
    switch (operation.kind) {
      case "native-capabilities":
        result = await this.capabilities(binding);
        break;
      case "session-list":
        result = {
          items: (await ctx.sessionController.list({}, signal)).items
            .filter((item) => item.sessionId === sessionId)
            .map((item) =>
              item.projections
                ? {
                    ...item,
                    projections: {
                      ...item.projections,
                      values: this.projectionValues(item.projections.values),
                    },
                  }
                : item,
            ),
        };
        break;
      case "session-projections":
        result = this.projectionResult(
          await ctx.sessionController.projections({ sessionId }, signal),
        );
        break;
      case "session-excerpt": result = await this.excerpt(sessionId, signal); break;
      case "session-page": {
        const { kind: _, ...request } = operation;
        result = await ctx.sessionController.page(
          { ...request, address: { kind: "session", sessionId } },
          signal,
        );
        break;
      }
      case "session-prompt": {
        const { kind: _, requestId, ...request } = operation;
        const images = request.content.filter(
          (part) => part.type === "image" || part.type === "image-upload",
        );
        const stagedImageCount = request.content.some(part => part.type === "file")
          ? await this.options.withAgent(binding, async agent => request.content.filter(part => part.type === "file").filter(part => {
              const staged = ctx.get("fileUploads")?.resolve(agent, part.receiptId);
              return staged && "type" in staged && staged.type === "image";
            }).length)
          : 0;
        if (
          images.length + stagedImageCount > 1 ||
          images.some(
            (part) =>
              part.type === "image" &&
              this.decode(part.data).byteLength > uploadMaxBytes,
          )
        )
          error(
            "IMAGE_LIMIT",
            "Project native images are limited to one image and 8 MiB per message",
          );
        const content = await Promise.all(
          request.content.map((part) =>
            part.type === "image-upload"
              ? this.uploadedImage(binding, part.uploadId)
              : part,
          ),
        );
        result = await ctx.sessionController.prompt(
          {
            ...request,
            content,
            requestId: brandString<SessionRequestId>(requestId),
            sessionId,
          },
          signal,
        );
        break;
      }
      case "session-cancel":
        result = ctx.sessionController.cancel({ sessionId });
        break;
      case "session-queue":
        result = await ctx.sessionController.updateQueue({
          sessionId,
          itemId: MessageId(operation.itemId),
          action: operation.action,
        });
        break;
      case "settings-describe":
        result = {
          writable: false,
          hasDocument: false,
          namespaces: (
            ctx.get("settings")?.describe({ redactSecrets: true }) ?? []
          )
            .filter((item) => item.ns === operation.ns)
            .map((item) => ({
              ...item,
              ns: String(item.ns),
              secrets: item.secrets ?? [],
            })),
        };
        break;
      case "stream-poll":
        result = await this.poll(binding, operation);
        break;
      case "stream-polls":
        result = await this.pollGroup(binding, operation);
        break;
      case "stream-close":
        this.closeCursor(binding, operation.stream, operation.cursor);
        result = { closed: true };
        break;
      case "model-catalog":
        result = await hostModelCatalog(ctx);
        break;
      case "model-select": {
        const { kind: _, ...selection } = operation;
        result = await ctx.sessionController.selectModel({
          ...selection,
          sessionId,
        });
        break;
      }
      case "file-upload-start":
        result = this.beginUpload(binding, operation);
        break;
      case "file-upload-part":
        result = this.uploadPart(binding, operation);
        break;
      case "file-upload-finish":
        result = await this.finishUpload(binding, operation.uploadId);
        break;
      case "file-upload-abort": {
        const upload = this.uploadFor(binding, operation.uploadId);
        upload.abort.abort();
        this.removeUpload(upload);
        result = { aborted: true };
        break;
      }
      case "attachment-read": {
        if (operation.attachment && operation.attachment.attachmentId !== operation.attachmentId)
          error("INVALID_ATTACHMENT", "The image reference and requested attachment identity differ");
        const query = ctx.get("sessionQuery");
        if (!query) error("UNSUPPORTED", "Project image authorization needs the session query service");
        const observation = await query.observeSession(sessionId, { signal, projectionMode: "none" });
        let reference: ReturnType<typeof referencedProjectImage>;
        try { reference = referencedProjectImage(observation.events, operation.attachmentId); }
        finally { observation[Symbol.dispose](); }
        if (!reference) error("INVALID_ATTACHMENT", "Image is not referenced by this project session");
        const value = await ctx.attachments.readImage(reference, signal);
        const bytes = value.data;
        if (bytes.byteLength > uploadMaxBytes) error("IMAGE_LIMIT", "Project image exceeds its byte limit");
        const offset = operation.offset ?? 0;
        if (offset > bytes.byteLength)
          error(
            "INVALID_OFFSET",
            "Attachment offset exceeds its exact byte length",
          );
        const end = Math.min(
          bytes.byteLength,
          offset + (operation.maxBytes ?? 24576),
        );
        result = {
          attachment: value.ref,
          data: Buffer.from(bytes.subarray(offset, end)).toString("base64"),
          offset,
          totalBytes: bytes.byteLength,
          eof: end === bytes.byteLength,
        };
        break;
      }
      case "skills-list": {
        const catalog = ctx.get("sessionSkillCatalog");
        if (!catalog)
          error("UNSUPPORTED", "Owner session skill catalog is unavailable");
        result = await catalog.list({ sessionId }, signal);
        break;
      }
      case "permissions-catalog": {
        result = await this.readServices(binding, async (service) => {
          const permissions = service("permissionPresets");
          if (!permissions)
            error(
              "UNSUPPORTED",
              "Owner session permission presets are unavailable",
            );
          return permissions.catalog();
        });
        break;
      }
      case "commands-list":
        {
          const agent = ctx.agents.get(sessionId);
          result = agent ? this.permissionCommands(agent) : [];
        }
        break;
      case "commands-execute":
        result = await this.options.withAgent(binding, async (agent) => {
          const commands = this.service(agent, "commands");
          const descriptor = this.permissionCommands(agent)[0];
          if (!commands || !descriptor)
            error(
              "UNSUPPORTED",
              "Owner session permission command is unavailable",
            );
          const permissions = this.service(agent, "permissionPresets");
          if (!permissions?.names.includes(operation.preset))
            error(
              "INVALID_PRESET",
              "The permission preset is not available on this owner session",
            );
          return (
            (await commands.execute(
              agent,
              `/permission ${operation.preset}`,
              [],
              signal,
            )) ??
            error(
              "UNSUPPORTED",
              "Owner session permission command is unavailable",
            )
          );
        });
        break;
      case "user-question-answer": {
        if (!ctx.agents.get(sessionId)) {
          const projected = await ctx.sessionController.projections(
            { sessionId },
            signal,
          );
          if (
            !projected?.values.userQuestions?.active.some(
              (question) =>
                question.callId === operation.callId &&
                question.state === "continued",
            )
          ) {
            result = false;
            break;
          }
        }
        result = await this.options.withAgent(binding, async (agent) => {
          const questions = this.service(agent, "userQuestions");
          if (!questions)
            error("UNSUPPORTED", "Owner user question service is unavailable");
          return questions.answer(
            agent,
            ToolCallId(operation.callId),
            operation.answer,
          );
        });
        break;
      }
      case "interaction-result":
        result = this.answer(binding, operation);
        break;
    }
    const value = json(result);
    this.checkSize(value, "RESULT_TOO_LARGE");
    return value;
  }
  dispose(): void {
    this.stopped = true;
    for (const stream of [...this.streams.values()]) this.close(stream);
    for (const upload of [...this.uploads.values()]) {
      upload.abort.abort();
      this.removeUpload(upload);
    }
  }
  private checkSize(value: unknown, code: string): void {
    if (Buffer.byteLength(JSON.stringify(value)) > this.maxBytes)
      error(
        code,
        "Native value exceeds the bound transport budget; request a smaller history window or restart the stream",
      );
  }
  private imageLimits(limits: ImageAttachmentLimits) {
    return {
      ...limits,
      mediaTypes: [...limits.mediaTypes],
      maxImageBytes: Math.min(limits.maxImageBytes, uploadMaxBytes),
      maxMessageImageBytes: Math.min(
        limits.maxMessageImageBytes,
        uploadMaxBytes,
      ),
      maxImagesPerMessage: Math.min(limits.maxImagesPerMessage, 1),
    };
  }
  private projectionValues(
    values: SessionProjectionValues,
  ): SessionProjectionValues {
    return values.imageLimits
      ? Object.assign({}, values, {
          imageLimits: this.imageLimits(values.imageLimits),
        })
      : values;
  }
  private projectionBaseline(
    value: SessionProjectionBaseline,
  ): SessionProjectionBaseline {
    return { ...value, values: this.projectionValues(value.values) };
  }
  private async excerpt(sessionId: SessionId, signal: AbortSignal) {
    const ctx = this.options.ctx;
    const projection = await ctx.sessionController.projections({ sessionId }, signal);
    if (!projection || projection.kind !== "sequenced") error("UNAVAILABLE", "An exact ordinary session cut is unavailable");
    const asOfSeq = projection.asOfSeq;
    const page = asOfSeq < 0 ? { records: [], hasMore: false } : await ctx.sessionController.page({ address: { kind: "session", sessionId }, throughSeq: asOfSeq, maxMessages: 16 }, signal);
    const message = z.object({ role: z.enum(["user", "assistant"]), source: z.object({ kind: z.string() }).passthrough(), content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()) }).passthrough();
    const rows: string[] = [];
    for (const record of page.records) {
      const event = record.event;
      let value: unknown;
      if (event.type === "user/message") value = event.data;
      else if (event.type === "assistant/message") value = z.object({ message: z.unknown() }).passthrough().parse(event.data).message;
      else continue;
      const parsed = message.safeParse(value);
      if (!parsed.success || !["user", "model", "dsh-task-result"].includes(parsed.data.source.kind)) continue;
      const text = parsed.data.content.filter(part => part.type === "text").map(part => part.text ?? "").join("\n");
      if (text) rows.push(`[${parsed.data.role}] ${text}`);
    }
    const all = Array.from(rows.join("\n")), maximum = Math.min(all.length, 12000);
    let low = 0, high = maximum;
    while (low < high) {
      const count = Math.ceil((low + high) / 2), summary = all.slice(all.length - count).join("");
      if (Buffer.byteLength(JSON.stringify({ asOfSeq, summary, truncated: page.hasMore || count < all.length })) <= 12 * 1024) low = count;
      else high = count - 1;
    }
    return { asOfSeq, summary: all.slice(all.length - low).join(""), truncated: page.hasMore || low < all.length };
  }
  private projectionResult(
    value: SessionProjectionsValue,
  ): SessionProjectionsValue {
    return value === null
      ? null
      : { ...value, values: this.projectionValues(value.values) };
  }
  private async *follow(
    source: AsyncIterable<SessionFollowFrame>,
  ): AsyncGenerator<SessionFollowFrame> {
    for await (const frame of source)
      yield frame.type === "snapshot"
        ? { ...frame, projections: this.projectionBaseline(frame.projections) }
        : frame;
  }
  private decode(data: string): Uint8Array {
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data)
      error(
        "INVALID_BASE64",
        "Native attachment bytes must use canonical base64",
      );
    return bytes;
  }
  private beginUpload(
    binding: ProjectSessionNativeBinding,
    operation: Extract<ProjectNativeOperation, { kind: "file-upload-start" }>,
  ): unknown {
    if (!this.options.ctx.get("fileUploads"))
      error("UNSUPPORTED", "The owner has no native file upload service");
    if (
      [...this.uploads.values()].filter(
        (upload) =>
          upload.phase === "receiving" || upload.phase === "finishing",
      ).length >= 2 ||
      this.uploads.size >= 16
    )
      error("UPLOAD_LIMIT", "At most two project native uploads may be active");
    if (operation.promptImage && (!operation.image || typeof Reflect.get(this.options.ctx.get("fileUploads") ?? {}, "uploadImageStream") !== "function"))
      error("UNSUPPORTED", "The owner does not support staged prompt images");
    const upload: UploadState = {
      id: randomUUID(),
      binding: bindingKey(binding),
      name: operation.name,
      image: operation.image,
      promptImage: operation.promptImage === true,
      bytes: operation.bytes,
      receivedBytes: 0,
      abort: new AbortController(),
      chunks: [],
      phase: "receiving",
    };
    this.uploads.set(upload.id, upload);
    this.touchUpload(upload);
    return {
      uploadId: upload.id,
      chunkBytes: 24576,
      maxBytes: uploadMaxBytes,
    };
  }
  private uploadFor(
    binding: ProjectSessionNativeBinding,
    id: string,
  ): UploadState {
    const upload = this.uploads.get(id);
    if (!upload || upload.binding !== bindingKey(binding))
      error(
        "UPLOAD_RESET",
        "The native upload belongs to another binding or is no longer available",
      );
    this.touchUpload(upload);
    return upload;
  }
  private touchUpload(upload: UploadState): void {
    if (upload.expiry !== undefined) clearTimeout(upload.expiry);
    upload.expiry = setTimeout(() => {
      upload.abort.abort();
      this.removeUpload(upload);
    }, 120000);
    upload.expiry.unref();
  }
  private removeUpload(upload: UploadState): void {
    this.uploads.delete(upload.id);
    if (upload.expiry !== undefined) clearTimeout(upload.expiry);
    upload.chunks.length = 0;
  }
  private uploadPart(
    binding: ProjectSessionNativeBinding,
    operation: Extract<ProjectNativeOperation, { kind: "file-upload-part" }>,
  ): unknown {
    const upload = this.uploadFor(binding, operation.uploadId);
    if (upload.phase !== "receiving")
      error("UPLOAD_FINISHING", "The upload is no longer accepting chunks");
    const bytes = this.decode(operation.data);
    if (!bytes.byteLength || bytes.byteLength > 24576)
      error(
        "UPLOAD_PART_LIMIT",
        "Native upload chunks must contain between one byte and 24 KiB",
      );
    const previous = upload.chunks[operation.index];
    if (previous) {
      if (!Buffer.from(previous).equals(bytes))
        error(
          "UPLOAD_PART_CONFLICT",
          "A retried upload chunk has different bytes",
        );
    } else {
      if (operation.index !== upload.chunks.length)
        error(
          "UPLOAD_PART_ORDER",
          "Native upload chunks must arrive in contiguous index order",
        );
      if (upload.receivedBytes + bytes.byteLength > upload.bytes)
        error(
          "UPLOAD_SIZE",
          "The native upload exceeds its declared byte count",
        );
      upload.chunks.push(bytes);
      upload.receivedBytes += bytes.byteLength;
    }
    return {
      accepted: true,
      nextIndex: upload.chunks.length,
      receivedBytes: upload.receivedBytes,
    };
  }
  private async finishUpload(
    binding: ProjectSessionNativeBinding,
    id: string,
  ): Promise<NativeUploadValue> {
    const upload = this.uploadFor(binding, id);
    if (upload.result) return upload.result;
    if (upload.receivedBytes !== upload.bytes)
      error(
        "UPLOAD_INCOMPLETE",
        "All declared native upload bytes must arrive before finishing",
      );
    const files = this.options.ctx.get("fileUploads");
    if (!files)
      error("UNSUPPORTED", "The owner has no native file upload service");
    if (upload.image?.sha256) {
      const hash = createHash("sha256");
      for (const chunk of upload.chunks) hash.update(chunk);
      if (hash.digest("hex") !== upload.image.sha256)
        error("UPLOAD_DIGEST", "Image bytes do not match the declared SHA-256");
    }
    upload.phase = "finishing";
    const chunks = upload.chunks.slice();
    const request = {
      sessionId: SessionId(binding.sessionId),
      name: upload.name,
      signal: upload.abort.signal,
      data: (async function* () {
        for (const chunk of chunks) {
          upload.abort.signal.throwIfAborted();
          yield chunk;
        }
      })(),
    };
    const uploadImage: unknown = Reflect.get(files, "uploadImageStream");
    if (upload.promptImage && (!upload.image || typeof uploadImage !== "function"))
      error("UNSUPPORTED", "The owner does not support staged prompt images");
    const store = upload.promptImage && typeof uploadImage === "function"
      ? Promise.resolve(uploadImage.call(files, { ...request, mediaType: upload.image?.mediaType })).then(value => imageUploadValue.parse(value))
      : files.uploadStream(request);
    upload.result = store.then(
      (value) => {
        upload.phase = "completed";
        upload.chunks.length = 0;
        return value;
      },
      (failure) => {
        upload.phase = "failed";
        upload.chunks.length = 0;
        throw failure;
      },
    );
    return upload.result;
  }
  private async uploadedImage(
    binding: ProjectSessionNativeBinding,
    id: string,
  ): Promise<
    Extract<SessionPromptRequest["content"][number], { type: "image" }>
  > {
    const upload = this.uploadFor(binding, id);
    if (!upload.image || upload.phase !== "completed" || !upload.result)
      error("IMAGE_UPLOAD_INCOMPLETE", "A completed image upload is required");
    const metadata = upload.image;
    const receipt = await upload.result;
    return this.options.withAgent(binding, async (agent) => {
      const ctx = this.options.ctx;
      const resolved = ctx.get("fileUploads")?.resolve(agent, receipt.receiptId);
      const file = "file" in receipt ? receipt.file : undefined;
      if (
        !resolved || !file ||
        file.bytes !== upload.bytes ||
        (metadata.sha256 && file.attachmentId !== `sha256:${metadata.sha256}`)
      )
        error(
          "IMAGE_UPLOAD_INVALID",
          "The image receipt or metadata is no longer valid",
        );
      const chunks: Uint8Array[] = [];
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const chunk of ctx.attachments.readFileStream(
        file,
        upload.abort.signal,
      )) {
        bytes += chunk.byteLength;
        if (bytes > upload.bytes || bytes > uploadMaxBytes)
          error("IMAGE_LIMIT", "Stored image exceeds its declared byte count");
        hash.update(chunk);
        chunks.push(chunk);
      }
      if (
        bytes !== upload.bytes ||
        `sha256:${hash.digest("hex")}` !== file.attachmentId
      )
        error(
          "UPLOAD_DIGEST",
          "Stored image bytes do not match the upload metadata",
        );
      return {
        type: "image",
        mediaType: metadata.mediaType,
        data: Buffer.concat(chunks).toString("base64"),
        name: upload.name,
      };
    });
  }
  private service<K extends string & keyof Context>(
    agent: Agent,
    name: K,
  ): Context[K] | undefined {
    return (
      this.options.ctx.get("agentPresets")?.serviceFor(agent, name) ??
      agent.ctx.get(name)
    );
  }
  private permissionCommands(agent: Agent) {
    return (this.service(agent, "commands")?.list(agent) ?? []).filter(
      (command) =>
        command.name === "permission" &&
        command.definitionId === "@deepseek-ai/dsh-permission-presets",
    );
  }
  private async pollGroup(
    binding: ProjectSessionNativeBinding,
    operation: Extract<ProjectNativeOperation, { kind: "stream-polls" }>,
  ) {
    if (this.maxBytes < 7 * 1024)
      error("INVALID_BUDGET", "Native poll groups require a result budget of at least 7 KiB");
    for (const poll of operation.polls) {
      if (!poll.cursor) continue;
      const state = this.stateFor(binding, poll.stream, poll.cursor);
      if (state.codec !== operation.codec)
        error("STREAM_CODEC_CHANGED", "Native stream encoding cannot change during a cursor");
      if (!state.cached.has(poll.cursor) && poll.cursor !== `${state.id}:${state.next}`)
        error("STREAM_CURSOR_EXPIRED", "Native poll cursor is stale; reopen the stream");
    }
    return { polls: await Promise.all(operation.polls.map(async poll => {
      try {
        return { stream: poll.stream, result: await this.poll(binding, { kind: "stream-poll", ...poll }, operation.codec) };
      } catch (failure) {
        return { stream: poll.stream, error: failure instanceof ProjectSessionNativeError ? failure.code : "STREAM_FAILED" };
      }
    })) };
  }
  private pollBudget(stream: StreamName): number {
    if (this.maxBytes < 7 * 1024 || !readStream.safeParse(stream).success) return this.maxBytes;
    return 1024 + Math.floor((this.maxBytes - 7 * 1024) * (stream === "session-follow" ? 29 : 3) / 41);
  }
  private async poll(
    binding: ProjectSessionNativeBinding,
    operation: Extract<ProjectNativeOperation, { kind: "stream-poll" }>,
    codec?: "gzip",
  ): Promise<PollResult> {
    if (this.stopped) error("STREAM_RESET", "Native session hosting is stopping");
    let state: StreamState;
    let cursor = operation.cursor;
    if (cursor) {
      state = this.stateFor(binding, operation.stream, cursor);
      if (state.codec !== codec)
        error("STREAM_CODEC_CHANGED", "Native stream encoding cannot change during a cursor");
      const cached = state.cached.get(cursor);
      if (cached) return cached;
      if (cursor !== `${state.id}:${state.next}`)
        error(
          "STREAM_CURSOR_EXPIRED",
          "Native poll cursor is stale; reopen the stream",
        );
    } else {
      if (this.streams.size + this.opening >= 32)
        error("STREAM_LIMIT", "Too many active project native streams");
      const abort = new AbortController();
      const id = randomUUID();
      this.opening++;
      let source: AsyncIterable<unknown>;
      try {
        source = await this.open(binding, operation, abort.signal, id);
      } catch (failure) {
        abort.abort();
        throw failure;
      } finally {
        this.opening--;
      }
      state = {
        id,
        binding: bindingKey(binding),
        stream: operation.stream,
        codec,
        abort,
        iterator: source[Symbol.asyncIterator](),
        cached: new Map(),
        next: 0,
        touchedAt: Date.now(),
      };
      this.streams.set(id, state);
      if (this.stopped) {
        this.close(state);
        error("STREAM_RESET", "Native session hosting is stopping");
      }
      cursor = `${id}:0`;
    }
    state.touchedAt = Date.now();
    if (state.expiry !== undefined) clearTimeout(state.expiry);
    state.expiry = setTimeout(() => this.close(state), 120000);
    state.expiry.unref();
    if (state.polling) return state.polling;
    const activeCursor = cursor;
    state.polling = this.readPoll(state)
      .then((result) => {
        if (state.closed) error("STREAM_RESET", "Native stream was closed while polling");
        state.cached.set(activeCursor, result);
        while (state.cached.size > 8) {
          const oldest = state.cached.keys().next().value;
          if (oldest !== undefined) state.cached.delete(oldest);
        }
        return result;
      })
      .finally(() => {
        state.polling = undefined;
      });
    return state.polling;
  }
  private async readPoll(state: StreamState): Promise<PollResult> {
    const budget = this.pollBudget(state.stream);
    const result: PollResult = {
      frames: [],
      cursor: `${state.id}:${state.next + 1}`,
    };
    if (state.delivery?.kind === "parts") {
      this.framePart(state, result, budget);
      state.next++;
      return result;
    }
    const timeout = Symbol("poll-timeout");
    const started = Date.now();
    let collectedBytes = 2;
    try {
      if (state.delivery?.kind === "failed") throw state.delivery.error;
      while (result.frames.length < 32) {
        if (state.closed) error("STREAM_RESET", "Native stream was closed while polling");
        let frame: ProjectNativeJson;
        if (state.delivery?.kind === "frame") {
          frame = state.delivery.value;
          state.delivery = undefined;
        } else {
          state.pending ??= Promise.resolve().then(() => state.iterator.next());
          let timer: ReturnType<typeof setTimeout> | undefined;
          let next: IteratorResult<unknown> | typeof timeout;
          try {
            next = await Promise.race([
              state.pending,
              new Promise<typeof timeout>(resolve => {
                timer = setTimeout(() => resolve(timeout), result.frames.length ? 0 : this.pollWaitMs);
              }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
          if (state.closed) error("STREAM_RESET", "Native stream was closed while polling");
          if (next === timeout) break;
          state.pending = undefined;
          if (next.done) { result.closed = true; break; }
          frame = json(next.value);
        }
        const bytes = Buffer.from(JSON.stringify(frame));
        if (bytes.byteLength > logicalFrameMaxBytes)
          error("FRAME_TOO_LARGE", "Native logical frame exceeds 8 MiB");
        const nextBytes = collectedBytes + bytes.byteLength + (result.frames.length ? 1 : 0);
        if (state.codec === "gzip" ? nextBytes > 64 * 1024 :
          Buffer.byteLength(JSON.stringify({ ...result, frames: [...result.frames, frame] })) > budget) {
          if (result.frames.length) state.delivery = { kind: "frame", value: frame };
          else {
            const compressed = state.codec === "gzip" ? gzipSync(bytes) : undefined;
            state.delivery = compressed && compressed.byteLength < bytes.byteLength ?
              { kind: "parts", id: randomUUID(), bytes: compressed, offset: 0, encoding: "gzip-frame", decodedBytes: bytes.byteLength } :
              { kind: "parts", id: randomUUID(), bytes, offset: 0 };
            this.framePart(state, result, budget);
          }
          break;
        }
        result.frames.push(frame);
        collectedBytes = nextBytes;
        if (Date.now() - started >= 5) break;
      }
    } catch (failure) {
      if (result.frames.length && !state.closed) {
        state.delivery = { kind: "failed", error: failure };
      } else { this.close(state); throw failure; }
    }
    if (state.codec === "gzip" && Buffer.byteLength(JSON.stringify(result)) > budget) {
      const bytes = Buffer.from(JSON.stringify(result.frames));
      const compressed = gzipSync(bytes);
      result.frames = [];
      result.encodedFrames = { encoding: "gzip", decodedBytes: bytes.byteLength, data: compressed.toString("base64") };
      if (Buffer.byteLength(JSON.stringify(result)) > budget) {
        result.encodedFrames = undefined;
        const following = state.delivery;
        if (following?.kind === "parts") error("STREAM_RESET", "Native delivery already contains frame parts");
        state.delivery = { kind: "parts", id: randomUUID(), bytes: compressed, offset: 0, encoding: "gzip-frames", decodedBytes: bytes.byteLength, following };
        delete result.closed;
        this.framePart(state, result, budget);
      }
    }
    state.next++;
    return result;
  }
  private framePart(state: StreamState, result: PollResult, budget: number): void {
    const frame = state.delivery;
    if (frame?.kind !== "parts") error("STREAM_RESET", "Native frame is no longer available");
    const offset = frame.offset;
    const bytes = Math.min(22 * 1024, Math.floor(((budget - 512) * 3) / 4));
    const end = Math.min(offset + bytes, frame.bytes.byteLength);
    result.framePart = {
      id: frame.id,
      offset,
      totalBytes: frame.bytes.byteLength,
      data: frame.bytes.subarray(offset, end).toString("base64"),
      eof: end === frame.bytes.byteLength,
      ...(frame.encoding ? { encoding: frame.encoding, decodedBytes: frame.decodedBytes } : {}),
    };
    this.checkSize(result, "FRAME_TOO_LARGE");
    if (result.framePart.eof) state.delivery = frame.following;
    else frame.offset = end;
  }
  private stateFor(
    binding: ProjectSessionNativeBinding,
    stream: StreamName,
    cursor: string,
  ): StreamState {
    const id = cursor.slice(0, cursor.lastIndexOf(":"));
    const state = this.streams.get(id);
    if (
      !state ||
      state.binding !== bindingKey(binding) ||
      state.stream !== stream
    )
      error(
        "STREAM_RESET",
        "Native stream belongs to another binding or is no longer available",
      );
    return state;
  }
  private closeCursor(
    binding: ProjectSessionNativeBinding,
    stream: StreamName,
    cursor: string,
  ): void {
    this.close(this.stateFor(binding, stream, cursor));
  }
  private close(state: StreamState): void {
    if (state.closed) return;
    state.closed = true;
    state.abort.abort();
    this.streams.delete(state.id);
    state.delivery = undefined;
    if (state.expiry !== undefined) clearTimeout(state.expiry);
    const events = this.events.get(state.id);
    if (events) {
      this.events.delete(state.id);
      events.queue.end();
      for (const pending of events.pending.values())
        pending.settle({ kind: "next" });
      for (const dispose of events.disposers) dispose();
    }
    void state.iterator.return?.().catch(() => {});
  }
  private prune(): void {
    for (const state of this.streams.values())
      if (Date.now() - state.touchedAt > 120000) this.close(state);
  }
  private async open(
    binding: ProjectSessionNativeBinding,
    operation: Extract<ProjectNativeOperation, { kind: "stream-poll" }>,
    signal: AbortSignal,
    id: string,
  ): Promise<AsyncIterable<unknown>> {
    const ctx = this.options.ctx;
    switch (operation.stream) {
      case "session-page": {
        const request = pageRequest.parse(operation.request);
        const nativeRequest = {
          ...request,
          address: {
            kind: "session",
            sessionId: SessionId(binding.sessionId),
          } satisfies SessionPageRequest["address"],
        };
        return (async function* () {
          yield await ctx.sessionController.page(nativeRequest, signal);
        })();
      }
      case "session-follow":
        return this.follow(
          ctx.sessionController.follow(
            {
              ...followRequest.parse(operation.request ?? {}),
              address: {
                kind: "session",
                sessionId: SessionId(binding.sessionId),
              },
            },
            signal,
          ),
        );
      case "session-control":
        return this.control(binding, ctx.sessionController.control(signal));
      case "workspace": {
        const controller = ctx.get("workspaceController");
        if (!controller)
          error("UNSUPPORTED", "Owner workspace stream is unavailable");
        return this.workspace(binding, controller.follow(signal));
      }
      case "user-question-wait": {
        const agent = ctx.agents.get(SessionId(binding.sessionId));
        if (!agent) return (async function* () {})();
        const questions = this.service(agent, "userQuestions");
        if (!questions)
          error("UNSUPPORTED", "Owner user question service is unavailable");
        return questions.attachWait(
          agent,
          ToolCallId(questionWaitRequest.parse(operation.request).callId),
          signal,
        );
      }
      case "access":
        return this.access(binding, signal);
      case "events":
        return this.eventStream(binding, signal, id);
    }
  }
  private async *control(
    binding: ProjectSessionNativeBinding,
    source: AsyncIterable<SessionControlFrame>,
  ): AsyncGenerator<unknown> {
    for await (const frame of source) {
      if (frame.type === "baseline") {
        const value = frame.value.projections[SessionId(binding.sessionId)];
        yield {
          type: "baseline",
          value: {
            projections:
              value === undefined
                ? {}
                : { [binding.sessionId]: this.projectionBaseline(value) },
          },
        };
      } else if (frame.sessionId === binding.sessionId)
        yield frame.key === "imageLimits"
          ? {
              ...frame,
              value: json(
                this.imageLimits(
                  z
                    .object({
                      maxImageBytes: z.number(),
                      maxImagesPerMessage: z.number(),
                      maxMessageImageBytes: z.number(),
                      maxImagePixels: z.number(),
                      maxImageDimension: z.number(),
                      mediaTypes: z.array(
                        z.enum([
                          "image/png",
                          "image/jpeg",
                          "image/webp",
                          "image/gif",
                        ]),
                      ),
                    })
                    .parse(frame.value),
                ),
              ),
            }
          : frame;
    }
  }
  private scopedWorkspace(
    binding: ProjectSessionNativeBinding,
    value: WorkspaceView,
  ): WorkspaceView | undefined {
    if (value.workspaceId !== binding.workspaceId) return undefined;
    if (value.path !== binding.cwd)
      error(
        "BINDING_CHANGED",
        "Owner workspace directory no longer matches the authorized binding",
      );
    return {
      ...value,
      sessionIds: value.sessionIds.filter((id) => id === binding.sessionId),
    };
  }
  private workspaceBaseline(
    binding: ProjectSessionNativeBinding,
    baseline: WorkspaceBaseline,
  ): unknown {
    return {
      items: baseline.items.flatMap((value) => {
        const row = this.scopedWorkspace(binding, value);
        return row ? [row] : [];
      }),
      archivedSessionIds: baseline.archivedSessionIds.filter(
        (id) => id === binding.sessionId,
      ),
      pinnedSessionIds: baseline.pinnedSessionIds.filter(
        (id) => id === binding.sessionId,
      ),
    };
  }
  private async *workspace(
    binding: ProjectSessionNativeBinding,
    source: AsyncIterable<WorkspaceFollowFrame>,
  ): AsyncGenerator<unknown> {
    for await (const frame of source)
      switch (frame.type) {
        case "baseline":
        case "replace":
          yield {
            type: frame.type,
            value: this.workspaceBaseline(binding, frame.value),
          };
          break;
        case "upsert": {
          const workspace = this.scopedWorkspace(binding, frame.workspace);
          if (workspace) yield { type: "upsert", workspace };
          break;
        }
        case "remove":
          if (frame.workspaceId === binding.workspaceId) yield frame;
          break;
        case "order":
          yield {
            ...frame,
            workspaceIds: frame.workspaceIds.filter(
              (id) => id === binding.workspaceId,
            ),
          };
          break;
        case "archived":
          yield {
            ...frame,
            archivedSessionIds: frame.archivedSessionIds.filter(
              (id) => id === binding.sessionId,
            ),
          };
          break;
        case "pinned":
          yield {
            ...frame,
            pinnedSessionIds: frame.pinnedSessionIds.filter(
              (id) => id === binding.sessionId,
            ),
          };
          break;
      }
  }
  private async readServices<T>(
    binding: ProjectSessionNativeBinding,
    operation: (service: ScopedServices) => Promise<T>,
  ): Promise<T> {
    const ctx = this.options.ctx;
    const live = ctx.agents.get(SessionId(binding.sessionId));
    if (live) return operation((name) => this.service(live, name));
    const presets = ctx.get("agentPresets");
    if (!presets) return operation((name) => ctx.get(name));
    const inspection = await ctx.sessionController.inspect(
      SessionId(binding.sessionId),
    );
    const lease = await presets.acquireScope(inspection.meta.agentPreset);
    const scope = createScope(ctx, {}, { parent: lease.key });
    try {
      return await operation(
        (name) => presets.serviceFor(scope, name) ?? ctx.get(name),
      );
    } finally {
      await scope.dispose();
      await lease[Symbol.asyncDispose]();
    }
  }
  private async capabilities(binding: ProjectSessionNativeBinding) {
    return this.readServices(binding, async (service) => ({
      approval: true,
      userQuestions: true,
      timedQuestions: true,
      commands:
        service("commands") !== undefined &&
        service("permissionPresets") !== undefined,
      permissions: service("permissionPresets") !== undefined,
      skills:
        service("skills") !== undefined &&
        service("sessionSkillCatalog") !== undefined,
      modelCatalog: true,
      modelSelect: true,
      files: service("fileUploads") !== undefined,
      stagedImages: typeof Reflect.get(service("fileUploads") ?? {}, "uploadImageStream") === "function",
      uploadMaxBytes,
      imageMaxBytes: uploadMaxBytes,
    }));
  }
  private async *access(
    binding: ProjectSessionNativeBinding,
    signal: AbortSignal,
  ): AsyncGenerator<unknown> {
    let writable = true;
    try {
      await this.options.authorizeBinding(binding, "write");
    } catch {
      writable = false;
    }
    const capabilities = await this.capabilities(binding);
    yield {
      type: "baseline",
      owner: false,
      grants: [
        {
          resource: { kind: "session", id: binding.sessionId },
          actions: [
            "session/page",
            "session/projections",
            "session/follow",
            "session/attachment",
            ...(capabilities.skills ? ["skills/list"] : []),
            ...(capabilities.commands ? ["commands/list"] : []),
            ...(writable
              ? [
                  "session/prompt",
                  "session/cancel",
                  "session/updateQueue",
                  "session/selectModel",
                  ...(capabilities.files ? ["fileUploads/upload"] : []),
                  ...(capabilities.commands ? ["commands/execute"] : []),
                  ...(capabilities.userQuestions
                    ? ["userQuestions/answer", "userQuestions/attachWait"]
                    : []),
                ]
              : []),
          ],
        },
        {
          resource: { kind: "global" },
          actions: [
            "session/list",
            "session/control",
            "settings/describe",
            "remoteAccess/follow",
            "workspace/follow",
            "session/modelCatalog",
            "models/catalog",
            ...(capabilities.permissions ? ["permissionPresets/catalog"] : []),
          ],
        },
      ],
    };
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }
  private async eventStream(
    binding: ProjectSessionNativeBinding,
    signal: AbortSignal,
    id: string,
  ): Promise<AsyncIterable<unknown>> {
    const state: EventState = {
      binding: bindingKey(binding),
      clientId: id,
      queue: new AsyncQueue(),
      pending: new Map(),
      disposers: [],
    };
    const ctx = this.options.ctx;
    state.queue.push({
      type: "ready",
      clientId: id,
      host: { home: homedir() },
    });
    this.events.set(id, state);
    const safePush = (value: unknown) => state.queue.push(value);
    state.disposers.push(
      ctx.on("api-session/added", (summary) => {
        if (summary.sessionId === binding.sessionId)
          safePush({
            type: "emit",
            event: "api-session/added",
            args: [
              summary.projections
                ? {
                    ...summary,
                    projections: {
                      ...summary.projections,
                      values: this.projectionValues(summary.projections.values),
                    },
                  }
                : summary,
            ],
          });
      }),
      ctx.on("api-session/status", (sessionId, running) => {
        if (sessionId === binding.sessionId)
          safePush({
            type: "emit",
            event: "api-session/status",
            args: [sessionId, running],
          });
      }),
      ctx.on("api-session/activity", (sessionId, updatedAt) => {
        if (sessionId === binding.sessionId)
          safePush({
            type: "emit",
            event: "api-session/activity",
            args: [sessionId, updatedAt],
          });
      }),
      ctx.on("api-session/removed", (sessionId) => {
        if (sessionId === binding.sessionId)
          safePush({
            type: "emit",
            event: "api-session/removed",
            args: [sessionId],
          });
      }),
      ctx.on("api-session/error", (sessionId, message) => {
        if (sessionId === binding.sessionId)
          safePush({
            type: "emit",
            event: "api-session/error",
            args: [sessionId, message],
          });
      }),
    );
    const attached = new WeakSet<Agent>();
    const attach = (agent: Agent) => {
      if (
        agent.id !== binding.sessionId ||
        ctx.agents.get(SessionId(binding.sessionId)) !== agent ||
        attached.has(agent)
      )
        return;
      attached.add(agent);
      state.disposers.push(
        agent.ctx.on("approval/request", async (request, next) =>
          request.agent !== agent || ctx.agents.get(agent.id) !== agent
            ? next()
            : approvalOutcome.parse(
                await this.interaction(
                  state,
                  binding,
                  "approval/request",
                  request,
                  next,
                ),
              ),
        ),
      );
      state.disposers.push(
        agent.ctx.on("user-questions/request", async (request, next) =>
          request.agent !== agent || ctx.agents.get(agent.id) !== agent
            ? next()
            : answerSchema.parse(
                await this.interaction(
                  state,
                  binding,
                  "user-questions/request",
                  request,
                  next,
                ),
              ),
        ),
      );
    };
    state.disposers.push(
      ctx.on("agent/created", ({ agent }) => {
        if (agent.id !== binding.sessionId) return;
        attach(agent);
        safePush({ type: "emit", event: "commands/change", args: [] });
        safePush({
          type: "emit",
          event: "permission-presets/catalog-changed",
          args: [],
        });
        return undefined;
      }),
    );
    state.disposers.push(
      ctx.on("agent/disposed", ({ agent }) => {
        if (agent.id !== binding.sessionId) return;
        for (const pending of state.pending.values())
          if (pending.request.agent === agent) pending.settle({ kind: "next" });
      }),
    );
    const live = ctx.agents.get(SessionId(binding.sessionId));
    if (live) attach(live);
    signal.addEventListener("abort", () => state.queue.end(), { once: true });
    return state.queue;
  }
  private async interaction(
    state: EventState,
    binding: ProjectSessionNativeBinding,
    event: "approval/request" | "user-questions/request",
    request: ApprovalRequestEvent | AskUserQuestionRequestEvent,
    next: () => Promise<unknown>,
  ): Promise<unknown> {
    try {
      await this.options.authorizeBinding(binding, "write");
    } catch {
      return next();
    }
    if (this.events.get(state.clientId) !== state || request.signal?.aborted)
      return next();
    const eventId = randomUUID();
    const { agent: _, signal, ...projected } = request;
    this.checkSize(
      {
        frames: [
          {
            type: "waterfall",
            event,
            eventId,
            agentId: binding.sessionId,
            request: projected,
          },
        ],
        cursor: `${state.clientId}:999999`,
      },
      "FRAME_TOO_LARGE",
    );
    const outcome = await new Promise<InteractionResolution>(
      (resolve, reject) => {
        const finish = (value: InteractionResolution) => {
          cleanup();
          resolve(value);
        };
        const fail = (failure: Error) => {
          cleanup();
          reject(failure);
        };
        const abort = () => finish({ kind: "next" });
        const cleanup = () => {
          state.pending.delete(eventId);
          signal?.removeEventListener("abort", abort);
          state.queue.push({ type: "cancel", eventId });
        };
        state.pending.set(eventId, {
          event,
          request,
          settle: finish,
          reject: fail,
        });
        signal?.addEventListener("abort", abort, { once: true });
        state.queue.push({
          type: "waterfall",
          event,
          eventId,
          agentId: binding.sessionId,
          request: projected,
        });
      },
    );
    if (outcome.kind === "next") return next();
    return outcome.value;
  }
  private answer(
    binding: ProjectSessionNativeBinding,
    operation: Extract<ProjectNativeOperation, { kind: "interaction-result" }>,
  ): unknown {
    const state = this.events.get(operation.clientId);
    if (!state || state.binding !== bindingKey(binding))
      error(
        "INTERACTION_GENERATION_EXPIRED",
        "The interaction belongs to another binding or an expired native generation",
      );
    const pending = state.pending.get(operation.eventId);
    if (!pending)
      error(
        "INTERACTION_EXPIRED",
        "The native interaction has already settled or was cancelled",
      );
    const outcome = operation.outcome;
    if (outcome.kind === "rejected") {
      const failure = new Error(outcome.error.message);
      failure.name = outcome.error.name;
      if (outcome.error.code !== undefined)
        Object.assign(failure, { code: outcome.error.code });
      pending.reject(failure);
    } else if (outcome.kind === "next") pending.settle(outcome);
    else {
      const value =
        pending.event === "approval/request"
          ? approvalOutcome.parse(outcome.value)
          : answerSchema.parse(outcome.value);
      if (
        pending.event === "user-questions/request" &&
        "questions" in pending.request
      ) {
        const ids = new Set(
          pending.request.questions.map((question) => question.id),
        );
        const answers = answerSchema.parse(value).answers;
        if (
          answers.length !== ids.size ||
          answers.some((answer) => !ids.has(answer.id)) ||
          new Set(answers.map((answer) => answer.id)).size !== answers.length
        )
          error(
            "INVALID_ANSWER",
            "Answer identifiers must name distinct questions from this interaction",
          );
      }
      pending.settle({ kind: "result", value });
    }
    return { accepted: true };
  }
}
export { ProjectNativeOwner as ProjectSessionNativeAdapter };

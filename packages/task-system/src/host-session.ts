import type { Context } from "@deepseek-ai/cordis";
import * as protocol from "@deepseek-ai/dsh-session";
import type {
  Session,
  SessionEvent,
  SessionId,
} from "@deepseek-ai/dsh-session";

// RC1 keeps the protocol in dsh-session and moves detached replay to the store.
interface SessionData {
  snapshotEvents(): readonly SessionEvent[];
  flush(): Promise<void>;
  close(): Promise<void>;
}
interface SessionStoreModule {
  Session: {
    fromData(
      data: SessionData,
      options: {
        mode: "create" | "restore";
        projections: Context["sessions"]["messageProjections"];
      },
    ): Session;
  };
  foldSurface: typeof protocol.foldSurface;
  canonicalHeader: typeof protocol.canonicalHeader;
}
const storePackage = "@deepseek-ai/dsh-session-store";
const store: SessionStoreModule | undefined = protocol.Session
  ? undefined
  : await import(storePackage);

export const foldSurface = store?.foldSurface ?? protocol.foldSurface;
export function foldRequestHeader(events: readonly SessionEvent[]) {
  if (!store) return protocol.foldRequestHeader(events);
  const last = events.findLast((event) => event.type === "request/header");
  return last && store.canonicalHeader(last.data.header);
}

function sessionData(ctx: Context) {
  const service = ctx.get("sessionData") as unknown as
    | {
        open(
          id: SessionId,
          options: { mode: "read" | "write" },
        ): Promise<SessionData>;
        create(id: SessionId, meta: { cwd: string }): Promise<SessionData>;
      }
    | undefined;
  if (!service) throw new Error("DSH sessionData service is unavailable");
  return service;
}

export async function readStoredInbox(
  ctx: Context,
  id: SessionId,
): Promise<unknown> {
  if (store) {
    const data = await sessionData(ctx).open(id, { mode: "read" });
    try {
      const registry = ctx.sessionProjections as unknown as {
        getProjections(
          data: SessionData,
          keys: string[],
        ): { values: { inbox?: unknown }; error?: unknown };
      };
      const snapshot = registry.getProjections(data, ["inbox"]);
      if (snapshot.error) throw snapshot.error;
      return snapshot.values.inbox;
    } finally {
      await data.close();
    }
  }
  const handle = await ctx.sessionPersistence.open(id, "read");
  try {
    const { events } = await handle.read();
    return ctx.sessionProjections.restore(
      {},
      events,
      protocol.SessionLogOffset(0),
      handle.header,
      handle.inheritedEventCount,
    ).snapshot.values.inbox;
  } finally {
    await handle.close();
  }
}

// Keep exclusive ownership until the detached log and its projection checkpoint are durable.
// Check for an existing title before replay, which can itself append restore events.
export async function editColdTitle(
  ctx: Context,
  id: SessionId,
  initialize: (session: Session) => unknown,
  create?: { cwd: string },
) {
  const projections = ctx.sessions.messageProjections;
  if (store) {
    const service = sessionData(ctx);
    const data = create
      ? await service.create(id, create)
      : await service.open(id, { mode: "write" });
    try {
      if (ctx.sessions.get(id)) return "live";
      if (data.snapshotEvents().some((event) => event.type === "session/title"))
        return "existing-title";
      const session = store.Session.fromData(data, {
        mode: create ? "create" : "restore",
        projections,
      });
      if (!initialize(session)) return "existing-title";
      await data.flush();
      await ctx.get("sessionProjectionCache")?.write(session);
      return "named";
    } finally {
      await data.close();
    }
  }
  const handle = create
    ? await ctx.sessionPersistence.create({
        version: protocol.SESSION_FORMAT_VERSION,
        id,
        createdAt: Date.now(),
        cwd: create.cwd,
        isSeeded: false,
        delegationDepth: 0,
      })
    : await ctx.sessionPersistence.open(id, "write");
  try {
    const read = create ? undefined : await handle.read();
    if (ctx.sessions.get(id)) return "live";
    if (read?.events.some((event) => event.type === "session/title"))
      return "existing-title";
    const session = read
      ? protocol.Session.fromRestore(
          id,
          read.events,
          handle.header,
          handle.inheritedEventCount,
          read.eventState,
          projections,
        )
      : protocol.Session.create(
          id,
          undefined,
          handle.header,
          undefined,
          projections,
        );
    if (!initialize(session)) return "existing-title";
    await handle.append(
      session.snapshotEvents().slice(read?.events.length ?? 0),
    );
    await handle.flush();
    await ctx.get("sessionProjectionCache")?.write(session);
    return "named";
  } finally {
    await handle.close();
  }
}

import type { Agent } from "@deepseek-ai/dsh-agent";
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import { z } from "zod";

const modelSelection = z.object({
  provider: z.string(),
  model: z.string(),
  reasoningEffort: z.string().transform(ReasoningEffortId).optional(),
});
const selectionEvent = z.object({
  type: z.literal("model/selection"),
  data: modelSelection,
});

function modelSelector(agent: Agent) {
  const model: unknown = Reflect.get(agent, "model");
  if (
    typeof model !== "object" ||
    model === null ||
    !("select" in model) ||
    typeof model.select !== "function"
  )
    return;
  const select = model.select;
  return (selection: z.infer<typeof modelSelection>) => {
    select.call(model, selection);
  };
}

export interface StewardTurnSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export function pinStewardTurnSelection(
  agent: Agent,
  requestId: string,
  selection: StewardTurnSelection,
): () => void {
  const selected = Object.freeze({
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined
      ? {}
      : {
          reasoningEffort: ReasoningEffortId(selection.reasoningEffort),
        }),
  });
  let turn: number | undefined;
  let writingSelection = false;
  let disposed = false;
  let deferredSelection: z.infer<typeof modelSelection> | undefined;
  const selectModel = modelSelector(agent);
  const pinModel = () => {
    writingSelection = true;
    try {
      selectModel?.(selected);
    } finally {
      writingSelection = false;
    }
  };
  const disposers: (() => unknown)[] = [];
  const dispose = () => {
    disposed = true;
    for (const off of disposers.splice(0)) off();
    if (deferredSelection) {
      const next = deferredSelection;
      deferredSelection = undefined;
      queueMicrotask(() => selectModel?.(next));
    }
  };
  disposers.push(
    agent.ctx.on("agent/inbox/claimed", (payload) => {
      if (
        payload.agent === agent &&
        payload.message.source.kind === "user" &&
        "rpcId" in payload.message.source &&
        payload.message.source.rpcId === requestId
      ) {
        turn = payload.turn;
        pinModel();
      }
    }),
  );
  disposers.push(
    agent.ctx.on(
      "system-prompt/assemble",
      async (_assembly, context, next) => {
        const pinned = turn !== undefined && context.agent === agent;
        const assembly = await next();
        return pinned
          ? {
              ...assembly,
              variables: {
                ...assembly.variables,
                provider: selected.provider,
                model: selected.model,
              },
            }
          : assembly;
      },
      { prepend: true },
    ),
  );
  disposers.push(
    agent.ctx.on(
      "agent/request",
      async (payload, next) => {
        const pinned = payload.agent === agent && payload.turn === turn;
        const config = await next();
        if (!pinned) return config;
        const { reasoningEffort: _inheritedEffort, ...base } = config;
        return { ...base, ...selected };
      },
      { prepend: true },
    ),
  );
  disposers.push(
    agent.ctx.on("session/event", (session, event) => {
      if (
        session === agent.session &&
        selectModel &&
        turn !== undefined &&
        !writingSelection
      ) {
        const change = selectionEvent.safeParse(event);
        if (
          change.success &&
          (change.data.data.provider !== selected.provider ||
            change.data.data.model !== selected.model ||
            change.data.data.reasoningEffort !== selected.reasoningEffort)
        ) {
          deferredSelection = change.data.data;
          // Session observers cannot append while their event is being published.
          queueMicrotask(() => {
            if (!disposed) pinModel();
          });
        }
      }
      if (
        session === agent.session &&
        event.type === "turn/end" &&
        event.data.turn === turn
      )
        dispose();
    }),
  );
  disposers.push(
    agent.ctx.on("agent/inbox/discarded", (payload) => {
      if (
        payload.agent === agent &&
        payload.message.source.kind === "user" &&
        "rpcId" in payload.message.source &&
        payload.message.source.rpcId === requestId &&
        turn === undefined
      )
        dispose();
    }),
  );
  return dispose;
}

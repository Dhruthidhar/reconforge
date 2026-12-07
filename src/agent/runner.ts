/**
 * Drives the gst-itc-reconciler agent through a TrueForge session (used by the
 * eval). Every model call happens inside TrueForge; this only opens a session,
 * sends the same instruction a user types, streams the turn's events and
 * answers TrueForge's tool-approval pauses with a policy.
 */
import { mergeEventDelta, TrueForge, type TrueForgeApi } from '@truefoundry/trueforge-sdk';
import { config } from '../config.ts';
import { INSTRUCTION } from '../server/web.ts';

export type ApprovalPolicy = (tool: string, args: Record<string, unknown>) => { allow: boolean; reason?: string };
export const approveAll: ApprovalPolicy = () => ({ allow: true });

export interface RunResult {
  case: string;
  status: 'done' | 'error' | 'cancelled' | 'timeout';
  message?: string;
  output?: string;
  sessionId?: string;
  sessionUrl?: string;
  seconds: number;
  toolCalls: Array<{ name: string; ok: boolean }>;
  /** Consequential tools the agent asked to run (approved or not). */
  approvals: Array<{ tool: string; allow: boolean }>;
  usage: { inputTokens: number; outputTokens: number; costUsd?: number };
}

const client = () =>
  new TrueForge({ baseUrl: config.trueforgeUrl, ...(process.env.TRUEFORGE_API_KEY ? { token: process.env.TRUEFORGE_API_KEY } : { auth: false }), timeoutInSeconds: 60, maxRetries: 1 });

export async function agentSpec(sdk = client()): Promise<TrueForgeApi.AgentSpec> {
  const page = await sdk.agents.list({ agentName: config.agentName, limit: 50 });
  for await (const agent of page) if (agent.name === config.agentName) return agent.manifest;
  throw new Error(`agent ${config.agentName} is not registered; run npm run setup`);
}

const parseArgs = (raw: unknown): Record<string, unknown> => {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return (raw as Record<string, unknown>) ?? {};
};

type ToolCall = TrueForgeApi.ToolCall;
type ModelMessage = TrueForgeApi.ModelMessageEvent;

/** The tool a call really invokes: MCP tools by name, deferred `call_tool` unwrapped. */
export function toolName(call: ToolCall): { name: string; args: Record<string, unknown> } {
  const args = parseArgs(call.function?.arguments);
  const info = call.toolInfo as { type?: string; name?: string } | undefined;
  if (call.function?.name === 'call_tool' && typeof args.tool_name === 'string') {
    return { name: args.tool_name, args: parseArgs(args.input ?? {}) };
  }
  if (info?.type === 'mcp' && info.name) return { name: info.name, args };
  return { name: (call.function?.name ?? 'tool').replace(/^.*__/, ''), args };
}

export async function runAgent(caseName: string, opts: { policy?: ApprovalPolicy; timeoutMs?: number; onEvent?: (line: string) => void } = {}): Promise<RunResult> {
  const sdk = client();
  const policy = opts.policy ?? approveAll;
  const note = opts.onEvent ?? (() => {});
  const started = Date.now();
  const result: RunResult = { case: caseName, status: 'error', seconds: 0, toolCalls: [], approvals: [], usage: { inputTokens: 0, outputTokens: 0 } };
  const spec = await agentSpec(sdk);
  const session = await sdk.sessions.create({ agent: { spec }, metadata: { source: 'reconforge-eval', case: caseName } });
  await sdk.sessions.update(session.data.id, { title: `eval ${caseName}`.slice(0, 50) }).catch(() => undefined);
  result.sessionId = session.data.id;
  result.sessionUrl = `${config.trueforgeUrl}/sessions/${session.data.id}`;
  note(`session ${result.sessionUrl}`);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 15 * 60_000);
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
  const messages = new Map<string, ModelMessage>();
  const announce = (message: ModelMessage | undefined) => {
    for (const call of message?.toolCalls ?? []) {
      if (!call.id || calls.has(call.id) || !call.function?.name) continue;
      const t = toolName(call);
      calls.set(call.id, t);
      note(`→ ${t.name} ${JSON.stringify(t.args).slice(0, 120)}`);
    }
  };
  const pending: Array<Promise<unknown>> = [];
  let done: Extract<TrueForgeApi.TurnStreamingEvent, { type: 'turn.done' }> | undefined;
  let turnId: string | undefined;

  try {
    const stream = await sdk.sessions.createTurnStream(
      session.data.id,
      { input: [{ type: 'user.message', content: INSTRUCTION(caseName) }], previousTurnId: 'none' },
      { abortSignal: controller.signal, timeoutInSeconds: 24 * 3600, maxRetries: 0 },
    );
    for await (const event of stream) {
      switch (event.type) {
        case 'turn.created':
          turnId = event.turnId;
          break;
        case 'model.message':
          if (!messages.has(event.id)) messages.set(event.id, { ...event, toolCalls: event.toolCalls ? [...event.toolCalls] : undefined });
          announce(messages.get(event.id));
          break;
        case 'model.message.delta': {
          let base = messages.get(event.id);
          if (!base) {
            base = { type: 'model.message', id: event.id, threadId: event.threadId, createdAt: event.createdAt ?? new Date().toISOString() } as ModelMessage;
            messages.set(event.id, base);
          }
          mergeEventDelta(base, event);
          if (event.finishReason) announce(base);
          break;
        }
        case 'tool.response': {
          const t = calls.get(event.toolCallId);
          const ok = !/^(Refused:|\w+ failed)/.test(event.content);
          result.toolCalls.push({ name: t?.name ?? 'tool', ok });
          break;
        }
        case 'tool.approval_required': {
          for (const ref of event.toolCalls) announce(messages.get(ref.sourceEventId));
          const decisions = event.toolCalls.map((ref) => {
            const t = calls.get(ref.id) ?? { name: 'tool', args: {} };
            const d = policy(t.name, t.args);
            result.approvals.push({ tool: t.name, allow: d.allow });
            note(`${d.allow ? '✔ approved' : '✘ denied'} ${t.name} ${JSON.stringify(t.args).slice(0, 100)}`);
            return {
              type: 'user.tool_approval' as const,
              threadId: event.threadId!,
              toolCallId: ref.id,
              approval: d.allow ? { status: 'allow' as const } : { status: 'deny' as const, reason: d.reason ?? 'Denied by the reviewer' },
            };
          });
          pending.push(sdk.sessions.createTurnEvents(session.data.id, turnId!, { events: decisions } as never));
          break;
        }
        case 'tool.response_required': {
          const responses = event.toolCalls.map((ref) => ({
            type: 'user.tool_response' as const,
            threadId: event.threadId!,
            toolCallId: ref.id,
            content: 'No answer is available in this unattended run. Continue safely: do not guess data; flag anything uncertain for a person.',
          }));
          pending.push(sdk.sessions.createTurnEvents(session.data.id, turnId!, { events: responses } as never));
          break;
        }
        case 'turn.done':
          done = event;
          break;
        default:
          break;
      }
      if (done) break;
    }
    await Promise.allSettled(pending);
  } catch (error) {
    result.status = controller.signal.aborted ? 'timeout' : 'error';
    result.message = (error as Error).message;
  } finally {
    clearTimeout(timer);
  }
  result.seconds = Math.round((Date.now() - started) / 100) / 10;
  if (done) {
    const state = done.state as TrueForgeApi.TurnDoneEventState & { status: string; message?: string; metrics?: TrueForgeApi.TurnMetrics; output?: unknown };
    result.status = state.status === 'done' ? 'done' : state.status === 'cancelled' ? 'cancelled' : 'error';
    result.message = state.message;
    const out = state.output as { content?: unknown } | undefined;
    if (out) result.output = typeof out.content === 'string' ? out.content : Array.isArray(out.content) ? out.content.map((p: { text?: string }) => p.text ?? '').join('') : undefined;
    if (!result.output) {
      const last = [...messages.values()].reverse().find((m) => typeof m.content === 'string' && m.content.trim());
      result.output = typeof last?.content === 'string' ? last.content : undefined;
    }
    if (state.metrics) {
      result.usage = { inputTokens: state.metrics.totalInputTokens ?? 0, outputTokens: state.metrics.totalOutputTokens ?? 0, costUsd: state.metrics.totalCostInUsd ?? undefined };
    }
  }
  return result;
}

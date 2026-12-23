import type { AgentMessage, AgentRun, AgentStatus, ContentBlock, Frame } from './types';

const statusValues = new Set<AgentStatus>(['pending', 'running', 'completed', 'failed', 'aborted']);
type Shape = Record<string, unknown>;

function object(value: unknown): Shape {
  return value && typeof value === 'object' ? value as Shape : {};
}

function text(value: unknown) {
  return typeof value === 'string' ? value : undefined;
}

function number(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function state(value: unknown, fallback: AgentStatus) {
  const status = (value === 'started' ? 'running' : value) as AgentStatus;
  return statusValues.has(status) ? status : fallback;
}

export function agentRun(value: unknown, previous?: AgentRun, persisted = false): AgentRun | undefined {
  const row = object(value);
  const progress = object(row.progress);
  const id = text(row.id) ?? text(progress.id);
  const name = text(row.agent) ?? previous?.name;
  if (!id || !name) return;
  const stage = text(progress.stage) ?? text(progress.currentToolIntent) ?? text(progress.lastIntent) ?? text(row.lastIntent);
  const reported = persisted ? row.aborted ? 'aborted' : row.exitCode === 0 ? 'completed' : 'failed' : row.status ?? progress.status;
  const rawModel = text(progress.resolvedModelIdentity) ?? text(progress.resolvedModel) ??
    text(row.resolvedModelIdentity) ?? text(row.resolvedModel);
  return {
    id, name, index: number(row.index) ?? previous?.index ?? 0,
    source: (text(row.agentSource) ?? previous?.source) as AgentRun['source'],
    status: state(reported, previous?.status ?? 'pending'),
    description: text(row.description) ?? text(progress.description) ?? previous?.description,
    task: text(row.assignment) ?? text(row.task) ?? previous?.task,
    model: rawModel ?? previous?.model,
    thinkingLevel: text(progress.resolvedThinkingLevel) ?? text(row.resolvedThinkingLevel) ?? previous?.thinkingLevel,
    stage: stage ?? previous?.stage,
    tool: text(progress.currentTool),
    completion: number(progress.completionPercent) ?? previous?.completion,
    requests: number(progress.requests) ?? number(row.requests) ?? previous?.requests,
    toolCount: number(progress.toolCount) ?? previous?.toolCount,
    tokens: number(progress.tokens) ?? number(row.tokens) ?? previous?.tokens,
    durationMs: number(progress.durationMs) ?? number(row.durationMs) ?? previous?.durationMs,
    updatedAt: number(row.lastUpdate) ?? Date.now(),
    error: text(row.error) ?? text(row.abortReason) ?? text(object(progress.retryFailure).errorMessage) ?? previous?.error,
    preview: previous?.preview,
  };
}

export function readAgentEvent(frame: Frame, current: Record<string, AgentRun>) {
  const payload = object(frame.payload);
  if (frame.type === 'subagent_lifecycle' || frame.type === 'subagent_progress') {
    const id = text(payload.id) ?? text(object(payload.progress).id);
    return id ? agentRun(payload, Object.hasOwn(current, id) ? current[id] : undefined) : undefined;
  }
  const id = text(payload.id);
  if (!id || !Object.hasOwn(current, id)) return;
  const run = current[id];
  const event = object(payload.event);
  if (event.type !== 'message_update' && event.type !== 'message_end') return;
  const message = object(event.message);
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return;
  const preview: AgentMessage = {
    role: 'assistant', timestamp: number(message.timestamp),
    content: message.content.flatMap<ContentBlock>((part: unknown) => {
      const block = object(part);
      if (block.type === 'text' && typeof block.text === 'string') return [{ type: 'text', text: block.text.slice(-6000) }];
      if (block.type === 'thinking' && typeof block.thinking === 'string') return [{ type: 'thinking', thinking: block.thinking.slice(-3500) }];
      return [];
    }),
  };
  if (!preview.content?.length) return;
  return { ...run, preview };
}

export function agentsFromToolResult(value: unknown, current: Record<string, AgentRun>, restore = false): AgentRun[] {
  const details = object(object(value).details);
  const results = (Array.isArray(details.results) ? details.results : []).flatMap(row => {
    const id = text(object(row).id);
    const run = id && agentRun(row, Object.hasOwn(current, id) ? current[id] : undefined, true);
    return run ? [run] : [];
  });
  if (!restore || !Array.isArray(details.progress)) return results;
  const known = new Set(results.map(run => run.id));
  return [...results, ...details.progress.flatMap(row => {
    const id = text(object(row).id);
    if (!id || known.has(id) || Object.hasOwn(current, id)) return [];
    const run = agentRun({ ...object(row), progress: row });
    if (!run) return [];
    return [{ ...run, status: run.status === 'pending' || run.status === 'running' ? 'archived' as const : run.status }];
  })];
}

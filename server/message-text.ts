import type { AgentMessage, ToolRun } from './types';

type Tools = Record<string, ToolRun>;
const empty: Tools = Object.freeze(Object.create(null));
const noCalls: { ids: readonly string[]; tools: Tools } = { ids: [], tools: empty };
const projections = new WeakMap<AgentMessage, typeof noCalls>();

function projection(message: AgentMessage) {
  if (!Array.isArray(message.content)) return noCalls;
  let entry = projections.get(message);
  if (!entry) {
    let ids: string[] | undefined;
    for (const part of message.content) {
      if (part.type === 'toolCall' && part.id) (ids ??= []).push(part.id);
    }
    entry = ids ? { ids, tools: empty } : noCalls;
    projections.set(message, entry);
  }
  return entry;
}


/** applyFrame replaces only the changed ToolRun. Never retain a historical whole-chat tools map. */
export function selectMessageTools(message: AgentMessage, tools: Tools) {
  const entry = projection(message);
  for (const id of entry.ids) {
    if (entry.tools[id] === (Object.hasOwn(tools, id) ? tools[id] : undefined)) continue;
    const selected: Tools = Object.create(null);
    for (const id of entry.ids) if (Object.hasOwn(tools, id)) selected[id] = tools[id];
    entry.tools = selected;
    break;
  }
  return entry.tools;
}

function appendValues(parts: string[], value: unknown) {
  if (value == null) return;
  if (typeof value !== 'object') parts.push(String(value));
  else if (Array.isArray(value)) for (const child of value) appendValues(parts, child);
  else for (const [key, child] of Object.entries(value)) {
    if (key === 'data' && 'type' in value && value.type === 'image') continue;
    parts.push(key);
    appendValues(parts, child);
  }
}

/** Plain text for copy, or for search including the referenced tool outputs. */
export function messageText(message: AgentMessage, tools?: Tools) {
  if (typeof message.content === 'string') return tools && message.errorMessage
    ? message.content + '\n' + message.errorMessage : message.content;
  const parts: string[] = [];
  for (const part of message.content ?? []) {
    if (part.type === 'text' && part.text) parts.push(part.text);
    else if (part.type === 'thinking' && part.thinking) parts.push(part.thinking);
    else if (part.type === 'toolCall' && part.id) {
      const tool = tools?.[part.id];
      if (tool?.name || part.name) parts.push(tool?.name ?? part.name!);
      if (tools) {
        appendValues(parts, tool?.args ?? part.arguments);
        appendValues(parts, tool?.result);
      }
    }
  }
  if (tools && message.errorMessage) parts.push(message.errorMessage);
  return parts.join('\n\n');
}

/** Scope the serialized text to one open search, not to the lifetime of the chat. */
export function createMessageSearch() {
  const cache = new WeakMap<AgentMessage, { tools: Tools; text: string }>();
  return (message: AgentMessage, allTools: Tools, needle: string) => {
    const tools = selectMessageTools(message, allTools);
    let entry = cache.get(message);
    if (entry?.tools !== tools) {
      entry = { tools, text: messageText(message, tools).toLocaleLowerCase() };
      cache.set(message, entry);
    }
    return entry.text.includes(needle);
  };
}

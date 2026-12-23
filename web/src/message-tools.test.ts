import { expect, test } from 'bun:test';
import type { AgentMessage, ChatSnapshot } from '../../server/types';
import { applyFrame } from '../../server/transcript';
import { createMessageSearch, selectMessageTools } from './message-tools';

test('search uses literal paths, tool call arguments before output arrives and visible errors', () => {
  const search = createMessageSearch();
  const path = String.raw`c:\project\docs`;
  const message: AgentMessage = { role: 'assistant', errorMessage: 'Connection closed',
    content: [{ type: 'toolCall', id: 'tool', name: 'read', arguments: { path } }] };
  expect(search(message, {}, path)).toBe(true);
  expect(search(message, {}, 'connection closed')).toBe(true);
  const output = { tool: { id: 'tool', name: 'read', running: false, result: { content: [{ text: path + '\\file' }] } } };
  expect(search(message, output, path + '\\file')).toBe(true);
});

// Count changes to the props React.memo compares, with actual reducer snapshots.
test('a tool burst affects only its owning message; a terminal frame replaces the last partial', () => {
  const messages: AgentMessage[] = Array.from({ length: 200 }, (_, i) => ({
    role: 'assistant', content: [{ type: 'toolCall', id: `c${i}` }],
  }));
  let chat = { tools: {} } as ChatSnapshot;
  const owner = 13;
  let props = messages.map(message => selectMessageTools(message, chat.tools));
  let wholeMapChanges = 0;
  let selectedChanges = 0;
  const search = createMessageSearch();
  for (const [type, result] of [
    ['tool_execution_start', 'started'], ['tool_execution_update', 'partial 1'],
    ['tool_execution_update', 'partial 2'], ['tool_execution_end', 'complete'],
  ]) {
    const previous = chat;
    chat = applyFrame(chat, { type, toolName: 'read', toolCallId: `c${owner}`, result });
    const next = messages.map(message => selectMessageTools(message, chat.tools));
    wholeMapChanges += previous.tools !== chat.tools ? messages.length : 0;
    selectedChanges += next.filter((tools, i) => tools !== props[i]).length;
    expect(next[owner][`c${owner}`].result).toBe(result);
    expect(search(messages[owner], chat.tools, result)).toBe(true);
    expect(search(messages[0], chat.tools, result)).toBe(false);
    props = next;
  }
  expect([wholeMapChanges, selectedChanges]).toEqual([800, 4]);
  expect(props[owner][`c${owner}`].running).toBe(false);
  expect(search(messages[owner], chat.tools, 'partial')).toBe(false);
  expect(search(messages[owner], {}, 'complete')).toBe(false); // Replacement snapshot removed the tool.
});

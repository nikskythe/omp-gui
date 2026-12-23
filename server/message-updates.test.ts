import { expect, test } from 'bun:test';
import { MessageUpdates } from './message-updates';
import { applyFrame, commitPartial } from './transcript';
import type { ChatSnapshot, Frame } from './types';

const initial: ChatSnapshot = {
  info: { id: 'tab', sessionId: 'session', cwd: '.', approval: 'always-ask', status: 'ready' },
  transcript: [], tools: {}, subagents: {}, dialogs: [], commands: [], statuses: {}, widgets: {},
};

function update(messageId: string | undefined, content: string): Frame {
  return { type: 'message_update', messageId, message: { role: 'assistant', content } };
}

function harness(onPublish?: (frame: Frame, updates: MessageUpdates, published: Frame[]) => void) {
  const published: Frame[] = [];
  const timers: { at: number; callback: () => void; cancelled?: boolean; fired?: boolean }[] = [];
  let snapshot = initial;
  let time = 0;
  const updates: MessageUpdates = new MessageUpdates(frame => {
    snapshot = applyFrame(snapshot, frame);
    published.push(frame);
    onPublish?.(frame, updates, published);
  }, () => time, (callback, delay) => {
    const timer = { at: time + delay, callback, cancelled: false };
    timers.push(timer);
    return () => { timer.cancelled = true; };
  });
  return {
    updates, published, get snapshot() { return snapshot; },
    get firstMessage() { return commitPartial(snapshot).transcript[0]?.message.content; },
    advance(ms: number, mode: 'active' | 'any' | 'none' = 'active') {
      time += ms;
      if (mode === 'none') return;
      for (const timer of timers) {
        if (timer.fired || timer.at > time || (timer.cancelled && mode === 'active')) continue;
        timer.fired = true;
        timer.callback();
      }
    },
  };
}

test('publishes the leading update immediately and the latest snapshot once per window', () => {
  const h = harness();
  const inputs = ['a', 'ab', 'abc', 'abcd', 'abcde'].map(text => update('one', text));
  h.updates.push(inputs[0]!);
  expect(h.firstMessage).toBe('a');
  h.updates.push(inputs[1]!);
  h.advance(39);
  h.updates.push(inputs[2]!);
  expect(h.published).toEqual([inputs[0]]);

  h.advance(1);
  expect(h.published).toEqual([inputs[0], inputs[2]]);
  expect(h.firstMessage).toBe('abc');

  h.updates.push(inputs[3]!);
  h.updates.push(inputs[4]!);
  h.advance(40);
  expect(h.published).toEqual([inputs[0], inputs[2], inputs[4]]);
  expect(h.snapshot).toEqual(inputs.reduce(applyFrame, initial));
});

test('different IDs, ID-less updates and lifecycle frames break the batch without reordering it', () => {
  const h = harness();
  const inputs = [
    update('one', 'a'), update('one', 'ab'), update('one', 'abc'),
    update('two', '1'), update('two', '12'),
    { type: 'tool_execution_start', toolCallId: 'tool' },
    update(undefined, 'first unkeyed'), update(undefined, 'second unkeyed'),
    update('one', 'abcd'), update('one', 'abcde'),
    { ...update('one', 'final'), type: 'message_end' }, { type: 'session_settled' },
  ];
  for (const frame of inputs) h.updates.push(frame);
  h.advance(40, 'any');

  expect(h.published).toEqual(inputs.filter((_, index) => index !== 1));
  expect(h.snapshot).toEqual(inputs.reduce(applyFrame, initial));
});

test('a delayed callback cannot replay a superseded update or flush a newer window early', () => {
  const h = harness();
  const lead = update('one', 'a');
  const overdue = update('one', 'ab');
  const fresh = update('one', 'abc');
  const latest = update('one', 'abcd');
  h.updates.push(lead);
  h.updates.push(overdue);
  h.advance(50, 'none');
  h.updates.push(fresh);
  h.updates.push(latest);
  h.advance(0, 'any');
  expect(h.published).toEqual([lead, fresh]);

  h.advance(40);
  expect(h.published).toEqual([lead, fresh, latest]);
  expect(h.firstMessage).toBe('abcd');
});

test('flush exposes the current snapshot; cancel discards pending updates even when a timer is already queued', () => {
  const h = harness();
  const lead = update('one', 'a');
  const flushed = update('one', 'ab');
  const resumed = update('one', 'abc');
  const discarded = update('one', 'abcd');
  h.updates.push(lead);
  h.updates.push(flushed);
  h.updates.flush();
  expect(h.firstMessage).toBe('ab');
  h.updates.push(resumed);
  h.updates.push(discarded);
  h.updates.cancel();
  h.advance(40, 'any');
  expect(h.published).toEqual([lead, flushed, resumed]);
  expect(h.firstMessage).toBe('abc');
});

test('reentrant updates and a snapshot flush cannot overtake the current barrier', () => {
  const lead = update('one', 'a');
  const pending = update('one', 'ab');
  const state = { type: 'gui_state', state: { sessionId: 'session' } };
  const nested = update('two', '1');
  const nestedLatest = update('two', '12');
  const followUp = update('two', '123');
  const followUpLatest = update('two', '1234');
  let atFlush: Frame[] | undefined;
  const h = harness((frame, updates, published) => {
    if (frame === pending) {
      updates.push(nested);
      updates.push(nestedLatest);
      updates.flush();
      atFlush = published.slice();
    } else if (frame === nestedLatest) {
      updates.push(followUp);
      updates.push(followUpLatest);
    }
  });
  h.updates.push(lead);
  h.updates.push(pending);
  h.updates.push(state);
  h.advance(40, 'any');

  const expected = [lead, pending, state, nested, nestedLatest, followUp, followUpLatest];
  expect(atFlush).toEqual(expected);
  expect(h.published).toEqual(expected);
  expect(h.snapshot).toEqual(expected.reduce(applyFrame, initial));
});

test('reentrant teardown drops a queued frame after the last published update', () => {
  const lead = update('one', 'a');
  const pending = update('one', 'ab');
  const h = harness((frame, updates) => {
    if (frame === pending) updates.cancel();
  });
  h.updates.push(lead);
  h.updates.push(pending);
  h.updates.push({ ...update('one', 'final'), type: 'message_end' });
  h.advance(40, 'any');
  expect(h.published).toEqual([lead, pending]);
  expect(h.firstMessage).toBe('ab');
});

test('tool result snapshots coalesce without losing tool metadata or overtaking an end frame', () => {
  const h = harness();
  const first: Frame = { type: 'tool_execution_update', toolCallId: 'tool', partialResult: 'first' };
  const partial = { ...first, toolName: 'read', args: { path: 'report.md' }, partialResult: 'intermediate' };
  const latest = { ...first, partialResult: 'latest' };
  const end = { type: 'tool_execution_end', toolCallId: 'tool', result: 'final' };
  h.updates.push(first);
  h.updates.push(partial);
  h.updates.push(latest);
  expect(h.snapshot.tools.tool.result).toBe('first');
  h.updates.push(end);
  expect(h.published.map(frame => frame.result ?? frame.partialResult)).toEqual(['first', 'latest', 'final']);
  expect(h.snapshot).toEqual([first, partial, latest, end].reduce(applyFrame, initial));
});

test('tool updates do not replace message updates with the same id or result-less tool metadata', () => {
  const lead = update('shared', 'leading');
  const pending = update('shared', 'last text');
  const tool: Frame = { type: 'tool_execution_update', toolCallId: 'shared', partialResult: 'tool output' };
  const metadata: Frame = { type: 'tool_execution_update', toolCallId: 'shared', args: { path: 'a.txt' } };
  const h = harness();
  for (const frame of [lead, pending, tool, metadata]) h.updates.push(frame);
  h.updates.flush();
  expect(h.published).toEqual([lead, pending, tool, metadata]);
});

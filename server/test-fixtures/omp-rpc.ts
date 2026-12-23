import { createInterface } from 'node:readline';
import { appendFile } from 'node:fs/promises';
import type { AgentMessage, Frame } from '../types';

// Stand-in for OMP's local JSONL pipe. No provider, commands, or user profile.
if (process.argv.includes('usage')) {
  const profileArg = process.argv.indexOf('--profile');
  const profile = profileArg === -1 ? 'default' : process.argv[profileArg + 1];
  const report = Bun.file(`${process.env.LOCALAPPDATA}/${profile}.usage.json`);
  if (await report.exists()) {
    console.log(await report.text());
  } else if (profile === 'relay-codex-aaaaaaaaaaaa') {
    console.log(JSON.stringify({
      generatedAt: Date.now(), reports: [{
        metadata: { credentialId: 1, allowed: true, limitReached: true },
        limits: [{ amount: { remainingFraction: 0 }, status: 'exhausted' }],
      }],
    }));
  } else if (profile === 'relay-codex-bbbbbbbbbbbb') {
    console.log(JSON.stringify({
      generatedAt: Date.now(), reports: [{
        metadata: { credentialId: 2, allowed: true, limitReached: false },
        limits: [{ amount: { remainingFraction: 1 }, status: 'ok' }],
      }],
    }));
  } else {
    console.log(JSON.stringify({ generatedAt: Date.now(), reports: [] }));
  }
  process.exit(0);
}
const emit = (frame: Frame) => console.log(JSON.stringify(frame));
const arg = process.argv.indexOf('--session-id');
let sessionId = arg === -1 ? 'unbound' : process.argv[arg + 1];
let sessionFile: string | undefined;
let history: AgentMessage[] = [];
let deferred: Frame | undefined;
let activeLive = false;
let switchingFailure: unknown;
let delayedStats: Frame | undefined;
let holdStats = false;
let liveTodos = false;
let autoRetryEnabled = false;
const index = process.argv.indexOf('--profile');
const profile = index === -1 ? 'workspace' : process.argv[index + 1];
const codex = { provider: 'openai-codex', id: 'fixture-codex' };
let model = { provider: 'experiential', id: 'qwen4-35b-a3b-uncensored' };
const ok = (frame: Frame, data?: unknown) => emit({ type: 'response', command: frame.type, id: frame.id, success: true, data });
const refusal = (frame: Frame) => emit({ type: 'response', command: frame.type, id: frame.id, success: false, error: 'Invalid call state' });

emit({ type: 'ready', supportedProtocolVersions: [1, 2], supportsSessionRestore: true });
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const frame = JSON.parse(line) as Frame;
  switch (frame.type) {
    case 'get_model_picker': ok(frame, { rows: [model] }); break;
    case 'get_available_models': ok(frame, { models: [model, codex] }); break;
    case 'get_logout_accounts':
      ok(frame, { accounts: profile === 'relay-codex-000000000000' ? [] : [{ credentialId: 1, type: 'oauth', active: true }] });
      break;
    case 'set_model':
      model = { id: String(frame.modelId), provider: String(frame.provider) };
      ok(frame, model);
      break;
    case 'set_auto_retry':
      autoRetryEnabled = frame.enabled === true;
      emit({ type: 'fixture_auto_retry', enabled: autoRetryEnabled });
      ok(frame);
      break;
    case 'get_state':
      if (liveTodos) {
        liveTodos = false;
        const phases = [{ name: 'Ревью', tasks: [{ content: 'Проверить сеть', status: 'in_progress' }] }];
        emit({ type: 'tool_execution_end', toolName: 'todo', toolCallId: 'init', result: { details: { phases } } });
        ok(frame, { sessionId, model, isStreaming: true, todoPhases: [] });
      } else if (switchingFailure === 'state') refusal(frame);
      else ok(frame, { sessionId, sessionFile, model });
      break;
    case 'get_available_commands': ok(frame, { commands: [] }); break;
    case 'get_subagents': ok(frame, { subagents: [] }); break;
    case 'get_session_stats':
      if (holdStats) {
        holdStats = false;
        delayedStats = frame;
        emit({ type: 'fixture_stats_pending' });
      } else {
        ok(frame, { tokens: { input: delayedStats ? 20 : 1, output: 1 } });
        if (delayedStats) {
          ok(delayedStats, { tokens: { input: 10, output: 1 } });
          delayedStats = undefined;
          emit({ type: 'fixture_stats_released' });
        }
      }
      break;
    case 'get_subagent_messages':
      ok(frame, { messages: [{ role: 'assistant', content: 'first' }], nextByte: 20, hasMore: true });
      break;
    case 'open_session': {
      if (profile === 'relay-codex-ffffffffffff') { refusal(frame); break; }
      if (frame.provider && frame.modelId) model = { provider: String(frame.provider), id: String(frame.modelId) };
      sessionId = String(frame.sessionId);
      sessionFile = `${frame.sessionDir}/${sessionId}.jsonl`;
      const journal = await Bun.file(sessionFile).text();
      if (journal.includes('gpt-6.3-astra') && !frame.provider) { refusal(frame); break; }
      history = journal.trimEnd().split('\n').flatMap(line => {
        const row = JSON.parse(line) as { type: string; message?: AgentMessage };
        return row.type === 'message' && row.message ? [row.message] : [];
      });
      if (sessionId === 'switch-rehydrate' && profile === 'relay-codex-aaaaaaaaaaaa') {
        history.push({ role: 'assistant', content: 'сообщение, появившееся при переключении' });
      }
      ok(frame, { resumed: true, cancelled: false });
      break;
    }
    case 'restore_session': ok(frame, { turn: true, subagents: [] }); break;
    case 'get_messages_page': {
      if (switchingFailure === 'page') { refusal(frame); break; }
      const start = Number(frame.cursor ?? 0);
      const end = start + Number(frame.limit ?? 50);
      ok(frame, { messages: history.slice(start, end), nextCursor: end < history.length ? String(end) : undefined });
      break;
    }
    case 'new_session':
      switchingFailure = frame.failAt;
      sessionId = 'new-session';
      sessionFile = undefined;
      history = [];
      ok(frame, { cancelled: false });
      break;
    case 'prompt': {
      emit({ type: 'fixture_prompt', autoRetryEnabled });
      if (frame.message === 'balance exhausted' &&
        (profile === 'workspace' || profile === 'relay-codex-aaaaaaaaaaaa')) {
        ok(frame);
        emit({ type: 'agent_start' });
        emit({ type: 'agent_end' });
        emit({ type: 'prompt_result', id: frame.id, status: 'error',
          error: { message: '402 Token balance exhausted. Top up your balance to continue. (type=insufficient_balance_error)' },
          sessionSettled: true });
        break;
      }
      if (frame.message === 'wrong reply') {
        emit({ type: 'response', command: 'get_state', id: frame.id, success: true });
        break;
      }
      if (frame.message === 'todo race') {
        liveTodos = true;
        emit({ type: 'agent_start' });
        emit({ type: 'config_update' });
        ok(frame);
        break;
      }
      if (frame.message === 'stats race') {
        holdStats = true;
        emit({ type: 'subagent_lifecycle', payload: { id: 'a', agent: 'worker', status: 'completed' } });
      }
      if (frame.message === 'fail tool') {
        emit({ type: 'tool_execution_start', toolCallId: 'running', toolName: 'read' });
        process.exit(1);
      }
      if (frame.message === 'hold admission') {
        deferred = frame;
        emit({ type: 'fixture_admitting', id: frame.id });
        break;
      }
      if (frame.message === 'host round trip') emit({ type: 'host_tool_call', id: 'tool', toolName: 'relay_session' });
      if (frame.message === 'report profile' && sessionFile) {
        const message = { role: 'assistant', content: `${profile}: ${history.length} prior messages` };
        await appendFile(sessionFile, JSON.stringify({ type: 'message', message }) + '\n');
        history.push(message);
        emit({ type: 'message_end', messageId: frame.id, message });
        ok(frame);
        emit({ type: 'session_settled' });
        break;
      }
      const message = { role: 'user', content: String(frame.message) };
      history.push(message);
      emit({ type: 'agent_start' });
      emit({ type: 'message_end', messageId: frame.id, message });
      ok(frame);
      emit({ type: 'session_settled' });
      break;
    }
    case 'abort_and_restore_queue':
      ok(frame, { steering: [{ text: 'уточнение' }], followUp: [{ text: 'позже', images: [{ type: 'image', data: 'YQ==', mimeType: 'image/png' }] }] });
      break;
    case 'release_admission':
      if (deferred) {
        ok(deferred);
        emit({ type: 'prompt_result', id: deferred.id, status: 'completed', agentInvoked: true, sessionSettled: true });
        deferred = undefined;
      }
      ok(frame);
      break;
    case 'export_html':
      await Bun.write(String(frame.outputPath), '<!doctype html><title>Relay fixture</title>');
      ok(frame, { path: frame.outputPath });
      break;
    case 'fixture_large':
    case 'fixture_incomplete': {
      const chunkSize = 256 * 1024;
      const bytes = Buffer.from(JSON.stringify({ type: 'response', command: frame.type, id: frame.id, success: true,
        data: 'я'.repeat(530_000) }));
      const count = Math.ceil(bytes.length / chunkSize);
      for (let index = 0; index < count; index++) {
        emit({ type: 'rpc_chunk', chunkId: String(frame.id), index, count, byteLength: bytes.length,
          data: bytes.subarray(index * chunkSize, (index + 1) * chunkSize).toString('base64') });
        if (frame.type === 'fixture_incomplete') break;
      }
      if (frame.type === 'fixture_incomplete') ok(frame, 'continued');
      break;
    }
    case 'live_start':
    case 'live_connect':
      if (activeLive) { refusal(frame); break; }
      activeLive = true;
      emit({ type: 'live_phase', phase: 'listening' });
      ok(frame);
      break;
    case 'live_stop':
      activeLive = false;
      emit({ type: 'live_end' });
      ok(frame);
      break;
    case 'live_mute': if (activeLive) ok(frame); else refusal(frame); break;
    default: ok(frame); break;
  }
}

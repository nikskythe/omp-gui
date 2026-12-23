import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { AgentMessage, AgentTranscriptPage } from './types';

const pageSize = 256 * 1024;
const lineLimit = 2 * 1024 * 1024;
const safeId = /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*$/u;

// OMP writes child transcripts inside the owning session's artifact directory.
async function transcriptPath(parentFile: string, agentId: string) {
  if (!parentFile.endsWith('.jsonl') || !safeId.test(agentId)) return;
  const parent = await realpath(parentFile);
  if (!parent.endsWith('.jsonl')) return;
  const root = parent.slice(0, -'.jsonl'.length);
  const parents = agentId.split('.').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('.'));
  for (const segments of [parents, []]) {
    const file = await realpath(join(root, ...segments, agentId + '.jsonl')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    });
    if (!file) continue;
    const fromRoot = relative(root, file);
    if (fromRoot && !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith('..' + sep) && file.endsWith('.jsonl')) return file;
  }
}

export async function readAgentTranscript(parentFile: string | undefined, agentId: string, offset: number): Promise<AgentTranscriptPage | undefined> {
  if (!parentFile) return;
  const filename = await transcriptPath(parentFile, agentId).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!filename) return;
  const file = Bun.file(filename);
  const { size } = await file.stat();
  const reset = offset > size;
  const start = reset ? 0 : offset;
  const read = async (from: number, to: number) => Buffer.from(await file.slice(from, to).arrayBuffer());
  let bytes = await read(start, Math.min(size, start + pageSize));
  let end = bytes.lastIndexOf(10);
  const messages: AgentMessage[] = [];

  // An image or a full tool result can take more than one page by itself.
  if (end < 0 && start + bytes.length < size) {
    bytes = await read(start, Math.min(size, start + lineLimit));
    end = bytes.lastIndexOf(10);
    if (end < 0) {
      for (let at = start + bytes.length; at < size; at += pageSize) {
        const endOfLine = (await read(at, Math.min(size, at + pageSize))).indexOf(10);
        if (endOfLine >= 0) {
          const nextByte = at + endOfLine + 1;
          return { messages: [{ role: 'command', content: 'В этой записи слишком большой вывод инструмента или вложение.' }],
            nextByte, reset, hasMore: nextByte < size };
        }
      }
    }
  }

  for (const line of bytes.subarray(0, end + 1).toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type === 'message' && typeof entry.message?.role === 'string') messages.push(entry.message);
    } catch {
      // One damaged journal entry must not hide the rest of the transcript.
    }
  }
  const nextByte = start + end + 1;
  return { messages, nextByte, reset, hasMore: end >= 0 && nextByte < size && bytes.length >= pageSize };
}

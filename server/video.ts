import Busboy, { type BusboyFileStream } from '@fastify/busboy';
import { createWriteStream, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { convert, inspectVideo, keyFrames, mediaProcess, timestamp } from './video-media';
import { analyzeNative, videoCatalog } from './video-native';
import { MAX_VIDEO_BYTES, VIDEO_EXTENSIONS, VIDEO_SIZE_ERROR, type VideoResult } from './video-types';

// A local model path keeps the Whisper CLI from downloading weights on first send.
const weights = process.env.RELAY_WHISPER_MODEL || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'whisper', 'base.pt');
const speechAvailable = !!Bun.which('whisper') && existsSync(weights);
const noStore = { 'Cache-Control':'no-store' };
let busy = false;

async function speech(path: string, dir: string, signal: AbortSignal) {
  if (!speechAvailable) throw new Error('Для распознавания речи установите Whisper и укажите путь к модели .pt в RELAY_WHISPER_MODEL. Можно выбрать «Кадры».');
  const audio = join(dir,'speech.wav');
  const {log} = await convert(path, ['-map','0:a:0','-vn','-ac','1','-ar','16000','-af','volumedetect','-t','1800',audio], signal, 'Не удалось извлечь звуковую дорожку.');
  if (Number(/max_volume:\s*(-?[\d.]+)/.exec(log)?.[1]) < -75) return 'Звуковая дорожка без слышимой речи.';
  await mediaProcess('whisper', [audio,'--model',weights,'--output_dir',dir,'--output_format','json','--device','cpu','--fp16','False','--threads','4','--verbose','False'], signal, 'Whisper не смог распознать речь. Проверьте локальную модель или выберите «Кадры».');
  const result = await Bun.file(join(dir,'speech.json')).json() as {segments:{start:number;end:number;text:string}[]};
  const lines = result.segments.filter(s => s.text.trim()).map(s => `[${timestamp(s.start)}–${timestamp(s.end)}] ${s.text.trim()}`);
  return lines.length ? 'Автоматическая расшифровка речи:\n' + lines.join('\n') : 'Речь не распознана.';
}

// Stream the file to disk; request.formData() would buffer the entire video.
async function receiveVideo(request: Request, dir: string, signal: AbortSignal) {
  if (!request.body) throw new Error(VIDEO_SIZE_ERROR);
  const parser = new Busboy({
    headers: { 'content-type': request.headers.get('content-type')! },
    limits: { files: 1, fileSize: MAX_VIDEO_BYTES, fields: 3, fieldSize: 128 * 1024 },
  });
  const form = new Map<string, string>();
  let upload: { name: string; path: string; stream: BusboyFileStream; written: Promise<void> } | undefined;
  let failure: Error | undefined;
  parser.on('field', (key, value, _, truncated) => {
    if (truncated) failure = new Error('Слишком длинное поле запроса видео.');
    else form.set(key, value);
  });
  parser.on('filesLimit', () => { failure = new Error('Прикрепляйте по одному видео к сообщению.'); });
  parser.on('file', (key, stream, name) => {
    const ext = name?.split('.').pop()?.toLowerCase();
    if (key !== 'video' || !ext || !VIDEO_EXTENSIONS.includes(ext)) {
      failure = new Error('Поддерживаются MP4, MOV, AVI, MKV и WebM.');
      stream.resume();
      return;
    }
    const path = join(dir, 'clip.' + ext);
    const written = pipeline(stream, createWriteStream(path), { signal }).catch(error => {
      failure = error;
      parser.destroy(error);
    });
    upload = { name, path, stream, written };
  });
  try {
    await pipeline(request.body, parser, { signal });
  } catch (error) {
    upload?.stream.destroy();
    throw error;
  } finally {
    // Close the file before probing it or removing the temporary directory.
    await upload?.written;
  }
  if (failure) throw failure;
  if (!upload?.stream.bytesRead || upload.stream.truncated) throw new Error(VIDEO_SIZE_ERROR);
  return { name: upload.name, path: upload.path, form };
}

async function processUpload(request: Request, dir: string, signal: AbortSignal): Promise<VideoResult> {
  const { name, path, form } = await receiveVideo(request, dir, signal);
  const mode = form.get('mode');
  if (mode !== 'native' && mode !== 'frames' && mode !== 'full') throw new Error('Выберите режим анализа видео.');
  const {duration,hasAudio} = await inspectVideo(path,signal);
  const title = `Видео: ${name.replace(/[\x00-\x1f]/g,' ').slice(0,200)} · ${timestamp(duration)}`;
  if (mode === 'native') {
    const model = form.get('model');
    const prompt = form.get('prompt');
    if (typeof model !== 'string' || typeof prompt !== 'string' || prompt.length > 32000) throw new Error('Выберите видеомодель и сократите запрос до 32 000 символов.');
    const answer = await analyzeNative(path,duration,model,prompt,signal);
    return {text:`${title}\n${answer}`,images:[]};
  }
  const result = await keyFrames(path,duration,signal);
  result.text = `${title}\n${result.text}`;
  if (mode === 'full') result.text += '\n' + (hasAudio ? await speech(path,dir,signal) : 'В видео нет звуковой дорожки.');
  return result;
}

export async function videoRequest(request: Request) {
  if (request.method === 'GET') return Response.json({speech:speechAvailable, ...await videoCatalog()}, {headers:noStore});
  if (request.method !== 'POST') return new Response('Method not allowed', {status:405});
  if (!request.headers.get('content-type')?.startsWith('multipart/form-data;')) return new Response('Ожидается видео.',{status:415});
  if (busy) return new Response('Relay уже обрабатывает видео. Дождитесь окончания.', {status:409});
  busy = true;
  let dir: string | undefined;
  const timeout = AbortSignal.timeout(15 * 60_000);
  const signal = AbortSignal.any([request.signal,timeout]);
  try {
    dir = await mkdtemp(join(tmpdir(),'relay-video-'));
    const result = await processUpload(request,dir,signal);
    if (Buffer.byteLength(result.text) > 100 * 1024) throw new Error('Разбор слишком велик для чата. Прикрепите более короткий фрагмент.');
    return Response.json(result,{headers:noStore});
  } catch (error) {
    if (signal.aborted) return new Response(timeout.aborted ? 'Анализ видео превысил 15 минут. Сократите ролик.' : 'Обработка отменена.',{status:408});
    const message = error instanceof Error && !('code' in error) && !(error instanceof SyntaxError || error instanceof TypeError)
      ? error.message : 'Не удалось обработать видео. Проверьте файл и настройки Relay.';
    return new Response(message,{status:400,headers:noStore});
  } finally {
    try { if (dir) await rm(dir,{recursive:true,force:true,maxRetries:3}); }
    finally { busy = false; }
  }
}

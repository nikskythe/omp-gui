import { dirname, extname, join } from 'node:path';
import type { ImageAttachment } from './types';

// Force the expected demuxer. Playlists, URLs and external tracks aren't valid uploads.
function input(path: string) {
  const ext = extname(path);
  const format = ext === '.avi' ? 'avi' : ext === '.mkv' || ext === '.webm' ? 'matroska' : 'mov';
  return ['-protocol_whitelist','file','-f',format,'-i',path];
}

export async function mediaProcess(tool: string, args: string[], signal: AbortSignal, failure: string) {
  signal.throwIfAborted();
  const command = Bun.which(tool);
  if (!command) throw new Error(`Для обработки видео установите ${tool} и перезапустите Relay.`);
  const child = Bun.spawn([command, ...args], { signal, stdin:'ignore', stdout:'pipe', stderr:'pipe', windowsHide:true });
  const [code, out, log] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  signal.throwIfAborted();
  if (code !== 0) throw new Error(failure);
  return {out, log};
}

export async function inspectVideo(path: string, signal: AbortSignal) {
  const invalid = 'Не удалось прочитать видео. Проверьте формат и целостность файла.';
  const {out} = await mediaProcess('ffprobe', ['-v','error','-show_entries','format=duration:stream=codec_type,width,height:stream_disposition=attached_pic','-of','json',...input(path)], signal, invalid);
  const data = JSON.parse(out) as { format?:{duration?:string}; streams?:{codec_type:string; width:number; height:number; disposition?:{attached_pic?:number}}[] };
  const stream = data.streams?.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const duration = Number(data.format?.duration);
  if (!stream?.width || !stream.height || !Number.isFinite(duration) || duration <= 0) throw new Error(invalid);
  if (stream.width * stream.height > 4096 * 2160 || duration > 1800) throw new Error('Для одного видео допускается до 30 минут и до 4K. Выберите более короткий или уменьшенный фрагмент.');
  return {duration,hasAudio:data.streams?.some(s => s.codec_type === 'audio') ?? false};
}

export function convert(path: string, options: string[], signal: AbortSignal, failure: string) {
  return mediaProcess('ffmpeg', ['-hide_banner','-nostdin','-nostats','-loglevel','info','-threads','3','-filter_threads','2',...input(path),...options], signal, failure);
}

export async function videoForUpload(path: string, duration: number, signal: AbortSignal) {
  // Inline Gemini requests (including JSON + base64) must fit 20 MB.
  const maxBytes = 13 * 1024 * 1024;
  let file = Bun.file(path);
  const ext = extname(path);
  if (file.size <= maxBytes && (ext === '.mp4' || ext === '.webm')) {
    return {mimeType:ext === '.mp4' ? 'video/mp4' : 'video/webm', data:Buffer.from(await file.arrayBuffer()).toString('base64')};
  }
  const bitrate = Math.min(2800, Math.floor(maxBytes * 0.0072 / duration) - 48);
  const tooLarge = 'Ролик не помещается в запрос видеомодели. Выберите фрагмент покороче или режим «Кадры + речь».';
  if (bitrate < 100) throw new Error(tooLarge);
  const output = join(dirname(path),'converted.mp4');
  await convert(path, ['-map','0:V:0','-map','0:a:0?','-map_metadata','-1','-vf',"scale='min(960,iw)':-2:force_divisible_by=2:force_original_aspect_ratio=decrease,format=yuv420p",'-c:v','libx264','-preset','veryfast','-threads','3','-b:v',bitrate+'k','-c:a','aac','-ac','1','-b:a','48k',output], signal, 'Не удалось преобразовать видео в MP4.');
  file = Bun.file(output);
  if (file.size > maxBytes) throw new Error(tooLarge);
  return {mimeType:'video/mp4',data:Buffer.from(await file.arrayBuffer()).toString('base64')};
}

export function timestamp(seconds: number) {
  const tenths = Math.round(seconds * 10);
  return `${String(Math.floor(tenths / 600)).padStart(2,'0')}:${String(Math.floor(tenths / 10) % 60).padStart(2,'0')}.${tenths % 10}`;
}

export async function keyFrames(path: string, duration: number, signal: AbortSignal) {
  const dir = dirname(path);
  // FFmpeg thumbnail selects the most representative frame in each group of samples.
  // Keep the original PTS through selection rather than guessing timestamps from FPS.
  const interval = Math.max(0.04, duration / 48);
  const filter = `setpts=PTS-STARTPTS,select='isnan(prev_selected_t)+gte(t-prev_selected_t,${interval})',` +
    'scale=512:288:force_original_aspect_ratio=decrease,pad=512:288:(ow-iw)/2:(oh-ih)/2,setsar=1,thumbnail=4,showinfo,tile=2x2';
  const failure = 'Не удалось извлечь кадры из видео.';
  const { log } = await convert(path, ['-map','0:V:0','-an','-vf',filter,'-fps_mode','passthrough','-frames:v','3','-q:v','5',join(dir,'sheet-%d.jpg')], signal, failure);
  const times = Array.from(log.matchAll(/showinfo[^\n]*?\bpts_time:\s*([\d.e+-]+)/g), m => timestamp(Number(m[1]))).slice(0,12);
  if (!times.length) throw new Error(failure);
  const images: ImageAttachment[] = [];
  const lines = ['Ключевые кадры по времени (на каждом листе слева направо, сверху вниз; пустые клетки пропусти):'];
  for (let i=0; i<times.length; i+=4) {
    const n = images.length + 1;
    const sheet = join(dir, `sheet-${n}.jpg`);
    let file = Bun.file(sheet);
    if (!file.size) throw new Error(failure);
    if (file.size > 165 * 1024) {
      const small = join(dir, `small-${n}.jpg`);
      await mediaProcess('ffmpeg', ['-v','error','-nostdin','-i',sheet,'-vf','scale=768:-2','-q:v','12',small],signal,failure);
      file = Bun.file(small);
    }
    images.push({type:'image', mimeType:'image/jpeg', data:Buffer.from(await file.arrayBuffer()).toString('base64')});
    lines.push(`Лист ${n}: ${times.slice(i,i+4).join(' · ')}`);
  }
  return {text:lines.join('\n'), images};
}

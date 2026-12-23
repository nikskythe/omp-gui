import { automaticVideoMode, MAX_VIDEO_BYTES, VIDEO_SIZE_ERROR, type VideoMode, type VideoOptions, type VideoResult } from '../../server/video-types';

export interface VideoDraft {
  file: File;
  mode: VideoMode | 'auto';
  model: string;
  options: VideoOptions;
}

export async function attachVideo(file: File, modelId?: string): Promise<VideoDraft> {
  if (!file.size || file.size > MAX_VIDEO_BYTES) throw new Error(VIDEO_SIZE_ERROR);
  const response = await fetch('/video');
  if (!response.ok) throw new Error('Обработка видео недоступна. Перезапустите сервер Relay.');
  const options = await response.json() as VideoOptions;
  const model = modelId && options.models.includes(modelId) ? modelId : options.models[0] ?? '';
  return {file, mode:'auto', model, options};
}

export function videoSelection(video: VideoDraft, modelId?: string) {
  const auto = video.mode === 'auto';
  const mode = auto ? automaticVideoMode(video.options, modelId) : video.mode;
  const model = auto && mode === 'native' ? modelId! : video.model;
  return {mode, model};
}

// A rejected RPC submission must not pay for the same analysis again. A new
// attachment or a different selection owns a separate cache entry.
const prepared = new WeakMap<VideoDraft, {key:string; result:VideoResult}>();
export async function prepareVideo(video: VideoDraft, modelId: string | undefined, prompt: string, signal: AbortSignal) {
  const {mode,model} = videoSelection(video,modelId);
  const key = mode === 'native' ? `${model}\n${prompt}` : mode;
  const cached = prepared.get(video);
  if (cached?.key === key) return cached.result;
  const form = new FormData();
  form.set('video',video.file);
  form.set('mode',mode);
  if (mode === 'native') {
    form.set('model',model);
    form.set('prompt',prompt);
  }
  const response = await fetch('/video',{method:'POST',body:form,signal});
  if (!response.ok) throw new Error(response.status === 413 ? VIDEO_SIZE_ERROR : await response.text());
  const result = await response.json() as VideoResult;
  prepared.set(video,{key,result});
  return result;
}

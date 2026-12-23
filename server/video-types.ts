import type { ImageAttachment } from './types';

const MAX_VIDEO_GIB = 2;
export const MAX_VIDEO_BYTES = MAX_VIDEO_GIB * 1024 ** 3;
export const VIDEO_SIZE_ERROR = `Прикрепите непустое видео размером до ${MAX_VIDEO_GIB} ГиБ.`;
export const VIDEO_EXTENSIONS = ['mp4', 'mov', 'avi', 'mkv', 'webm'];
export type VideoMode = 'native' | 'frames' | 'full';
export interface VideoOptions {
  speech: boolean;
  provider?: string;
  models: string[];
  unverified: string[];
}
export interface VideoResult {
  text: string;
  images: ImageAttachment[];
}

export function automaticVideoMode(options: VideoOptions, modelId?: string): VideoMode {
  if (modelId && options.models.includes(modelId) && !options.unverified.includes(modelId)) return 'native';
  return options.speech ? 'full' : 'frames';
}

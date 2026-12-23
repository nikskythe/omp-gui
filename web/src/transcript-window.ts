/** Maximum mounted messages, including while searching or paging through history. */
export const TRANSCRIPT_WINDOW = 200;

export function windowedTranscript<T>(items: readonly T[], start?: number) {
  const tail = Math.max(0, items.length - TRANSCRIPT_WINDOW);
  const first = Math.max(0, Math.min(start ?? tail, tail));
  const end = first + TRANSCRIPT_WINDOW;
  return { visible: tail ? items.slice(first, end) : items, first, later: Math.max(0, items.length - end) };
}

import { expect, test } from 'bun:test';
import { TRANSCRIPT_WINDOW, windowedTranscript } from './transcript-window';

test('history pages cover an old match and its neighbors without growing the DOM window', () => {
  const items = Array.from({ length: 602 }, (_, i) => i);
  for (const target of [0, 7, 247, 601]) {
    const page = windowedTranscript(items, target - Math.floor(TRANSCRIPT_WINDOW / 2));
    expect(page.visible).toContain(target);
    expect(page.visible).toHaveLength(TRANSCRIPT_WINDOW);
    expect(page.first + page.visible.length + page.later).toBe(items.length);
  }
  const tail = windowedTranscript(items);
  expect(tail.visible.at(-1)).toBe(601);
  expect(tail.visible).not.toContain(7);
});

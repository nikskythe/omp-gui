import { useState } from 'react';

type Theme = 'dark' | 'light';

const storageKey = 'omp.theme';
const themes = [{ value: 'dark', label: 'Тёмная' }, { value: 'light', label: 'Светлая' }] as const;

export function restoreTheme() {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
  } catch {
    // The default theme remains available when browser storage is disabled.
  }
}

export function ThemeSwitch() {
  const [theme, setTheme] = useState<Theme>(() => document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');

  function choose(next: Theme) {
    document.documentElement.dataset.theme = next;
    setTheme(next);
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      // Keep the choice for this page even when storage is disabled.
    }
  }

  return <div className="theme-switch" role="group" aria-label="Цветовая тема">
    {themes.map(({ value, label }) => <button key={value} type="button" aria-pressed={theme === value}
      onClick={() => choose(value)}>{label}</button>)}
  </div>;
}

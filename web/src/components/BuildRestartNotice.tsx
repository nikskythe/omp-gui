import { useEffect, useState } from 'react';

export async function requiresRelayRestart(response: Response, buildId: string): Promise<boolean> {
  if (response.status === 404) return true; // Старый сервер без /healthz.
  if (!response.ok) return false;
  const health = await response.json();
  return health?.app === 'omp-workspace' && health.buildId !== buildId;
}

export function BuildRestartNotice({ buildId }: { buildId: string }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetch('/healthz', { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) })
      .then(response => requiresRelayRestart(response, buildId))
      .then(needed => { if (!signal.aborted) setVisible(needed); })
      .catch(() => { /* Недоступность сервера не означает, что он устарел. */ });
    return () => controller.abort();
  }, [buildId]);

  return visible && <div className="toast" role="status">
    <span>Для применения обновления нужен перезапуск Relay. Сначала завершите активные задачи.
      Если кнопка «Перезапустить» недоступна, остановите сервер вручную и запустите Relay снова.</span>
    <button type="button" onClick={() => setVisible(false)} aria-label="Закрыть уведомление">×</button>
  </div>;
}

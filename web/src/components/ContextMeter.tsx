import type { CSSProperties } from 'react';
import type { ChatSnapshot, SessionStats } from '../../../server/types';

type ContextUsage = NonNullable<SessionStats['contextUsage']>;

const tickCount = 20;
const tokensFormat = new Intl.NumberFormat('ru-RU');
const percentFormat = new Intl.NumberFormat('ru-RU', { style: 'percent', maximumFractionDigits: 1 });

export function getContextUsage(chat?: ChatSnapshot): ContextUsage | undefined {
  const modelWindow = chat?.state?.model?.contextWindow;
  const usage = [chat?.state?.contextUsage, chat?.stats?.contextUsage].find(value => value &&
    Number.isFinite(value.tokens) && value.tokens >= 0 && Number.isFinite(value.contextWindow) && value.contextWindow > 0 &&
    (!modelWindow || value.contextWindow === modelWindow));
  if (!usage) return;
  return { ...usage, percent: (usage.tokens / usage.contextWindow) * 100 };
}

export function ContextMeter({ usage }: { usage: ContextUsage }) {
  const amount = Math.min(100, usage.percent);
  const filled = amount / 100 * tickCount;
  const percent = percentFormat.format(usage.percent / 100);
  const used = tokensFormat.format(usage.tokens);
  const capacity = tokensFormat.format(usage.contextWindow);
  const description = `${percent} · ${used} из ${capacity} токенов (лимит сессии OMP)`;
  const level = amount >= 95 ? 'critical' : amount >= 80 ? 'warning' : undefined;

  return <div className="context-meter" role="meter" aria-label="Заполнение контекста OMP" aria-valuemin={0} aria-valuemax={100}
    aria-valuenow={amount} aria-valuetext={description} title={description} data-level={level}>
    <span className="context-meter-label">Контекст</span>
    <div className="context-meter-ticks" aria-hidden="true">
      {Array.from({ length: tickCount }, (_, index) => {
        const width = Math.min(1, Math.max(0, filled - index)) * 100;
        return <span key={index} style={{ '--tick-fill': `${width}%` } as CSSProperties} />;
      })}
    </div>
    <strong>{percent}</strong>
    <span className="context-meter-tokens">{used}<br />из {capacity}</span>
  </div>;
}

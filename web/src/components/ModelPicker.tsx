import { useEffect, useState } from 'react';
import { Check, ChevronDown, Cpu, Search, X } from 'lucide-react';
import type { ChatSnapshot, Model } from '../../../server/types';
import { useWorkspace } from '../state';

type Row = Model & { current?: boolean; role?: string; thinkingLevel?: string; overContext?: boolean };

export function ModelPicker({ chat, disabled }: { chat: ChatSnapshot; disabled: boolean }) {
  const { rpc, capture } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<{ rows: Row[]; total: number }>();
  const [changing, setChanging] = useState(false);
  const state = chat.state;
  const chatId = chat.info.id;

  useEffect(() => {
    if (!open) return;
    let current = true;
    const timer = window.setTimeout(() => {
      void rpc.request<{ rows: Row[]; total: number }>('get_model_picker', chatId, { query, limit: 80 })
        .then((data) => { if (current) setResult(data); })
        .catch((error) => { if (current) capture(error); });
    }, 150);
    return () => { current = false; window.clearTimeout(timer); };
  }, [chatId, open, query, rpc, capture]);

  async function select(row: Row) {
    setChanging(true);
    try {
      await rpc.request('set_model', chatId, {
        provider: row.provider, modelId: row.id, role: row.role,
        thinkingLevel: row.role ? row.thinkingLevel : undefined,
      });
      setOpen(false);
    } catch (error) { capture(error); }
    finally { setChanging(false); }
  }

  const level = state?.configuredThinkingLevel ?? state?.thinkingLevel ?? '';
  return <>
    <button className="control model-button" disabled={disabled} onClick={() => { setQuery(''); setResult(undefined); setOpen(true); }}
      title={state?.model ? state.model.provider + '/' + state.model.id : 'Выбрать модель'}><Cpu size={15} /><span>{state?.model?.name ?? state?.model?.id ?? 'Модель'}</span><ChevronDown size={13} /></button>
    <select className="control thinking-select" aria-label="Уровень рассуждений" value={level} disabled={disabled || !state?.thinkingLevels?.length}
      onChange={(event) => void rpc.request('set_thinking_level', chatId, { level: event.target.value }).catch(capture)}>
      {!state?.thinkingLevels?.includes(level) && <option value={level}>{level || 'Thinking'}</option>}
      {state?.thinkingLevels?.map((item) => <option key={item} value={item}>Thinking · {item}</option>)}
    </select>
    {open && <div className="overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) setOpen(false); }}>
      <section role="dialog" aria-modal="true" aria-label="Выбор модели" className="dialog model-dialog" onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false); }}>
        <div className="dialog-head"><h2>Выбрать модель</h2><button className="icon" onClick={() => setOpen(false)} aria-label="Закрыть"><X size={18} /></button></div>
        <label className="session-search"><Search size={17} /><input autoFocus aria-label="Поиск по моделям" placeholder="Название, провайдер или @роль" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <div className="model-results">
          {!result && <p className="muted">Загрузка моделей…</p>}
          {result?.rows.length === 0 && <p className="muted">Модели не найдены</p>}
          {result?.rows.map((row) => <button className="model-row" key={row.provider + '/' + row.id + ':' + (row.role ?? '')} disabled={changing || disabled} onClick={() => void select(row)}>
            <Cpu size={17} /><span><strong>{row.role ? '@' + row.role + ' · ' : ''}{row.name ?? row.id}</strong><small>{row.provider}/{row.id}{row.overContext ? ' · контекст превышен' : ''}</small></span>{row.current && <Check size={17} />}
          </button>)}
        </div>
        {result && result.total > result.rows.length && <p className="muted">Показано {result.rows.length} из {result.total} · уточните поиск</p>}
      </section>
    </div>}
  </>;
}

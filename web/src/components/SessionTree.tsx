import { useCallback, useEffect, useState } from 'react';
import { ArrowLeftRight, Copy, GitBranch, Network, RefreshCw, Tag } from 'lucide-react';
import type { ChatSnapshot, SessionTreeNode } from '../../../server/types';
import { useWorkspace } from '../state';
import { Dialog } from './ApprovalDialog';

function entryText(entry: SessionTreeNode['entry']): string {
  if (entry.label) return entry.label;
  if (entry.text) return entry.text;
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const part = content.find((block) => block.type === 'text');
    if (part?.text) return part.text;
  }
  return entry.title ?? entry.model ?? entry.customType ?? entry.type;
}

export function SessionTreeDialog({ chat, onClose }: { chat: ChatSnapshot; onClose(): void }) {
  const { rpc, capture, toast } = useWorkspace();
  const id = chat.info.id;
  const [nodes, setNodes] = useState<SessionTreeNode[]>();
  const [leafId, setLeafId] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string>();
  const [summarize, setSummarize] = useState(false);
  const [instructions, setInstructions] = useState('');

  const load = useCallback(() => {
    void rpc.request<{ tree: SessionTreeNode[]; leafId: string | null }>('get_tree', id)
      .then((result) => { setNodes(result.tree ?? []); setLeafId(result.leafId ?? undefined); setError(''); })
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, [rpc, id]);
  useEffect(load, [load]);

  async function act(type: string, params: Record<string, unknown> = {}) {
    setBusy(type === 'navigate_tree' && params.summarize ? 'summary' : type);
    try {
      const result = await rpc.request<{ cancelled?: boolean; aborted?: boolean } | undefined>(type, id,
        { ...params, expectedSessionId: chat.info.sessionId });
      if (result?.cancelled) {
        toast(result.aborted ? 'Создание сводки остановлено' : 'Действие отменено OMP');
        return;
      }
      load();
      toast(type === 'navigate_tree' ? 'Перешли к записи' : type === 'branch' ? 'Ветвление создано' : type === 'fork' ? 'Копия сессии открыта' : 'Метка записана');
    } catch (cause) { capture(cause); }
    finally { setBusy(undefined); }
  }

  function label(node: SessionTreeNode) {
    const value = window.prompt('Метка записи:', node.entry.label ?? '');
    if (value !== null) void act('set_label', { entryId: node.entry.id, label: value.trim() || undefined });
  }

  const rows: React.ReactNode[] = [];
  function walk(list: SessionTreeNode[], depth: number) {
    for (const node of list) {
      const current = node.entry.id === leafId;
      rows.push(<div className={'tree-row' + (current ? ' current' : '')} key={node.entry.id} style={{ paddingLeft: 6 + depth * 17 }}>
        <span className="tree-text" title={entryText(node.entry)}>{entryText(node.entry)}</span>
        <span className="tree-meta">{node.entry.timestamp ? new Date(node.entry.timestamp).toLocaleString('ru-RU') : node.entry.type}</span>
        <span className="tree-actions">
          <button className="icon quiet" title="Перейти к записи" aria-label="Перейти к записи" disabled={!!busy}
            onClick={() => void act('navigate_tree', { entryId: node.entry.id, summarize, customInstructions: summarize ? instructions.trim() || undefined : undefined })}><ArrowLeftRight size={14} /></button>
          {node.entry.type === 'message' && node.entry.message?.role === 'user' && <button className="icon quiet" title="Ответвить от записи"
            aria-label="Ответвить от записи" disabled={!!busy} onClick={() => void act('branch', { entryId: node.entry.id })}><GitBranch size={14} /></button>}
          {node.entry.type === 'message' && <button className="icon quiet" title="Форкнуть ветку" aria-label="Форкнуть ветку"
            disabled={!!busy} onClick={() => void act('fork', { entryId: node.entry.id })}><Copy size={14} /></button>}
          <button className="icon quiet" title="Метка записи" aria-label="Метка записи" disabled={!!busy} onClick={() => label(node)}><Tag size={14} /></button>
        </span>
      </div>);
      walk(node.children, depth + 1);
    }
  }
  if (nodes) walk(nodes, 0);

  return <Dialog title="Дерево сессии" icon={<Network size={19} />} onClose={onClose}>
    <div className="new-form">
      <div className="tree-toolbar">
        <span className="muted">{nodes ? rows.length + ' записей' : 'Загружаем…'}</span>
        <button className="outline icon" title="Обновить дерево" aria-label="Обновить дерево" disabled={!!busy} onClick={load}><RefreshCw size={15} /></button>
      </div>
      <label><input type="checkbox" checked={summarize} disabled={!!busy} onChange={(event) => setSummarize(event.target.checked)} /> При переходе сохранить сводку оставленной ветки</label>
      {summarize && <input aria-label="Указания для сводки" placeholder="Указания для сводки (необязательно)"
        disabled={!!busy} value={instructions} onChange={(event) => setInstructions(event.target.value)} />}
      {error && <p className="error-text" role="alert">{error}</p>}
      {nodes && !rows.length && <p className="muted">Дерево пусто.</p>}
      <div className="tree-list">{rows}</div>
      <div className="dialog-actions">
        {busy === 'summary' && <button className="outline" onClick={() => void rpc.request('abort_branch_summary', id).catch(capture)}>Остановить сводку</button>}
        <button className="outline" disabled={!!busy} onClick={() => void act('fork')}><Copy size={14} /> Форкнуть всю сессию</button>
        <button className="outline" onClick={onClose}>Закрыть</button>
      </div>
    </div>
  </Dialog>;
}
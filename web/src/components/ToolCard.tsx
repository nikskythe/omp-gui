import { Check, ChevronRight, CircleAlert, FileCode2, LoaderCircle, Terminal } from 'lucide-react';
import type { ToolRun } from '../../../server/types';
import { memo, useMemo, useState } from 'react';

function printable(value: unknown) {
  if (typeof value === 'string') return value;
  return value === undefined ? '' : JSON.stringify(value, null, 2);
}

function ToolDetails({ tool, argumentsValue }: { tool: ToolRun; argumentsValue: unknown }) {
  const args = argumentsValue as Record<string, unknown> | undefined;
  const result = tool.result as { content?: { type: string; text?: string }[]; details?: Record<string, unknown> } | undefined;
  const output = Array.isArray(result?.content)
    ? result.content.filter((item) => item.type === 'text').map((item) => item.text ?? '').join('\n')
    : printable(tool.result);
  const oldText = args?.oldText ?? args?.old_text;
  const newText = args?.newText ?? args?.new_text;
  const diff = printable(result?.details?.diff ?? args?.patch);
  const argsText = useMemo(() => printable(argumentsValue), [argumentsValue]);
  return <div className="tool-content">
    {argumentsValue !== undefined && <><span>Аргументы</span><pre>{argsText}</pre></>}
    {(diff || typeof oldText === 'string' || typeof newText === 'string') && <><span>Изменения</span><pre className="diff">{diff || [oldText && '- ' + String(oldText).replaceAll('\n', '\n- '), newText && '+ ' + String(newText).replaceAll('\n', '\n+ ')].filter(Boolean).join('\n')}</pre></>}
    {output && <><span>Вывод</span><pre>{output}</pre></>}
  </div>;
}

export const ToolCard = memo(function ToolCard({ tool, fallbackArgs }: { tool: ToolRun; fallbackArgs?: unknown }) {
  const [open, setOpen] = useState(false);
  const value = tool.args ?? fallbackArgs;
  const args = value as Record<string, unknown> | undefined;
  const command = printable(args?.command ?? args?.cmd ?? args?.path ?? args?.file_path ?? args?.filePath);
  return <details className="tool-card" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><ChevronRight className="tool-chevron" size={15} />{tool.name === 'bash' ? <Terminal size={15} /> : <FileCode2 size={15} />}
      <strong>{tool.name}</strong>{command && <code title={command}>{command}</code>}
      <span className={'tool-status' + (tool.failed ? ' tool-failed' : '')}>{tool.running ? <><LoaderCircle className="spinner" size={13} /> Выполняется</>
        : tool.interrupted ? 'Нет результата' : tool.failed ? <><CircleAlert size={13} /> Ошибка</> : <><Check size={13} /> Готово</>}</span>
    </summary>
    {open && <ToolDetails tool={tool} argumentsValue={value} />}
  </details>;
});

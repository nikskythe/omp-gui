import { useState } from 'react';
import type { SlashCommand } from '../../../server/types';
import { Dialog } from './ApprovalDialog';

export function CommandDialog({ commands, insert, close }: {
  commands: SlashCommand[];
  insert(command: string): void;
  close(): void;
}) {
  const [query, setQuery] = useState('');
  const [name, setName] = useState('');
  const [subcommand, setSubcommand] = useState('');
  const search = query.trim().replace(/^\//, '').toLowerCase();
  const matches = commands.filter(command => command.name.toLowerCase().includes(search)
    || command.aliases?.some(alias => alias.toLowerCase().includes(search))
    || command.description?.toLowerCase().includes(search));
  const selected = matches.find(command => command.name === name);
  const action = selected?.subcommands?.find(entry => entry.name === subcommand);
  return <Dialog title="Команды OMP для текущего чата" onClose={close}>
    <form className="new-form" onSubmit={event => {
      event.preventDefault();
      if (selected) insert('/' + selected.name + (action ? ' ' + action.name : '') + ' ');
    }}>
      <label>Поиск <input autoFocus value={query} onChange={event => setQuery(event.target.value)} placeholder="Например: mcp, memory, share, worktree" /></label>
      <label>Команда <select value={selected?.name ?? ''} required onChange={event => {
        setName(event.target.value);
        setSubcommand('');
      }}>
        <option value="">{matches.length ? 'Выберите команду' : 'Ничего не найдено'}</option>
        {matches.map(command => <option key={command.name} value={command.name}>/{command.name}</option>)}
      </select></label>
      {selected?.description && <p>{selected.description}</p>}
      {!!selected?.subcommands?.length && <label>Подкоманда <select value={subcommand} onChange={event => setSubcommand(event.target.value)}>
        <option value="">Без подкоманды</option>
        {selected.subcommands.map(entry => <option key={entry.name} value={entry.name}>{entry.name}</option>)}
      </select></label>}
      {action?.description && <p>{action.description}</p>}
      {(action?.usage || selected?.input?.hint) && <code>{action?.usage || selected?.input?.hint}</code>}
      <button type="submit" disabled={!selected}>Вставить в поле ввода</button>
      <small>Команда не запустится, пока вы не отправите её в чат.</small>
    </form>
  </Dialog>;
}

import { useEffect, useState, type FormEvent } from 'react';
import { LoaderCircle, PackagePlus, RefreshCw, Search, Trash2, Wrench } from 'lucide-react';
import type { ChatSnapshot, SkillListData, SkillRunResult, SkillSearchData } from '../../../server/types';
import { useWorkspace } from '../state';
import './agent-panel.css';

const sourceLabels: Record<string, string> = {
  bundled: 'встроенный', user: 'пользовательский', project: 'проектный', extension: 'расширение',
};
// OMP отдаёт source как «provider:level» (например, «agents:user») — показываем уровень.
const sourceLabel = (source: string) => sourceLabels[source.includes(':') ? source.slice(source.indexOf(':') + 1) : source] ?? source;
const errorText = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);
const emptyList: SkillListData = { skills: [], warnings: [] };

export function Skills({ chat }: { chat?: ChatSnapshot }) {
  const { rpc, connected, store } = useWorkspace();
  const chatId = chat?.info.id;
  const cwd = chat?.info.cwd ?? store.cwd;
  const [list, setList] = useState<{ chatId?: string; cwd: string; data: SkillListData }>();
  const data = list && list.chatId === chatId && list.cwd === cwd ? list.data : emptyList;
  const [listing, setListing] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<SkillSearchData>();
  const [busy, setBusy] = useState<string>();
  const [global, setGlobal] = useState(false);
  const [output, setOutput] = useState<{ title: string; text: string }>();
  const [error, setError] = useState('');

  useEffect(() => {
    if (!connected || !cwd) return;
    let current = true;
    setListing(true);
    setError('');
    void rpc.request<SkillRunResult>('gui_skill_run', chatId, { action: 'list', cwd }, 130_000).then(result => {
      if (!current) return;
      if (result.code !== 0) throw new Error(result.stderr.trim() || `omp skill list: код возврата ${result.code}`);
      setList({ chatId, cwd, data: (result.data ?? emptyList) as SkillListData });
    }).catch((failure: unknown) => {
      if (current) setError(errorText(failure));
    }).finally(() => {
      if (current) setListing(false);
    });
    return () => { current = false; };
  }, [attempt, chatId, connected, cwd, rpc]);

  const run = async (action: string, args: string[] | undefined, title: string, targetGlobal = global): Promise<SkillRunResult | undefined> => {
    setBusy(title);
    setError('');
    try {
      const result = await rpc.request<SkillRunResult>('gui_skill_run', chatId, { action, args, global: targetGlobal, cwd }, 130_000);
      if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `${title}: код возврата ${result.code}`);
      return result;
    } catch (failure: unknown) {
      setError(errorText(failure));
      return undefined;
    } finally {
      setBusy(undefined);
    }
  };

  const doSearch = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = query.trim();
    if (!trimmed || busy) return;
    const result = await run('search', [trimmed], 'Поиск');
    setSearch(result?.data as SkillSearchData | undefined);
  };

  const mutate = async (action: 'install' | 'uninstall' | 'update', target: string, title: string, targetGlobal = global) => {
    const result = await run(action, target ? [target] : undefined, title, targetGlobal);
    if (!result) return;
    setOutput({ title, text: result.stdout.trim() || 'Готово.' });
    setAttempt(value => value + 1);
  };

  return <div className="agent-catalog skills-panel">
    <div className="agent-catalog-head">
      <span title={cwd}>{cwd || 'Рабочая папка'}</span>
      <div className="skills-head-extra">
        <label className="skills-global" title="Устанавливать и обновлять в глобальном списке навыков (skills.json пользователя)">
          <input type="checkbox" checked={global} onChange={event => setGlobal(event.target.checked)} /> Глобально
        </label>
        <button className="quiet icon" aria-label="Обновить список навыков" disabled={!connected || listing} onClick={() => setAttempt(value => value + 1)}>
          <RefreshCw className={listing && connected ? 'spinner' : undefined} size={14} />
        </button>
      </div>
    </div>
    <div className="skills-body">
      {!connected && <p className="skills-empty">Подключение к серверу…</p>}
      {listing && connected && <p className="skills-empty">Читаем установленные навыки…</p>}
      <form className="skills-search" onSubmit={event => void doSearch(event)}>
        <input value={query} placeholder="Поиск навыков в реестре Skillshare…" disabled={!connected}
          onChange={event => setQuery(event.target.value)} />
        <button type="submit" disabled={!connected || !!busy || !query.trim()}>
          {busy === 'Поиск' ? <LoaderCircle className="spinner" size={14} /> : <Search size={14} />} Найти
        </button>
      </form>
      {error && <p className="inline-error" role="alert">{error}</p>}
      {search && <section aria-label="Результаты поиска">
        <p className="skills-note">Найдено: {search.total}</p>
        {search.hits.length === 0 && <p className="skills-empty">Ничего не найдено. Попробуйте другой запрос.</p>}
        <ul className="skills-list">
          {search.hits.map(hit => {
            const spec = hit.scope ? '@' + hit.scope + '/' + hit.name : hit.name;
            return <li key={spec}>
              <div className="agent-definition-title">
                <strong>{spec}</strong>
                <small>v{hit.version} · {hit.weeklyDownloads} загрузок/нед</small>
                <button className="quiet icon" title={'Установить навык ' + spec} aria-label={'Установить навык ' + spec}
                  disabled={!!busy} onClick={() => void mutate('install', spec, 'Установка ' + spec)}>
                  {busy === 'Установка ' + spec ? <LoaderCircle className="spinner" size={13} /> : <PackagePlus size={13} />}
                </button>
              </div>
              <p>{hit.description}</p>
              {hit.deprecated && <p className="inline-error">Устарело: {hit.deprecated}</p>}
            </li>;
          })}
        </ul>
      </section>}
      <section aria-label="Установленные навыки">
        <div className="skills-section-head">
          <h3>Установленные <span>{data.skills.length}</span></h3>
          <button type="button" className="quiet" disabled={!connected || !!busy} onClick={() => void mutate('update', '', 'Обновление навыков')}>
            <Wrench size={13} /> Обновить все
          </button>
        </div>
        {!listing && !error && data.skills.length === 0 && <p className="skills-empty">Навыки не найдены. Найдите новые в реестре выше или положите навык в папку проекта.</p>}
        <ul className="skills-list">
          {data.skills.map(skill => {
            const { uninstallId, global: installedGlobally } = skill;
            const source = sourceLabel(skill.source);
            const target = uninstallId && `${uninstallId} (${source})`;
            const title = target && 'Удаление ' + target;
            return <li key={skill.filePath}>
              <div className="agent-definition-title">
                <strong>{skill.name}</strong>
                <small>{source}{uninstallId ? ` · ${uninstallId}` : ''}{skill.hide ? ' · скрыт' : ''}</small>
                {uninstallId && target && title && installedGlobally !== undefined && <button className="quiet icon"
                  title={'Удалить навык ' + target} aria-label={'Удалить навык ' + target}
                  disabled={!connected || listing || !!busy} onClick={() => {
                    if (window.confirm(`Удалить навык ${target}?`)) void mutate('uninstall', uninstallId, title, installedGlobally);
                  }}>
                  {busy === title ? <LoaderCircle className="spinner" size={13} /> : <Trash2 size={13} />}
                </button>}
              </div>
              {skill.description && <p>{skill.description}</p>}
            </li>;
          })}
        </ul>
        {data.warnings.length > 0 && <ul className="skills-warnings" aria-label="Предупреждения обнаружения">
          {data.warnings.map(warning => <li key={warning.skillPath + warning.message}>{warning.message}</li>)}
        </ul>}
      </section>
      {output && <section className="skills-output" aria-label="Результат последней операции">
        <h3>{output.title}</h3>
        <pre>{output.text}</pre>
      </section>}
    </div>
  </div>;
}
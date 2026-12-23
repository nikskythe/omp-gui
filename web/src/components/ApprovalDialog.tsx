import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Copy, ExternalLink, ShieldCheck, X } from 'lucide-react';
import DOMPurify from 'dompurify';
import { activeProfileOf, type ChatInfo, type Frame } from '../../../server/types';
import { useWorkspace } from '../state';

export function Dialog({ title, onClose, children, icon }: { title: string; onClose(): void; children: ReactNode; icon?: ReactNode }) {
  useEffect(() => {
    const original = document.activeElement as HTMLElement | null;
    return () => { if (original?.isConnected) original.focus(); };
  }, []);
  return <div className="overlay" onMouseDown={(event) => { if (event.currentTarget === event.target) onClose(); }}>
    <section className="dialog" role="dialog" aria-modal="true" aria-label={title} onKeyDown={(event) => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
      if (event.key === 'Tab') {
        const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href]')];
        const target = event.shiftKey ? controls[0] : controls.at(-1);
        if (document.activeElement === target) {
          event.preventDefault();
          (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
        }
      }
    }}>
      <div className="dialog-head"><h2>{icon}{title}</h2><button className="icon" aria-label="Закрыть" onClick={onClose}><X size={18} /></button></div>
      {children}
    </section>
  </div>;
}

export function ApprovalModePicker({ chat }: { chat: ChatInfo }) {
  const { rpc, connected, capture, toast } = useWorkspace();
  const [changing, setChanging] = useState(false);
  return <label className="approval-control control" title="Режим подтверждения инструментов · применяется к новым вызовам после обновления настроек OMP">
    <ShieldCheck size={15} /><select aria-label="Режим подтверждения инструментов" value={chat.approval}
      disabled={!connected || chat.status !== 'ready' || changing} onChange={(event) => {
        const mode = event.target.value;
        if (mode === 'yolo' && !window.confirm('Разрешить инструментам этого чата выполнять действия без подтверждения по умолчанию? Явные правила OMP останутся в силе.')) return;
        setChanging(true);
        void rpc.request('gui_approval_mode', chat.id, { mode })
          .then(() => toast('Режим сохранён. До обновления настроек OMP новые вызовы могут использовать прежний режим.'))
          .catch(capture).finally(() => setChanging(false));
      }}>
      <option value="always-ask">Запись и запуск</option>
      <option value="always-ask-cached">Включая чтение</option>
      <option value="write">Только запуск</option>
      <option value="yolo">Без подтверждений</option>
    </select>
  </label>;
}

type Question = { id: string; header?: string; question: string; multi?: boolean; recommended?: number; options: { label: string; description?: string; preview?: string }[] };

function getFormValues(form: HTMLFormElement) {
  const submitted = new FormData(form);
  const values: [string, unknown][] = [];
  for (const name of new Set(submitted.keys())) {
    const controls = [...form.elements].filter((element) => element.getAttribute('name') === name);
    const control = controls[0];
    const data = submitted.getAll(name).filter((value): value is string => typeof value === 'string');
    if (control instanceof HTMLInputElement && control.type === 'number') {
      if (Number.isFinite(control.valueAsNumber)) values.push([name, control.valueAsNumber]);
    } else if (control instanceof HTMLSelectElement && control.multiple || control instanceof HTMLInputElement && control.type === 'checkbox' && controls.length > 1) {
      values.push([name, data]);
    } else if (control instanceof HTMLSelectElement && control.dataset.booldeck === 'true') {
      if (data[0] === 'true' || data[0] === 'false') values.push([name, data[0] === 'true']);
    } else if (data.length) {
      values.push([name, data.length > 1 ? data : data[0]]);
    }
  }
  return Object.fromEntries(values);
}

function renderForm(html: string) {
  const template = document.createElement('template');
  template.innerHTML = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ['form', 'fieldset', 'legend', 'label', 'p', 'h2', 'h3', 'div', 'span', 'ul', 'ol', 'li', 'pre', 'code', 'strong', 'em', 'br', 'input', 'select', 'option', 'textarea', 'booldeck', 'card'],
    ALLOWED_ATTR: ['type', 'name', 'value', 'checked', 'selected', 'multiple', 'placeholder', 'min', 'max', 'step', 'rows', 'disabled', 'yes', 'no', 'data-booldeck'],
    ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
  });
  for (const inner of template.content.querySelectorAll('form')) inner.replaceWith(...inner.childNodes);
  for (const deck of template.content.querySelectorAll('booldeck')) {
    const fields = [...deck.querySelectorAll('card[name]')].map((card) => {
      const field = document.createElement('div');
      const title = document.createElement('p');
      title.textContent = card.textContent;
      const choice = document.createElement('select');
      choice.name = card.getAttribute('name')!;
      choice.dataset.booldeck = 'true';
      for (const [value, label] of [['', 'Пропустить'], ['true', deck.getAttribute('yes') || 'Да'], ['false', deck.getAttribute('no') || 'Нет']]) {
        choice.add(new Option(label, value));
      }
      field.append(title, choice);
      return field;
    });
    deck.replaceWith(...fields);
  }
  for (const input of template.content.querySelectorAll('input')) {
    if (!['text', 'number', 'checkbox', 'radio', 'password', 'hidden', 'email', 'search', 'date'].includes(input.type)) input.type = 'text';
  }
  return template.innerHTML;
}

export function ApprovalDialog({ request, chatId }: { request: Frame; chatId: string }) {
  const { rpc, capture, connected, store, toast } = useWorkspace();
  const [answering, setAnswering] = useState(false);
  const [value, setValue] = useState(String(request.prefill ?? ''));
  const method = request.method;
  const questions = (request.questions ?? []) as Question[];
  const [formHtml] = useState(() => method === 'form' ? renderForm(String(request.html ?? '')) : '');
  async function respond(payload: Record<string, unknown>) {
    if (answering || !connected) return;
    setAnswering(true);
    try {
      await rpc.request('extension_ui_response', chatId, { id: request.id, ...payload });
    } catch (error) {
      capture(error);
      setAnswering(false);
    }
  }
  const cancel = () => void respond({ cancelled: true });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (method === 'ask') {
      const inputs = new FormData(event.currentTarget);
      void respond({ answers: questions.map((question, index) => ({
        id: question.id,
        selectedOptions: inputs.getAll('choice-' + index),
        customInput: String(inputs.get('custom-' + index) ?? '').trim() || undefined,
      })) });
    } else if (method === 'form') void respond({ data: getFormValues(event.currentTarget) });
    else void respond({ value });
  };
  const title = typeof request.title === 'string' ? request.title : method === 'ask' ? 'Вопросы OMP' : method === 'form' ? 'Форма OMP' : 'Открыть ссылку';
  const disabled = !connected || answering;
  const link = request.launchUrl || request.url;
  const authUrl = typeof link === 'string' && /^https?:\/\//i.test(link) ? link : undefined;
  const chat = store.chats[chatId];
  const codexLogin = chat?.info.codexLogin;
  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      toast('Ссылка скопирована');
    } catch { toast('Выделите ссылку в поле и скопируйте вручную.'); }
  }

  return <Dialog title={title} onClose={cancel} icon={<ShieldCheck size={19} />}>
    {method === 'select' && <div className="approval-options">
      {(request.options as string[]).map((label, index) => <button key={index} autoFocus={index === (request.initialIndex ?? 0)} className="outline approval-choice" disabled={disabled}
        onClick={() => void respond({ value: label })}><strong>{label}</strong>
        {Boolean((request.checkedIndices as number[] | undefined)?.includes(index)) && <span aria-label="Выбрано">✓</span>}
        {(request.optionDetails as { description?: string }[] | undefined)?.[index]?.description && <small>{(request.optionDetails as { description?: string }[])[index].description}</small>}
      </button>)}
      <div className="dialog-actions"><button className="outline" onClick={cancel} disabled={disabled}>Отмена</button></div>
    </div>}
    {method === 'confirm' && <>
      <p className="dialog-copy">{String(request.message ?? '')}</p>
      <div className="dialog-actions"><button autoFocus className="outline" disabled={disabled} onClick={() => void respond({ confirmed: false })}>Нет</button><button className="primary" disabled={disabled} onClick={() => void respond({ confirmed: true })}>Да</button></div>
    </>}
    {(method === 'input' || method === 'editor' || method === 'ask' || method === 'form') && <form className="approval-form" onSubmit={submit}>
      {method === 'input' && <input autoFocus aria-label={title} type={request.secret ? 'password' : 'text'} placeholder={String(request.placeholder ?? '')} value={value} onChange={(event) => setValue(event.target.value)} />}
      {method === 'editor' && <textarea autoFocus aria-label={title} rows={8} value={value} onChange={(event) => setValue(event.target.value)} />}
      {method === 'ask' && questions.map((question, index) => <fieldset key={question.id}>
        <legend>{question.header ? question.header + ' · ' : ''}{question.question}</legend>
        {question.options.map((option, position) => <label className="question-option" key={position}>
          <input name={'choice-' + index} type={question.multi ? 'checkbox' : 'radio'} value={option.label} defaultChecked={question.recommended === position} />
          <span>{option.label}{option.description && <small>{option.description}</small>}{option.preview && <pre>{option.preview}</pre>}</span>
        </label>)}
        <input name={'custom-' + index} aria-label={'Свой ответ · ' + question.question} placeholder="Свой ответ…" />
      </fieldset>)}
      {method === 'form' && <div className="extension-form" dangerouslySetInnerHTML={{ __html: formHtml }} />}
      <div className="dialog-actions"><button className="outline" type="button" disabled={disabled} onClick={cancel}>Отмена</button><button className="primary" disabled={disabled}>Отправить</button></div>
    </form>}
    {method === 'open_url' && <>
      <p className="dialog-copy">{codexLogin === 'openai-codex'
        ? 'Нажмите «Открыть в браузере» или скопируйте ссылку в другой профиль браузера на этом компьютере.'
        : String(request.instructions ?? request.url ?? '')}</p>
      {codexLogin && chat && <>
        <p className="muted">Профиль {activeProfileOf(chat.info)}. Не закрывайте это окно до завершения входа.
          Чат запустится автоматически.</p>
        {authUrl && <input className="control" aria-label="Ссылка для входа" readOnly value={authUrl}
          onFocus={event => event.currentTarget.select()} />}
      </>}
      <div className="dialog-actions">
        <button className="outline" onClick={cancel} disabled={disabled} aria-label={codexLogin ? 'Отменить вход' : undefined}>
          {codexLogin ? 'Отмена' : 'Закрыть'}
        </button>
        {codexLogin && authUrl && <button className="outline" onClick={() => void copyLink(authUrl)}><Copy size={15} /> Скопировать ссылку</button>}
        {authUrl && <a className="primary" href={authUrl} target="_blank" rel="noreferrer"><ExternalLink size={15} /> Открыть в браузере</a>}
      </div>
    </>}
    {chat && (method === 'select' || method === 'confirm') && <div className="dialog-actions">
      <span className="muted">Для следующих вызовов</span> <ApprovalModePicker chat={chat.info} />
    </div>}
  </Dialog>;
}

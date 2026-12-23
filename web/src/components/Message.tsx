import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Brain, Check, Copy, Pencil, Pin, Terminal, UserRound } from 'lucide-react';
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import type { AgentMessage, ContentBlock, ImageAttachment, ToolRun } from '../../../server/types';
import { ToolCard } from './ToolCard';
import { useWorkspace } from '../state';
import { messageText } from '../message-tools';

const markdown = new Marked({
  gfm: true,
  renderer: {
    code({ text, lang }) {
      const language = lang?.match(/^[\w+-]+/)?.[0] ?? '';
      const html = language && hljs.getLanguage(language)
        ? hljs.highlight(text, { language, ignoreIllegals: true }).value
        : hljs.highlight(text, { language: 'plaintext' }).value;
      return '<pre><code class="hljs">' + html + '</code></pre>';
    },
  },
});

export function Markdown({ text }: { text: string }) {
  const { toast, capture } = useWorkspace();
  return <MarkdownBody text={text} toast={toast} capture={capture} />;
}

interface CopyFeedback {
  toast(message: string): void;
  capture(error: unknown): void;
}

const MarkdownBody = memo(function MarkdownBody({ text, toast, capture }: CopyFeedback & { text: string }) {
  const root = useRef<HTMLDivElement>(null);
  const html = useMemo(() => DOMPurify.sanitize(markdown.parse(text, { async: false }), {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['form', 'input', 'button', 'textarea', 'style', 'iframe', 'audio', 'video', 'img'],
    FORBID_ATTR: ['style', 'srcset'],
  }), [text]);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    for (const code of element.querySelectorAll<HTMLElement>('pre > code.hljs')) {
      const pre = code.parentElement!;
      if (pre.previousElementSibling?.classList.contains('copy-code')) continue;
      const copy = document.createElement('button');
      copy.className = 'outline copy-code';
      copy.type = 'button';
      copy.textContent = 'Копировать код';
      copy.onclick = () => void navigator.clipboard.writeText(code.textContent ?? '').then(() => toast('Код скопирован'), capture);
      pre.before(copy);
    }
  }, [html, toast, capture]);
  return <div className="markdown" ref={root} dangerouslySetInnerHTML={{ __html: html }} />;
});

function isImage(part: ContentBlock): part is ImageAttachment {
  return part.type === 'image' && !!part.data && /^image\/(png|jpeg|gif|webp)$/.test(part.mimeType ?? '');
}

export const Message = memo(function Message({ message, tools, onPin, assistantLabel = 'Ассистент', anchor, searchHit, copyFeedback, onEdit, processFailed = false }: {
  message: AgentMessage;
  tools: Record<string, ToolRun>;
  assistantLabel?: string;
  anchor?: string;
  searchHit?: boolean;
  processFailed?: boolean;
  copyFeedback?: CopyFeedback;
  onPin?(message:AgentMessage):void;
  onEdit?(text: string, images: ImageAttachment[]): void;
}) {
  const [copied, setCopied] = useState(false);
  const user = message.role === 'user' || message.role === 'user-with-attachments';
  const content: ContentBlock[] = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content ?? [];
  const copyText = useMemo(() => messageText(message), [message]);
  if (!content.length && !message.errorMessage) return null;
  function copy() {
    if (!copyText) return;
    void navigator.clipboard.writeText(copyText).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }, () => {});
  }
  return <article className={'message ' + (user ? 'message-user' : 'message-assistant') + (searchHit ? ' search-hit' : '')} data-message-key={anchor}>
    <div className="avatar">{user ? <UserRound size={15} /> : <Terminal size={16} />}</div>
    <div className="message-body"><div className="message-actions">
      <button type="button" className="icon quiet" title="Копировать сообщение" aria-label="Копировать сообщение" disabled={!copyText} onClick={copy}>
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
      {onPin && (user || message.role==='assistant') && <button className="icon quiet" type="button" title="Закрепить в заметках" aria-label="Закрепить в заметках" onClick={() => onPin(message)}><Pin size={13} /></button>}
      {user && onEdit && (copyText || content.some(isImage)) && <button type="button" className="icon quiet" title="Править в поле ввода" aria-label="Править в поле ввода"
        onClick={() => onEdit(copyText, content.filter(isImage))}><Pencil size={13} /></button>}
    </div><div className="message-author">{user ? 'Вы' : message.role === 'assistant' ? assistantLabel : message.role === 'command' ? 'Команда OMP' : message.role}</div>
      {content.map((part, index) => {
        if (part.type === 'text' && part.text) {
          if (user) return <div key={index} className="user-text">{part.text}</div>;
          return copyFeedback ? <MarkdownBody key={index} text={part.text} {...copyFeedback} /> : <Markdown key={index} text={part.text} />;
        }
        if (part.type === 'thinking' && part.thinking) return <details className="thinking" key={index}><summary><Brain size={15} /> Рассуждения</summary><div>{part.thinking}</div></details>;
        if (part.type === 'toolCall' && part.id) {
          const tool = tools[part.id];
          return <ToolCard key={part.id} tool={tool ?? { id: part.id, name: part.name ?? 'tool', running: !processFailed, failed: processFailed }} fallbackArgs={part.arguments} />;
        }
        if (isImage(part)) return <img key={index} className="message-image" alt="Вложение" src={'data:' + part.mimeType + ';base64,' + part.data} />;
        return null;
      })}
      {message.errorMessage && <p className="error-text">{message.errorMessage}</p>}
    </div>
  </article>;
});

import { Film, LoaderCircle, X } from 'lucide-react';
import { videoSelection, type VideoDraft } from '../video';

export function VideoAttachment({video, modelId, disabled, update, controller}: {
  video: VideoDraft; modelId?: string; disabled: boolean;
  update: (next?: VideoDraft) => void; controller?: AbortController;
}) {
  const {mode, model} = videoSelection(video,modelId);
  const {file,options} = video;
  const native = mode === 'native';
  const description = native ? `Видео и вопрос получит ${model} (${options.provider}). В чат попадёт разбор. Отдельный запрос может быть платным.`
    : mode === 'full' ? 'В чат попадут кадры и расшифровка с таймкодами. Речь распознаёт локальный Whisper.'
    : 'В чат попадут ключевые кадры с таймкодами, без звука.';
  return <div className="video-attachment">
    <div className="video-controls">
      {controller ? <LoaderCircle className="spinner" size={16}/> : <Film size={16}/>}
      <strong title={file.name}>{file.name}</strong>
      <span>{(file.size / 1048576).toFixed(1)} МиБ</span>
      <select className="control" aria-label="Режим обработки видео" disabled={disabled} value={video.mode}
        onChange={event => update({...video,mode:event.target.value as VideoDraft['mode']})}>
        <option value="auto">Авто</option>
        <option value="native" disabled={!options.models.length}>Прямое видео</option>
        <option value="frames">Кадры</option>
        <option value="full" disabled={!options.speech}>Кадры + речь</option>
      </select>
      {video.mode === 'native' && <select className="control" aria-label="Видеомодель" disabled={disabled} value={model}
        onChange={event => update({...video,model:event.target.value})}>
        {options.models.map(id => <option value={id} key={id}>{id}</option>)}
      </select>}
      {controller ? <button className="outline" type="button" onClick={() => controller.abort()}>Отменить</button>
        : <button className="icon quiet" type="button" aria-label="Убрать видео" disabled={disabled} onClick={() => update()}><X size={15}/></button>}
    </div>
    <div role="status">{controller ? native ? 'Ждём ответ видеомодели…' : mode === 'full' ? 'Извлекаем кадры и распознаём речь…' : 'Извлекаем кадры…' : description}</div>
    {!controller && native && options.unverified.includes(model) && <div>Шлюз не подтвердил поддержку видео. Если он отклонит запрос, выберите «Кадры».</div>}
    {!controller && !options.models.length && <div>Для прямой отправки настройте видеомодель на сервере Relay.</div>}
    {!controller && !options.speech && <div>Для режима «Кадры + речь» нужны Whisper и локальная модель.</div>}
  </div>;
}

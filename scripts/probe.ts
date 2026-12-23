import { OmpProcess } from '../server/omp-process';
import type { Model, SessionState } from '../server/types';

const preferredModel = { provider: 'experiential', id: 'qwen4-35b-a3b-uncensored' };
const omp = new OmpProcess(process.argv[2] ?? process.cwd(), ['--no-session', '--approval-mode', 'always-ask']);
try {
  console.log('ready', await omp.ready);
  const { models } = await omp.request<{ models: Model[] }>('get_available_models');
  console.table(models.filter((model) => model.provider === preferredModel.provider).map(({ id, name, provider }) => ({ id, name, provider })));
  console.log('Доступных моделей:', models.length);
  const { sessionId, model, thinkingLevels, configuredThinkingLevel, isStreaming } = await omp.request<SessionState>('get_state');
  console.log('get_state', {
    sessionId, model: model && { provider: model.provider, id: model.id }, configuredThinkingLevel, thinkingLevels, isStreaming,
  });
  const found = models.some((entry) => entry.provider === preferredModel.provider && entry.id === preferredModel.id);
  console.log(found ? `Модель ${preferredModel.provider}/${preferredModel.id} найдена.` : `Модель ${preferredModel.provider}/${preferredModel.id} не найдена.`);
  if (!found) process.exitCode = 1;
} finally {
  await omp.close();
}

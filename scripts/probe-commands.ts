import { OmpProcess } from '../server/omp-process';
const omp = new OmpProcess(process.cwd(), ['--no-session', '--approval-mode', 'always-ask']);
try {
  await omp.ready;
  const { commands } = await omp.request<{ commands: { name: string; description?: string }[] }>('get_available_commands');
  console.log(JSON.stringify(commands, null, 1));
} finally { await omp.close(); }

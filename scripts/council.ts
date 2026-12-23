import { startCouncil } from '../server/council';

const council = await startCouncil();
if (!council) process.exit(0);
const running = council;

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await running.close();
  process.exit(0);
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
await new Promise<void>(() => {});

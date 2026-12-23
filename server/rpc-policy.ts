export const RPC_OUTCOME_UNKNOWN = 'RPC_OUTCOME_UNKNOWN';

const admissionCommands: Record<string, true> = { prompt: true, abort_and_prompt: true, resume: true, steer: true, follow_up: true };
export const sessionChanges = ['new_session', 'switch_session', 'branch', 'fork', 'navigate_tree', 'clear_context'];
const longCommands = ['compact', 'bash', 'login', 'navigate_tree', 'dictation_start', 'dictation_stop'];
const ADMISSION_MS = 60_000;
const EXPORT_MS = 120_000;

export function observesAdmission(type: string) {
  return Object.hasOwn(admissionCommands, type) || type === 'gui_create' || type === 'gui_job' || type === 'gui_btw_inject';
}

export function ompRequestTimeout(type: string) {
  if (Object.hasOwn(admissionCommands, type)) return ADMISSION_MS;
  if (longCommands.includes(type)) return 600_000;
  if (type === 'handoff' || type === 'export_html') return EXPORT_MS;
  if (type === 'live_connect' || type === 'tan') return 60_000;
  return 15_000;
}

export function relayRequestTimeout(type: string) {
  if (observesAdmission(type)) return ADMISSION_MS + 10_000;
  if (type === 'gui_export_html') return EXPORT_MS + 10_000;
  if (type === 'gui_switch_profile') return 180_000;
  return ompRequestTimeout(type) + (sessionChanges.includes(type) ? 60_000 : 5_000);
}

export function rpcAdmissionUnknown(type: string, message: string) {
  if (sessionChanges.includes(type)) return new Error(message + ' Проверьте текущую сессию.', { cause: RPC_OUTCOME_UNKNOWN });
  return observesAdmission(type)
    ? new Error(message + ' Неизвестно, был ли запрос принят. Проверьте переписку и очередь перед повтором.', { cause: RPC_OUTCOME_UNKNOWN })
    : new Error(message);
}

export interface Frame {
  type: string;
  id?: string;
  [key: string]: unknown;
}

export interface Envelope extends Frame {
  chatId?: string;
}

export interface ResponseFrame extends Frame {
  type: 'response';
  command?: string;
  success: boolean;
  data?: unknown;
  error?: string;
  code?: string;
}

/** Older OMP hosts omit command. If present it must match the pending request. */
export function validResponse(frame: Frame, command: string): frame is ResponseFrame {
  return frame.type === 'response' && typeof frame.id === 'string' && typeof frame.success === 'boolean' &&
    (frame.command === undefined || frame.command === command) &&
    (frame.error === undefined || typeof frame.error === 'string') &&
    (frame.code === undefined || typeof frame.code === 'string');
}

export interface Model {
  id: string;
  provider: string;
  name?: string;
  contextWindow?: number;
}

export interface Queue {
  steering: string[];
  followUp: string[];
  liveSteered?: number;
}

export interface SessionState {
  sessionId: string;
  sessionName?: string;
  sessionFile?: string;
  model?: Model;
  thinkingLevel?: string;
  configuredThinkingLevel?: string;
  thinkingLevels?: string[];
  isStreaming?: boolean;
  isCompacting?: boolean;
  continueShortcuts?: string[];
  queuedMessages?: Queue;
  steeringMode?: 'all' | 'one-at-a-time';
  followUpMode?: 'all' | 'one-at-a-time';
  interruptMode?: 'immediate' | 'wait';
  autoCompactionEnabled?: boolean;
  fastModeEnabled?: boolean;
  fastModeActive?: boolean;
  slowModeSupported?: boolean;
  slowModeEnabled?: boolean;
  slowModeScope?: 'session' | 'global';
  usageLimit?: { stage: 'low_priority' | 'wrap_up'; resetsAtSec?: number; allowanceLeftPercent?: number; extraUsage?: boolean };
  tokensPerSecond?: number | null;
  messageCount?: number;
  queuedMessageCount?: number;
  hasPendingAsyncWork?: boolean;
  isSettled?: boolean;
  goal?: GoalModeState | null;
  vibe?: boolean;
  todoPhases?: TodoPhase[];
  contextUsage?: SessionStats['contextUsage'];
}

export interface SessionStats {
  tokens: { input: number; output: number; total?: number };
  contextUsage?: { tokens: number; contextWindow: number; percent: number };
}

export interface ImageAttachment {
  type: 'image';
  data: string;
  mimeType: string;
}

export interface PromptDraft {
  message: string;
  images?: ImageAttachment[];
}

export const MAX_RPC_REQUEST_BYTES = 1024 * 1024;

export interface SlashCommand {
  name: string;
  aliases?: string[];
  description?: string;
  input?: { hint?: string };
  subcommands?: { name: string; description?: string; usage?: string }[];
  source?: string;
}

export interface GoalInfo {
  id: string;
  objective: string;
  status: string;
  tokenBudget?: number;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

export interface GoalModeState {
  enabled: boolean;
  mode: 'active' | 'exiting';
  reason?: 'completed';
  goal: GoalInfo;
}

export interface BtwTurn {
  question: string;
  answer: string;
  status: 'running' | 'complete' | 'cancelled' | 'error' | 'interrupted';
  createdAt: number;
  updatedAt: number;
  error?: string;
}

export interface BtwRecord extends BtwTurn {
  id: string;
  leafId: string | null;
  followUps?: BtwTurn[];
}

export function latestBtwTurn(record: BtwRecord): BtwTurn {
  return record.followUps?.at(-1) ?? record;
}

export type LivePhase = 'connecting' | 'listening' | 'working' | 'speaking' | 'muted' | 'error';

export interface LiveTranscriptLine {
  role: 'user' | 'assistant';
  turn: number;
  text: string;
  final: boolean;
}

export interface LiveState {
  phase?: LivePhase;
  input?: number;
  output?: number;
  transcript?: LiveTranscriptLine[];
  end?: { error?: string };
}

export interface DictationState {
  captureId?: string;
  state?: 'starting' | 'recording' | 'transcribing';
  text?: string;
  error?: string;
}

export interface LoginProvider {
  id: string;
  name: string;
  available: boolean;
  authenticated: boolean;
}

export interface LogoutAccount {
  credentialId: number;
  provider: string;
  label: string;
  detail: string;
  type: 'api_key' | 'oauth';
  active: boolean;
  connection?: { disconnectLabel: string; manage?: { label: string; url: string } };
}

/** One rate-limit window of an account: remaining share and the absolute reset moment. */
export interface ProviderUsageLimit {
  windowId: string;
  label: string;
  usedFraction: number;
  remainingFraction: number;
  resetsAt?: number;
  status: string;
}

export interface ProviderUsageAccount {
  credentialId: number;
  email?: string;
  planType?: string;
  orgName?: string;
  allowed?: boolean;
  limitReached?: boolean;
  resetCredits?: number;
  fetchedAt?: number;
  limits: ProviderUsageLimit[];
}

/** A stored credential OMP disabled after the server ended its session; only a re-login restores it. */
export interface ProviderDeadAccount {
  credentialId: number;
  email?: string;
  accountId?: string;
  disabledCause: string;
  disabledAt: number;
}

/** A credential whose usage probe was rejected (typically 401) while its row is still active. */
export interface ProviderRejectedAccount {
  email?: string;
  accountId?: string;
  usageAuthRejected?: number;
}

export interface ProviderUsage {
  provider: string;
  generatedAt: number;
  accounts: ProviderUsageAccount[];
  /** Rows the credential store has disabled after server-side session revocation. */
  deadAccounts?: ProviderDeadAccount[];
  /** Accounts still stored but missing from the usage reports (401 or transient probe failure). */
  rejectedAccounts?: ProviderRejectedAccount[];
}

export interface TreeEntry {
  id: string;
  parentId: string | null;
  type: string;
  timestamp?: string;
  label?: string;
  message?: AgentMessage;
  model?: string;
  title?: string;
  text?: string;
  customType?: string;
}

export interface SessionTreeNode {
  entry: TreeEntry;
  children: SessionTreeNode[];
}

export interface TodoTask {
  id?: string;
  content: string;
  status?: string;
}

export interface TodoPhase {
  name: string;
  tasks: TodoTask[];
}

export interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
  mimeType?: string;
  data?: string;
}

export interface AgentMessage {
  role: string;
  content?: string | ContentBlock[];
  timestamp?: number;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  errorMessage?: string;
  details?: unknown;
}

export type AgentSource = 'bundled' | 'user' | 'project';
export type AgentStatus = 'pending' | 'running' | 'completed' | 'failed' | 'aborted' | 'archived';

export interface AgentDefinition {
  name: string;
  description: string;
  source: AgentSource;
  patterns: string[];
  disabled: boolean;
  model?: string;
  thinkingLevel?: string;
  tools?: string[];
  overrideModel?: string;
  overridePrewalk?: string;
  overrideAdvisor?: string;
  prewalk?: string;
  advisor?: string;
}

export interface AgentRun {
  id: string;
  name: string;
  index: number;
  status: AgentStatus;
  source?: AgentSource;
  description?: string;
  task?: string;
  model?: string;
  thinkingLevel?: string;
  stage?: string;
  tool?: string;
  completion?: number;
  requests?: number;
  toolCount?: number;
  tokens?: number;
  durationMs?: number;
  updatedAt: number;
  error?: string;
  preview?: AgentMessage;
}

export function isActiveAgent(agent: AgentRun) {
  return agent.status === 'running' || agent.status === 'pending';
}

export interface AgentTranscriptPage {
  messages: AgentMessage[];
  nextByte: number;
  reset: boolean;
  hasMore?: boolean;
}

export interface ToolRun {
  id: string;
  name: string;
  args?: unknown;
  result?: unknown;
  running: boolean;
  failed?: boolean;
  interrupted?: boolean;
}

export interface TranscriptItem {
  key: string;
  message: AgentMessage;
}

export interface ChatLaunchOptions {
  maxCost?: number;
  profile?: string;
  tools?: string[] | 'none';
  config?: string[];
  appendSystemPrompt?: string;
  noExtensions?: boolean;
}

export function isCodexLogin(provider: unknown): provider is 'openai-codex' | 'openai-codex-device' {
  return provider === 'openai-codex' || provider === 'openai-codex-device';
}

export function isCodexProfile(profile?: string): profile is string {
  return !!profile && /^relay-codex-[0-9a-f]{12}$/.test(profile);
}

export interface SessionSummary {
  id: string;
  profile?: string;
  cwd: string;
  updated: number;
  title: string;
  model?: string;
}

export const approvalModes = ['always-ask', 'always-ask-cached', 'write', 'yolo'] as const;
export type ApprovalMode = typeof approvalModes[number];

export interface ChatInfo {
  id: string;
  sessionId: string;
  storageId?: string;
  initialPending?: boolean;
  initialRequestId?: string;
  initialAccepted?: boolean;
  cwd: string;
  /** Owner of the journal and draft. Switching accounts does not move either. */
  profile?: string;
  /** OMP runtime override; an empty string explicitly selects Relay's inherited profile. */
  activeProfile?: string;
  codexLogin?: string;
  title?: string;
  approval: ApprovalMode;
  status: 'starting' | 'ready' | 'failed';
  error?: string;
}

export function activeProfileOf(info: ChatInfo) {
  return (info.activeProfile ?? info.profile) || undefined;
}

export interface ChatTab {
  info: ChatInfo;
  title: string;
  inWorkspaceHistory?: boolean;
  streaming: boolean;
  compacting: boolean;
  waiting: boolean;
  hasActiveAgents: boolean;
  automationActive?: boolean;
}

export interface GuiHelloFrame extends Envelope {
  type: 'gui_hello';
  cwd: string;
  tabs: ChatTab[];
  activeChatId?: string;
  restartable: boolean;
}

export interface GuiTabFrame extends Envelope {
  type: 'gui_tab';
  chatId: string;
  tab: ChatTab;
}

export interface GuiSnapshotFrame extends Envelope {
  type: 'gui_snapshot';
  chatId: string;
  snapshot: ChatSnapshot;
}

export interface ScheduledPrompt {
  id: string;
  sessionId: string;
  profile: string | null;
  message: string;
  dueAt: number;
  status: 'pending' | 'sending' | 'unknown' | 'failed';
  error?: string;
}

export interface SessionSecretRef {
  id: string;
  n: number;
}

export interface PromptLoopState {
  status: 'running' | 'paused' | 'stopped' | 'completed' | 'failed';
  iteration: number;
  count: number;
  dueAt?: number;
  error?: string;
}

export function unavailableSlash(commands: SlashCommand[] | undefined, text: string) {
  const name = /^\/([\w-]+(?::[\w.-]+)*)(?:\s|$)/.exec(text.trimStart())?.[1];
  if (name && commands && !commands.some(entry => entry.name === name || entry.aliases?.includes(name))) return name;
}

export const HISTORY_PAGE_SIZE = 80;

export interface HistoryPage {
  historyId: string;
  historyOffset: number;
  transcript: TranscriptItem[];
  tools: Record<string, ToolRun>;
}

export interface QueueRecovery {
  id: string;
  items: { text: string; images?: ImageAttachment[] }[];
}

export interface ChatSnapshot {
  info: ChatInfo;
  state?: SessionState;
  stats?: SessionStats;
  transcript: TranscriptItem[];
  historyId?: string;
  historyOffset?: number;
  queueRecovery?: QueueRecovery;
  /** A replacement for a single streaming row, merged on completion. */
  partialMessage?: { index: number; item: TranscriptItem };
  orphanToolIds?: readonly string[];
  tools: Record<string, ToolRun>;
  subagents: Record<string, AgentRun>;
  subagentsError?: string;
  dialogs: Frame[];
  commands: SlashCommand[];
  protocolVersion?: number;
  commandsLoaded?: boolean;
  promptLoop?: PromptLoopState;
  btw?: { record: BtwRecord; inject?: string };
  sessionOptions?: { autoRetry?: boolean; cacheWarming?: 'off' | 'streaming' | 'idle';
    compactEvents?: boolean; hostTools?: boolean; hostUris?: boolean };
  supportsBashExcludeFromContext?: boolean;
  native?: { agentPause: boolean; schedule: boolean; sessionSecrets: boolean; guidedGoal: boolean; tan: boolean; cleanse: boolean; vibe: boolean };
  cleanse?: { status: string; lines: string[] };
  agentsPaused?: boolean;
  live?: LiveState;
  dictation?: DictationState;
  notice?: { level: string; message: string; source?: string };
  statuses: Record<string, string | undefined>;
  widgets: Record<string, { lines: string[]; position: 'aboveEditor' | 'belowEditor' }>;
  editorUpdate?: { id: string; text: string; images?: ImageAttachment[]; outcomeUnknown?: boolean; fromTree?: boolean };
  result?: string;
  error?: string;
}

export type SkillAction = 'list' | 'search' | 'info' | 'install' | 'update' | 'uninstall';

export interface SkillEntry {
  uninstallId?: string;
  global?: boolean;
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  source: string;
  hide: boolean;
}

export interface SkillWarning {
  skillPath: string;
  message: string;
}

export interface SkillListData {
  skills: SkillEntry[];
  warnings: SkillWarning[];
}

export interface SkillSearchHit {
  scope: string;
  name: string;
  description: string;
  keywords: string[];
  version: string;
  publisher: { username: string; avatar: string };
  updatedAt: number;
  weeklyDownloads: number;
  deprecated?: string;
}

export interface SkillSearchData {
  total: number;
  page: number;
  perPage: number;
  hits: SkillSearchHit[];
}

export interface SkillRunResult {
  code: number;
  stdout: string;
  stderr: string;
  data?: unknown;
}

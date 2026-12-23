import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentDbPath, hasAvailableProviderLimit, listOauthProviders, mapUsageReports, providerUsage, readDeadAccounts } from './usage';
import type { ProviderUsage } from './types';

test('mapUsageReports rejects documents without a reports array', () => {
  expect(() => mapUsageReports('openai-codex', { generatedAt: 1 })).toThrow('нет отчётов');
  expect(() => mapUsageReports('openai-codex', 'не json')).toThrow('Некорректный ответ');
});

test('hasAvailableProviderLimit rejects a blocked account or any exhausted window', () => {
  expect(hasAvailableProviderLimit({
    credentialId: 1, allowed: false, limits: [],
  })).toBe(false);
  expect(hasAvailableProviderLimit({
    credentialId: 2, allowed: true, limits: [
      { windowId: '5h', label: '5 hours', usedFraction: 1, remainingFraction: 0, status: 'exhausted' },
      { windowId: '7d', label: '7 days', usedFraction: 0.2, remainingFraction: 0.8, status: 'ok' },
    ],
  })).toBe(false);
  expect(hasAvailableProviderLimit({
    credentialId: 3, allowed: true, limits: [
      { windowId: '5h', label: '5 hours', usedFraction: 0, remainingFraction: 1, status: 'ok' },
    ],
  })).toBe(true);
});


const cliDocument = {
  generatedAt: 1797085072245,
  reports: [
    {
      provider: 'openai-codex',
      fetchedAt: 1797084836663,
      limits: [
        {
          id: 'openai-codex:primary',
          label: '5 hours',
          scope: { provider: 'openai-codex', windowId: '5h', shared: true },
          window: { id: '5h', label: '5 hours', durationMs: 18000000, resetsAt: 1797096004000 },
          amount: { used: 100, limit: 100, remaining: 0, usedFraction: 1, remainingFraction: 0, unit: 'percent' },
          status: 'exhausted',
        },
        {
          id: 'openai-codex:secondary',
          label: '7 days',
          scope: { provider: 'openai-codex', windowId: '7d', shared: true },
          window: { id: '7d', label: '7 days', durationMs: 604800000, resetsAt: 1797664783000 },
          amount: { used: 31, limit: 100, remaining: 69, usedFraction: 0.31, remainingFraction: 0.69, unit: 'percent' },
          status: 'ok',
        },
      ],
      resetCredits: { availableCount: 0 },
      metadata: {
        planType: 'team',
        allowed: false,
        limitReached: true,
        email: 'team@example.invalid',
        accountId: '00000000-0000-4000-8000-000000000001',
        orgId: '00000000-0000-4000-8000-000000000002',
        orgName: 'team',
        credentialId: 1,
      },
    },
    {
      provider: 'openai-codex',
      fetchedAt: 1797085010037,
      limits: [
        {
          id: 'openai-codex:primary',
          label: '5 hours',
          scope: { windowId: '5h' },
          window: { id: '5h', label: '5 hours', resetsAt: 1797095000000 },
          amount: { usedFraction: 0, remainingFraction: 1 },
          status: 'ok',
        },
      ],
      metadata: { planType: 'plus', email: 'plus@example.invalid', credentialId: 3 },
    },
  ],
};

test('mapUsageReports keeps windows, identities and reset moments', () => {
  const usage = mapUsageReports('openai-codex', cliDocument);
  expect(usage.provider).toBe('openai-codex');
  expect(usage.generatedAt).toBe(1797085072245);
  expect(usage.accounts).toHaveLength(2);
  const [team, plus] = usage.accounts;
  expect(team.credentialId).toBe(1);
  expect(team.email).toBe('team@example.invalid');
  expect(team.planType).toBe('team');
  expect(team.allowed).toBe(false);
  expect(team.limitReached).toBe(true);
  expect(team.resetCredits).toBe(0);
  expect(team.fetchedAt).toBe(1797084836663);
  expect(team.limits).toEqual([
    { windowId: '5h', label: '5 hours', usedFraction: 1, remainingFraction: 0, resetsAt: 1797096004000, status: 'exhausted' },
    { windowId: '7d', label: '7 days', usedFraction: 0.31, remainingFraction: 0.69, resetsAt: 1797664783000, status: 'ok' },
  ]);
  expect(plus.credentialId).toBe(3);
  expect(plus.limits).toHaveLength(1);
  expect(plus.limits[0].remainingFraction).toBe(1);
});

test('mapUsageReports rejects documents without a reports array', () => {
  expect(() => mapUsageReports('openai-codex', { generatedAt: 1 })).toThrow('нет отчётов');
  expect(() => mapUsageReports('openai-codex', 'не json')).toThrow('Некорректный ответ');
});

test('providerUsage validates the provider and profile before running the CLI', async () => {
  let runs = 0;
  const run = async (): Promise<ProviderUsage> => { runs += 1; return { provider: 'x', generatedAt: 0, accounts: [] }; };
  await expect(providerUsage('Bad Provider', undefined, false, run)).rejects.toThrow('Неизвестный провайдер');
  await expect(providerUsage('openai-codex', '../work', false, run)).rejects.toThrow('Недопустимое имя профиля');
  expect(runs).toBe(0);
});

test('mapUsageReports maps accountsWithoutUsage into rejectedAccounts', () => {
  const usage = mapUsageReports('openai-codex', {
    generatedAt: 1,
    reports: [],
    accountsWithoutUsage: [
      { provider: 'openai-codex', type: 'oauth', email: 'rejected@x.y', accountId: 'acc-1', usageAuthRejected: 401 },
      { provider: 'openai-codex', type: 'oauth', email: 'quiet@x.y' },
      { provider: 'openai-codex', type: 'oauth' },
    ],
  });
  expect(usage.rejectedAccounts).toEqual([
    { email: 'rejected@x.y', accountId: 'acc-1', usageAuthRejected: 401 },
    { email: 'quiet@x.y' },
  ]);
});

test('readDeadAccounts lists disabled rows per provider and parses identity keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-usage-'));
  try {
    const dbPath = join(dir, 'agent.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, salt TEXT, disabled_cause TEXT, identity_key TEXT, created_at INTEGER, updated_at INTEGER)');
    const insert = db.prepare('INSERT INTO auth_credentials (id, provider, credential_type, data, disabled_cause, identity_key, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    insert.run(1, 'openai-codex', 'oauth', 'x', null, 'email:live@x.y|org:aaa', 1000);
    insert.run(2, 'openai-codex', 'oauth', 'x', 'oauth refresh failed: 401 {"code":"refresh_token_invalidated"}', 'email:dead@x.y|org:bbb', 2000);
    insert.run(3, 'anthropic', 'oauth', 'x', 'other cause', 'email:other@x.y|org:ccc', 3000);
    insert.finalize();
    db.close();
    expect(readDeadAccounts('openai-codex', undefined, dbPath)).toEqual([{
      credentialId: 2,
      email: 'dead@x.y',
      accountId: 'bbb',
      disabledCause: 'oauth refresh failed: 401 {"code":"refresh_token_invalidated"}',
      disabledAt: 2000000,
    }]);
    expect(listOauthProviders(dbPath)).toEqual(['openai-codex', 'anthropic']);
    expect(readDeadAccounts('openai-codex', undefined, join(dir, 'missing.db'))).toEqual([]);
    expect(listOauthProviders(join(dir, 'missing.db'))).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('providerUsage caches per provider and profile; refresh bypasses the cache', async () => {
  let runs = 0;
  const run = async (provider: string): Promise<ProviderUsage> => ({ provider, generatedAt: ++runs, accounts: [] });
  const defaultUsage = await providerUsage('cache-test', 'default', false, run);
  expect(await providerUsage('cache-test', 'default', false, run)).toBe(defaultUsage);
  const updated = await providerUsage('cache-test', 'default', true, run);
  expect(updated.generatedAt).toBeGreaterThan(defaultUsage.generatedAt);
  const workUsage = await providerUsage('cache-test', 'work', false, run);
  expect(workUsage.generatedAt).toBeGreaterThan(updated.generatedAt);
  expect(await providerUsage('cache-test', 'work', false, run)).toBe(workUsage);
  expect(await providerUsage('cache-test', 'default', false, run)).toBe(updated);
});

test('a refresh reads after an in-flight usage probe instead of returning or caching the older report', async () => {
  const previous = Promise.withResolvers<ProviderUsage>();
  const firstUsage = { provider: 'usage-race', generatedAt: 10, accounts: [] };
  const lastUsage = { ...firstUsage, generatedAt: 20 };
  let report = firstUsage;
  const run = () => previous.promise;
  const first = providerUsage('usage-race', 'default', false, run);
  const refresh = providerUsage('usage-race', 'default', true, async () => report);
  const afterRefresh = providerUsage('usage-race', 'default', false, run);
  report = lastUsage;
  previous.resolve(firstUsage);
  expect(await first).toEqual(firstUsage);
  expect(await refresh).toEqual(lastUsage);
  expect(await afterRefresh).toEqual(lastUsage);
  expect(await providerUsage('usage-race', 'default', false, run)).toEqual(lastUsage);
});

test('agentDbPath follows the inherited and explicit profile roots', () => {
  const variables = {
    OMP_PROFILE: 'usage-inherited',
    PI_PROFILE: 'usage-other',
    PI_CONFIG_DIR: 'relay-usage-config',
    PI_CODING_AGENT_DIR: join(tmpdir(), 'relay-usage-custom-agent'),
  };
  const previous = Object.entries(variables).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, variables);
  try {
    expect(agentDbPath()).toBe(join(homedir(), variables.PI_CONFIG_DIR, 'profiles', variables.OMP_PROFILE, 'agent', 'agent.db'));
    expect(agentDbPath('default')).toBe(join(variables.PI_CODING_AGENT_DIR, 'agent.db'));
    expect(agentDbPath('named')).toBe(join(homedir(), variables.PI_CONFIG_DIR, 'profiles', 'named', 'agent', 'agent.db'));
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
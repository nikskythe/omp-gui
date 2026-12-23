import { expect, test } from 'bun:test';
import type { ProviderUsage, ProviderUsageLimit } from '../../server/types';
import { bestAccountUsage, createProviderUsageStore, readCodexUsage } from './components/UsageIndicator';

test('observing usage renews an expired report once for both consumers and stops after the last closes', async () => {
  let now = 0;
  let revision = 0;
  const timers = new Map<() => void, number>();
  const usage = createProviderUsageStore(
    async (provider) => ({ provider, generatedAt: ++revision, accounts: [] }),
    () => now,
    (callback, delay) => {
      timers.set(callback, now + delay);
      return () => { timers.delete(callback); };
    },
  );
  function advance(ms: number) {
    now += ms;
    for (const [fire, at] of timers) {
      if (at > now) continue;
      timers.delete(fire);
      fire();
    }
  }
  const chip = usage('codex', 'test');
  const dialog = usage('codex', 'test');
  const chipReports: number[] = [];
  const dialogReports: number[] = [];
  const closeChip = chip.subscribe(() => {
    const { entry, loading } = chip.getSnapshot();
    if (!loading && entry?.usage) chipReports.push(entry.usage.generatedAt);
  });
  const closeDialog = dialog.subscribe(() => {
    const { entry, loading } = dialog.getSnapshot();
    if (!loading && entry?.usage) dialogReports.push(entry.usage.generatedAt);
  });
  await Promise.resolve();
  advance(59_999);
  await Promise.resolve();
  expect(chipReports).toEqual([1]);
  expect(dialogReports).toEqual([1]);
  advance(1);
  expect(dialog.getSnapshot()).toMatchObject({ loading: true, entry: { usage: { generatedAt: 1 } } });
  await Promise.resolve();
  expect(chipReports).toEqual([1, 2]);
  expect(dialogReports).toEqual([1, 2]);
  closeDialog();
  advance(60_000);
  await Promise.resolve();
  expect(chipReports).toEqual([1, 2, 3]);
  expect(dialogReports).toEqual([1, 2]);
  closeChip();
  advance(60_000);
  await Promise.resolve();
  expect(chip.getSnapshot()).toMatchObject({ loading: false, entry: { usage: { generatedAt: 3 } } });
});

test('a refresh for a mutated account replaces an older in-flight report for every consumer', async () => {
  const earlier = Promise.withResolvers<ProviderUsage>();
  const latest = Promise.withResolvers<ProviderUsage>();
  const usage = createProviderUsageStore((_provider, _profile, refresh) => refresh ? latest.promise : earlier.promise);
  const chip = usage('codex', 'test');
  const dialog = usage('codex', 'test');
  const close = chip.subscribe(() => {});
  try {
    const newReport = { provider: 'codex', generatedAt: 2, accounts: [] };
    const refresh = dialog.afterAccountChange();
    latest.resolve(newReport);
    await refresh;
    earlier.resolve({ ...newReport, generatedAt: 1, accounts: [{ credentialId: 7, limits: [] }] });
    await earlier.promise;
    expect(chip.getSnapshot()).toEqual({ loading: false, entry: { usage: newReport } });
    expect(dialog.getSnapshot()).toEqual({ loading: false, entry: { usage: newReport } });
  } finally {
    close();
  }
});

test('all-profile usage keeps every account, isolates errors and reuses open reports', async () => {
  const calls: string[] = [];
  const usage = createProviderUsageStore(async (provider, profile) => {
    calls.push(profile!);
    if (profile === 'offline') throw new Error('offline');
    return { provider, generatedAt: 1, accounts: [1, 2].map(credentialId => ({ credentialId, limits: [] })) };
  });
  const result = new Map<string, number | string>();
  const load = (refresh: boolean) => readCodexUsage(['default', 'offline', 'work', 'work'], refresh, new AbortController().signal,
    (name, entry) => result.set(name, entry.error ?? entry.usage!.accounts.length), usage);
  await load(false);
  await load(false);
  expect(result).toEqual(new Map<string, number | string>([['default', 2], ['offline', 'offline'], ['work', 2]]));
  expect(calls).toEqual(['default', 'offline', 'work']);
  await load(true);
  expect(calls.filter(name => name === 'work')).toHaveLength(2);
});

test('closing the limits dropdown stops queued profiles without interrupting shared probes', async () => {
  const abort = new AbortController();
  const calls: string[] = [];
  const usage = createProviderUsageStore(async (provider, profile) => {
    calls.push(profile!);
    return { provider, generatedAt: 1, accounts: [] };
  });
  const received: string[] = [];
  const pending = readCodexUsage(['a', 'b', 'c', 'd'], false, abort.signal, name => received.push(name), usage);
  abort.abort();
  await pending;
  expect(calls).toEqual(['a', 'b']);
  expect(received).toEqual([]);
  expect(usage('openai-codex', 'a').getSnapshot().entry?.usage?.generatedAt).toBe(1);
});

test('the chip ranks only usable accounts by their tightest reported window', () => {
  const window = (windowId: string, remainingFraction: number, status = 'ok'): ProviderUsageLimit => ({
    windowId, label: windowId, remainingFraction, usedFraction: 1 - remainingFraction, status,
  });
  const selected = bestAccountUsage([
    { credentialId: 1, limits: [window('5h', 1), window('7d', 1, 'exhausted')] },
    { credentialId: 2, allowed: false, limits: [window('5h', 1)] },
    { credentialId: 3, limitReached: true, limits: [window('5h', 1)] },
    { credentialId: 4, limits: [window('5h', 0.9), window('7d', 0.4)] },
    { credentialId: 5, limits: [window('5h', 0.8), window('7d', 0.6)] },
  ]);
  expect(selected).toMatchObject({
    account: { credentialId: 5 }, limit: { windowId: '7d', remainingFraction: 0.6 }, unavailable: false,
  });
  expect(bestAccountUsage([{ credentialId: 2, allowed: false, limits: [window('5h', 1)] }])).toMatchObject({ unavailable: true });
});


test('manual mode never probes on subscribe, TTL expiry or panel reopen, even with multiple listeners', async () => {
  let now = 100;
  const calls: string[] = [];
  const provider = 'openai-codex';
  const resource = createProviderUsageStore(async (provider, profile, force) => {
    calls.push(`${profile}:${force}`);
    return { provider, generatedAt: now, accounts: [{ credentialId: 12, limits: [] }] };
  }, () => now, () => { throw new Error('manual mode must not schedule a reload'); }, { manual: true });
  const chip = resource(provider, 'work');
  const close = chip.subscribe(() => {});
  expect(await chip.read(false)).toEqual({});
  expect(calls).toEqual([]);
  const [first, second] = await Promise.all([chip.read(true), chip.read(true)]);
  expect(first).toMatchObject({ usage: { provider, generatedAt: now }, checkedAt: now });
  expect(second).toEqual(first);
  now += 900_000;
  close();
  const reopen = resource(provider, 'work').subscribe(() => {});
  expect(await chip.read(false)).toEqual(first);
  expect(await resource(provider, 'default').read(false)).toEqual({});
  expect(await resource(provider).read(false)).toEqual({});
  expect(calls).toEqual(['work:true']);
  reopen();
});

test('manual mode shows previous limits while refreshing, retains on failure, accepts an authoritative empty report', async () => {
  let revision = 0;
  const store = createProviderUsageStore(async (provider) => {
    if (++revision === 2) throw new Error('network');
    return { provider, generatedAt: revision, accounts: revision < 3 ? [{ credentialId: 4, limits: [] }] : [] };
  }, () => revision, undefined, { manual: true });
  const resource = store('openai-codex', 'default');
  const first = await resource.read(true);
  const failed = resource.read(true);
  expect(resource.getSnapshot()).toEqual({ entry: first, loading: true });
  expect(await failed).toEqual({ ...first, error: 'network' });
  expect(await resource.read(false)).toEqual({ ...first, error: 'network' });
  expect(await resource.read(true)).toEqual({ usage: { provider: 'openai-codex', generatedAt: 3, accounts: [] }, checkedAt: 3 });
});

test('account changes in manual mode drop old replies and never request an automatic refresh', async () => {
  const pending = Promise.withResolvers<ProviderUsage>();
  let calls = 0;
  const resource = createProviderUsageStore(() => { calls++; return pending.promise; }, Date.now, undefined, { manual: true })('codex', 'a');
  const reading = resource.read(true);
  resource.afterAccountChange();
  pending.resolve({ provider: 'codex', generatedAt: 10, accounts: [{ credentialId: 12, limits: [] }] });
  expect(await reading).toEqual({});
  expect(resource.getSnapshot()).toEqual({ loading: false });
  expect(calls).toBe(1);
});

test('a temporary automatic probe failure does not erase the last report and the next probe recovers', async () => {
  let now = 100;
  const resource = createProviderUsageStore(async (provider) => {
    if (now === 60_100) throw new Error('offline');
    return { provider, generatedAt: now, accounts: [{ credentialId: 4, limits: [] }] };
  }, () => now)('codex');
  const first = await resource.read(false);
  now += 60_000;
  expect(await resource.read(false)).toEqual({ ...first, error: 'offline' });
  now += 60_000;
  expect(await resource.read(false)).toEqual({ usage: { ...first.usage!, generatedAt: now } });
});

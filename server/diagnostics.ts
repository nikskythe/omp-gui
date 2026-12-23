import { ompFeature } from './omp-feature';
import { resolveLaunch } from './omp-process';

interface Dashboard {
  port: number;
  stop(): void;
}

let dashboard: Promise<Dashboard> | undefined;

export async function openStats(args: string) {
  // The dashboard exposes local session data; never bind it to a network interface.
  const match = /^(?:(?:--port(?:=|\s+)|-p\s+)(\d+))?$/.exec(args);
  const port = Number(match?.[1] ?? 0);
  if (!match || port > 65_535) throw new Error('Использование: /stats [--port <0–65535>]. Панель доступна только локально.');
  if (!dashboard) {
    const [, cli] = resolveLaunch();
    const stats = ompFeature(cli, 'команду /stats').external<{
      startServer(port: number, hostname: string): Promise<Dashboard>;
    }>('@oh-my-pi/omp-stats', 'startServer');
    dashboard = stats.then(module => module.startServer(port, '127.0.0.1')).catch(error => {
      dashboard = undefined;
      throw error;
    });
  }
  const active = await dashboard;
  return { url: `http://127.0.0.1:${active.port}`, reusedAddress: port !== 0 && port !== active.port };
}

export async function closeStats() {
  (await dashboard?.catch(() => undefined))?.stop();
  dashboard = undefined;
}

export async function perfReport(args: string, cwd: string) {
  const [, cli] = resolveLaunch();
  const { internal: load } = ompFeature(cli, 'команду /perf');
  const perf = await load<{
    parsePerfReportDays(args: string): number | undefined;
    readPerfReport(days: number): Promise<unknown>;
    renderPerfReportMarkdown(report: unknown, enabled: boolean): string;
  }>('src/perf/report.ts', 'parsePerfReportDays', 'readPerfReport', 'renderPerfReportMarkdown');
  const days = perf.parsePerfReportDays(args);
  if (days === undefined) throw new Error('Использование: /perf [дни], от 1 до 30.');
  const [report, { Settings }, { cfgDevPerfSampling }] = await Promise.all([
    perf.readPerfReport(days),
    load<{ Settings: { loadIsolated(input: { cwd: string }): Promise<unknown> } }>('src/config/settings.ts', 'Settings.loadIsolated'),
    load<{ cfgDevPerfSampling: { get(settings: unknown): boolean } }>('src/perf/settings.ts', 'cfgDevPerfSampling.get'),
  ]);
  return { markdown: perf.renderPerfReportMarkdown(report, cfgDevPerfSampling.get(await Settings.loadIsolated({ cwd }))) };
}

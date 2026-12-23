import { join } from 'node:path';

export type Resource = { rss: number; cpuMs: number };
export type ResourceSample = { at: number; chats: Record<string, Resource> };

// Only the server supplies IDs from its live chat subprocesses. No process enumeration, CLI arguments or profiles.
export async function workingSets(pids: number[]) {
  const ids = [...new Set(pids.filter(n => Number.isSafeInteger(n) && n > 0))];
  const values = new Map<number,Resource>();
  if (!ids.length) return values;
  if (process.platform !== 'win32') throw new Error('Замер рабочих наборов доступен в Windows.');
  const system = process.env.SystemRoot || 'C:\\Windows';
  const exe = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `foreach ($n in @(${ids.join(',')})) {
    try {
      $p=[Diagnostics.Process]::GetProcessById($n)
      $ms=[long]$p.TotalProcessorTime.TotalMilliseconds
      $bytes=[long]$p.WorkingSet64
      Write-Output "$n $bytes $ms"
    } catch { continue } finally { if ($p) { $p.Dispose(); $p=$null } }
  }`;
  const proc = Bun.spawn([exe,'-NoLogo','-NoProfile','-NonInteractive','-Command',script], {
    windowsHide:true, cwd:system, stdin:'ignore', stdout:'pipe', stderr:'ignore',
    env:{SystemRoot:system, windir:system, TEMP:process.env.TEMP, TMP:process.env.TMP},
  });
  const timer = setTimeout(()=>{ if (proc.exitCode === null) proc.kill(); },5000);
  try {
    const [exit,text] = await Promise.all([proc.exited,new Response(proc.stdout).text()]);
    if (exit !== 0) throw new Error('Замер недоступен.');
    for (const line of text.trim().split(/\r?\n/)) {
      const [pid,rss,cpuMs] = line.split(' ').map(Number);
      if (ids.includes(pid) && Number.isFinite(rss) && rss > 0 && Number.isFinite(cpuMs) && cpuMs>=0) values.set(pid,{rss,cpuMs});
    }
    return values;
  } finally { clearTimeout(timer); }
}

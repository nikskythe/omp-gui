export interface GitChange {
  file: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflict: boolean;
}

/** git status --porcelain=v2 --no-renames -z. Paths are literal, including whitespace. */
export function gitChanges(status: string): GitChange[] {
  const changes: GitChange[] = [];
  for (const record of status.split('\0')) {
    if (record.startsWith('? ')) {
      changes.push({ file: record.slice(2), staged: false, unstaged: true, untracked: true, conflict: false });
      continue;
    }
    const conflict = record.startsWith('u ');
    // Ordinary: sub, mH, mI, mW, hH, hI. Unmerged: sub, m1, m2, m3, mW, h1, h2, h3.
    const match = (conflict ? /^u (\S)(\S)(?: [^ ]+){8} ([\s\S]+)$/ : /^1 (\S)(\S)(?: [^ ]+){6} ([\s\S]+)$/).exec(record);
    if (match) changes.push({ file: match[3], staged: !conflict && match[1] !== '.', unstaged: conflict || match[2] !== '.', untracked: false, conflict });
  }
  return changes;
}

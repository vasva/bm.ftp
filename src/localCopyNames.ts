import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as posix from 'node:path/posix';

export interface LocalCopyName { relativePath: string; kind: 'file' | 'directory'; }

// Probe the destination volume itself: platform defaults do not describe mounted volumes.
export async function planLocalCopyNames(root: string, items: LocalCopyName[], onItem?: (item: LocalCopyName, completed: number) => void, check?: () => void): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  let completed = 0;
  const groups = new Map<string, LocalCopyName[]>();
  for (const item of items) {
    check?.();
    const parent = posix.dirname(item.relativePath);
    const group = groups.get(parent) ?? [];
    group.push(item);
    groups.set(parent, group);
  }
  const parents = [...groups.keys()].sort((a, b) => (a === '.' ? 0 : a.split('/').length) - (b === '.' ? 0 : b.split('/').length) || a.localeCompare(b));
  for (const parent of parents) {
    check?.();
    const mappedParent = parent === '.' ? '' : result.get(parent);
    if (mappedParent === undefined) throw new Error(`Missing parent folder for '${parent}'.`);
    const targetParent = path.join(root, ...mappedParent.split('/'));
    let probeParent = targetParent;
    let existing: string[] = [];
    try {
      if (mappedParent && (await fs.lstat(targetParent)).isSymbolicLink()) throw new Error(`The local destination '${mappedParent}' is a symbolic link.`);
      existing = await fs.readdir(targetParent);
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      while (true) {
        probeParent = path.dirname(probeParent);
        try { if ((await fs.stat(probeParent)).isDirectory()) break; }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      }
    }
    const probe = await fs.mkdtemp(path.join(probeParent, '.bmftp-names-'));
    try {
      const used = path.join(probe, 'used');
      const reserved = path.join(probe, 'reserved');
      await fs.mkdir(used);
      await fs.mkdir(reserved);
      const reserve = async (dir: string, name: string): Promise<boolean> => {
        check?.();
        try { const handle = await fs.open(path.join(dir, name), 'wx'); await handle.close(); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
      };
      for (const name of existing) { await reserve(used, name); await reserve(reserved, name); }
      const group = groups.get(parent)!.slice().sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
      for (const item of group) await reserve(reserved, posix.basename(item.relativePath));
      for (const item of group) {
        const name = posix.basename(item.relativePath);
        let mapped = name;
        if (!existing.includes(name) && !(await reserve(used, name))) {
          const ext = posix.extname(name);
          const stem = name.slice(0, name.length - ext.length);
          let number = 1;
          do { mapped = `${stem} (${number++})${ext}`; } while (!(await reserve(reserved, mapped)));
          await reserve(used, mapped);
        }
        result.set(item.relativePath, mappedParent ? `${mappedParent}/${mapped}` : mapped);
        onItem?.(item, ++completed);
      }
    } finally { await fs.rm(probe, { recursive: true, force: true }); }
  }
  return result;
}

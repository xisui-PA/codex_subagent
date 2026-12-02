import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { editorReason, type PublicationChange } from './integration-publication';
import type { OpenDocument } from './snapshot-content';

/** Advisory only: apply always repeats its journaled, identity-pinned checks. */
export async function publicationApplicability(
  root: string,
  plan: { changes: PublicationChange[]; directories: { path: string }[]; conflicts: { path: string; reason: string }[] },
  documents: readonly OpenDocument[] | undefined,
  guard: () => void
) {
  const conflicts = [...plan.conflicts];
  const directories = new Set(plan.directories.map(entry => entry.path));
  if (documents === undefined) {
    conflicts.push({ path: '.', reason: 'Editor inventory is unavailable. Reopen the owning VS Code window before publication.' });
  }
  for (const row of [...plan.directories.map(entry => ({ ...entry, before: null })), ...plan.changes]) {
    guard();
    const segments = row.path.split('/');
    const target = path.join(root, ...segments);
    const editor = await editorReason(documents ?? [], target);
    if (editor) {
      conflicts.push({ path: row.path, reason: editor }); continue;
    }
    let unsafe = false;
    for (let depth = 1; depth < segments.length; depth++) {
      const key = segments.slice(0, depth).join('/');
      const ancestor = await fs.lstat(path.join(root, ...segments.slice(0, depth))).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return undefined;
        }
        throw error;
      });
      if ((!ancestor && !directories.has(key)) || ancestor?.isSymbolicLink() || (ancestor && !ancestor.isDirectory())) {
        conflicts.push({ path: row.path, reason: 'A parent path is unavailable or unsafe. Recapture and rebase against the current workspace.' });
        unsafe = true; break;
      }
    }
    if (unsafe) {
      continue;
    }
    const stat = await fs.lstat(target).catch(error => {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        return undefined;
      }
      throw error;
    });
    const matches = row.before === null ? stat === undefined
      : stat?.isFile() && !stat.isSymbolicLink() && stat.size === row.before.size
        && createHash('sha256').update(await fs.readFile(target)).digest('hex') === row.before.hash;
    if (!matches) {
      conflicts.push({ path: row.path, reason: 'Live bytes differ from the captured base. Save the exact captured editor text and close its editor, or recapture and rebase to preserve newer workspace changes.' });
    }
  }
  guard();
  return {
    advisory: true, canApply: conflicts.length === 0, checkedAt: new Date().toISOString(),
    checkedPaths: plan.changes.length + plan.directories.length,
    conflictCount: conflicts.length,
    conflicts: conflicts.slice(0, 20).map(entry => ({ path: entry.path.slice(0, 1000), reason: entry.reason.slice(0, 1000) })),
    truncated: conflicts.length > 20,
    guidance: 'Resolve these prerequisites before validation. Apply rechecks live bytes and every open editor; saving alone does not close an editor.'
  };
}

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Build once at worker startup, before opening sockets. No shared binary cache.
export function loadPriority() {
  if (process.platform !== 'darwin') return;
  let dir;
  try {
    dir = mkdtempSync(join(tmpdir(), 'raillab-'));
    const addon = join(dir, 'priority.node');
    execFileSync('/usr/bin/clang', ['-bundle', '-fobjc-arc', '-undefined', 'dynamic_lookup',
      '-framework', 'Foundation', '-I', join(dirname(process.execPath), '../include/node'),
      fileURLToPath(new URL('./hil-priority.m', import.meta.url)), '-o', addon],
      {timeout: 15000, stdio:'pipe'});
    return createRequire(import.meta.url)(addon);
  } catch (error) {
    console.warn('macOS HIL 优先调度不可用，保留独立线程及原看门狗', error.message);
  } finally {
    if (dir) rmSync(dir, {recursive:true, force:true});
  }
}

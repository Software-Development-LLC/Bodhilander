import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** A real gh in a temp `bin` that is the whole PATH; BODHI_GH is unset until cleanup. */
export function ghOnPath(): { appRoot: string; bin: string; gh: string; pathEnv: string; cleanup: () => void } {
  const configured = process.env.BODHI_GH;
  delete process.env.BODHI_GH;
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-on-path-'));
  const bin = path.join(appRoot, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\n', { mode: 0o755 });
  return {
    appRoot,
    bin,
    gh: path.join(bin, 'gh'),
    pathEnv: bin,
    cleanup: () => {
      fs.rmSync(appRoot, { recursive: true, force: true });
      if (configured !== undefined) process.env.BODHI_GH = configured;
    },
  };
}

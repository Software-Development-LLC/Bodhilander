'use strict';
// The run's gh, in node: argv to the gateway socket with the run token, the answer back as gh's own.
// With --git first it is the run's git push, fetch or pull, and `then` is local git the gateway asks for.
// A push leaves a bundle of its one ref in the drop folder; the gateway never reads the clone.
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');

const realGit = process.env.CREW_REAL_GIT || '/usr/bin/git';

function pushedRef(args) {
  const named = args.filter((a) => !a.startsWith('-'));
  if (named.length !== 2) return null;
  const src = named[1].split(':')[0];
  if (src === '' || src.startsWith('+')) return null;
  return src === 'HEAD' ? 'HEAD' : `refs/heads/${src}`;
}

// A sandbox that denies reads in the drop folder can refuse the removal; a leftover never fails the push.
function forget(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {}
}

// Only what the mirror lacks goes in; a branch already there carries just its tip.
function bundle(ref, excluding) {
  const name = `${crypto.randomBytes(16).toString('hex')}.bundle`;
  const file = path.join(process.env.CREW_GIT_DROP, name);
  const c = fs.constants;
  const fd = fs.openSync(file, c.O_WRONLY | c.O_CREAT | c.O_EXCL | c.O_NOFOLLOW, 0o600);
  const made = spawnSync(realGit, ['bundle', 'create', '--quiet', '-', ref, '--not', ...excluding], { stdio: ['ignore', fd, 'pipe'] });
  fs.closeSync(fd);
  if (made.status === 0) return { name, file };
  forget(file);
  return null;
}

function pushBundle(args) {
  const ref = pushedRef(args);
  if (!ref || !process.env.CREW_GIT_DROP) return null;
  try {
    return bundle(ref, ['--remotes=origin']) || bundle(ref, [`${ref}^@`]);
  } catch {
    return null;
  }
}

const socketPath = process.env.CREW_GH_SOCKET;
const token = process.env.CREW_GH_TOKEN;
if (!socketPath || !token) {
  fs.writeSync(2, 'gh: this Crew run has no GitHub gateway\n');
  process.exit(1);
}
const conn = net.createConnection(socketPath);
let buffered = '';
conn.setEncoding('utf8');
const argv = process.argv.slice(2);
const dropped = argv[0] === '--git' && argv[1] === 'push' ? pushBundle(argv.slice(2)) : null;
const MAX_INPUT = 65536;
// A pipe can be non-blocking and still empty when the shim starts, so EAGAIN waits rather than ends the body.
function readStdin() {
  const buf = Buffer.alloc(MAX_INPUT);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let size = 0;
  while (size < MAX_INPUT) {
    let n;
    try {
      n = fs.readSync(0, buf, size, MAX_INPUT - size, null);
    } catch (err) {
      if (err.code === 'EAGAIN') {
        Atomics.wait(pause, 0, 0, 10);
        continue;
      }
      if (err.code === 'EOF') break;
      throw err;
    }
    if (n === 0) break;
    size += n;
  }
  return buf.subarray(0, size).toString('utf8');
}
// `--input -` is the one stdin gh reads for a run; the gateway decides whether the body is allowed.
function stdinInput(args) {
  const i = args.indexOf('--input');
  if (require('tty').isatty(0) || (!(i >= 0 && args[i + 1] === '-') && !args.includes('--input=-'))) return {};
  try {
    return { input: readStdin() };
  } catch (err) {
    fs.writeSync(2, `gh: could not read --input - from stdin${err && err.code ? ` (${err.code})` : ''}\n`);
    process.exit(1);
  }
}
const request = argv[0] === '--git' ? { token, git: argv.slice(1), cwd: process.cwd(), ...(dropped ? { bundle: dropped.name } : {}) } : { token, args: argv, ...stdinInput(argv) };
const discard = () => dropped && forget(dropped.file);
process.on('exit', discard);
conn.on('connect', () => conn.write(`${JSON.stringify(request)}\n`));
conn.on('data', (chunk) => { buffered += chunk; });
conn.on('end', () => {
  let answer;
  try {
    answer = JSON.parse(buffered);
  } catch {
    fs.writeSync(2, 'gh: the GitHub gateway gave no answer\n');
    process.exit(1);
  }
  process.stdout.write(answer.stdout || '');
  process.stderr.write(answer.stderr || '');
  process.exitCode = typeof answer.code === 'number' ? answer.code : 1;
  if (process.exitCode === 0 && Array.isArray(answer.then)) {
    const ran = spawnSync(realGit, answer.then.map(String), { stdio: 'inherit' });
    process.exitCode = typeof ran.status === 'number' ? ran.status : 1;
  }
});
conn.on('error', (err) => {
  fs.writeSync(2, `gh: the GitHub gateway is not answering${err && err.code ? ` (${err.code})` : ''}\n`);
  process.exit(1);
});

'use strict';
// The run's gh, in node: argv to the gateway socket with the run token, the answer back as gh's own.
// With --git first it is the run's git push, fetch or pull, and `then` is local git the gateway asks for.
const net = require('net');
const { spawnSync } = require('child_process');

const socketPath = process.env.CREW_GH_SOCKET;
const token = process.env.CREW_GH_TOKEN;
if (!socketPath || !token) {
  process.stderr.write('gh: this Crew run has no GitHub gateway\n');
  process.exit(1);
}
const conn = net.createConnection(socketPath);
let buffered = '';
conn.setEncoding('utf8');
const argv = process.argv.slice(2);
const request = argv[0] === '--git' ? { token, git: argv.slice(1), cwd: process.cwd() } : { token, args: argv };
conn.on('connect', () => conn.write(`${JSON.stringify(request)}\n`));
conn.on('data', (chunk) => { buffered += chunk; });
conn.on('end', () => {
  let answer;
  try {
    answer = JSON.parse(buffered);
  } catch {
    process.stderr.write('gh: the GitHub gateway gave no answer\n');
    process.exit(1);
  }
  process.stdout.write(answer.stdout || '');
  process.stderr.write(answer.stderr || '');
  process.exitCode = typeof answer.code === 'number' ? answer.code : 1;
  if (process.exitCode === 0 && Array.isArray(answer.then)) {
    const ran = spawnSync(process.env.CREW_REAL_GIT || '/usr/bin/git', answer.then.map(String), { stdio: 'inherit' });
    process.exitCode = typeof ran.status === 'number' ? ran.status : 1;
  }
});
conn.on('error', () => {
  process.stderr.write('gh: the GitHub gateway is not answering\n');
  process.exit(1);
});

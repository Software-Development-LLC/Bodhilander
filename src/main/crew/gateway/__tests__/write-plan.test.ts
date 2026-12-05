import { describe, expect, test } from 'bun:test';
import { DISPATCH_REF_REFUSED, FILE_FLAG, HARD_LINE, planWrite } from '../write-plan';
import type { RepoScope } from '../argv';

const ONE: RepoScope = { repos: ['acme/app'], open: false };
const TWO: RepoScope = { repos: ['acme/app', 'acme/api'], open: false };
const OPEN: RepoScope = { repos: [], open: true };

const why = (argv: string[], scope: RepoScope = ONE): string | null => {
  const plan = planWrite(argv, scope);
  return plan.kind === 'refused' ? plan.why : null;
};

describe('planWrite allowlist', () => {
  test.each([
    [['issue', 'create', '--title', 't', '--body', 'b']],
    [['issue', 'comment', '7', '--body', 'b']],
    [['issue', 'edit', '7', '--add-label', 'bug']],
    [['issue', 'close', '7']],
    [['pr', 'create', '--head', 'feat/x', '--title', 't', '--body', 'b']],
    [['pr', 'comment', '7', '--body', 'b']],
    [['pr', 'review', '7', '--comment', '--body', 'b']],
    [['pr', 'review', '7', '--request-changes', '--body', 'b']],
    [['pr', 'ready', '7']],
    [['pr', 'create', '-d', '--head', 'feat/x', '--title', 't', '--body', 'b']],
  ])('%j is a write against the one repo', (argv) => {
    const plan = planWrite(argv, ONE);
    expect(plan).toMatchObject({ kind: 'write', repo: 'acme/app' });
    if (plan.kind === 'write') expect(plan.args.slice(-2)).toEqual(['-R', 'acme/app']);
  });

  test('a command outside the allowlist is refused by name', () => {
    expect(why(['release', 'create', 'v1'])).toBe('gh release create is not one of the GitHub writes a hire makes.');
    expect(why(['workflow', 'run', 'ci.yml'])).toBe('gh workflow run is not one of the GitHub writes a hire makes.');
  });
});

describe('planWrite hard lines', () => {
  test.each([
    [['pr', 'merge', '7']],
    [['pr', 'review', '7', '--approve']],
    [['pr', 'review', '7', '-a']],
    [['issue', 'delete', '7']],
    [['repo', 'edit', '--visibility', 'public']],
    [['repo', 'delete', 'acme/app']],
    [['secret', 'set', 'X']],
    [['ruleset', 'list']],
    [['variable', 'set', 'X']],
    [['label', 'delete', 'bug']],
    [['pr', 'close', '7', '--delete-branch']],
    [['pr', 'close', '7', '-d']],
    [['pr', 'edit', '7', '--auto']],
    [['api', '-X', 'PUT', 'repos/acme/app/pulls/7/merge']],
    [['api', '-X', 'DELETE', 'repos/acme/app/git/refs/heads/x']],
    [['api', '--method=PUT', 'repos/acme/app/branches/main/protection']],
  ])('%j is refused with the hard line', (argv) => {
    expect(why(argv)).toBe(HARD_LINE);
  });

  test('a review event other than COMMENT or REQUEST_CHANGES is refused', () => {
    expect(why(['api', 'repos/acme/app/pulls/7/reviews', '-f', 'event=APPROVE'])).toContain('never APPROVE');
    expect(why(['api', 'repos/acme/app/pulls/7/reviews', '-f', 'body=x'])).toContain('never APPROVE');
    expect(planWrite(['api', 'repos/acme/app/pulls/7/reviews', '-f', 'event=comment'], ONE)).toMatchObject({ kind: 'write', command: 'api POST pulls/N/reviews', pr: 7 });
  });

  test('a review needs --comment or --request-changes', () => {
    expect(why(['pr', 'review', '7', '--body', 'b'])).toBe('A hire reviews with --comment or --request-changes.');
  });

  test('a settings endpoint is outside the api allowlist', () => {
    expect(why(['api', '-X', 'PATCH', 'repos/acme/app'])).toContain('is not one of the GitHub writes');
    expect(why(['api', '-X', 'POST', 'repos/acme/app/hooks', '-f', 'name=web'])).toContain('is not one of the GitHub writes');
  });
});

describe('planWrite file and local flags', () => {
  test.each([
    [['issue', 'create', '--title', 't', '--body-file', '/etc/passwd']],
    [['issue', 'create', '--title', 't', '-F', 'notes.md']],
    [['pr', 'create', '--head', 'x', '--fill']],
    [['pr', 'create', '--head', 'x', '--title', 't', '--template', 'x.md']],
    [['issue', 'create', '--web']],
    [['issue', 'create', '--title', 't', '--editor']],
    [['api', 'repos/acme/app/issues', '--input', 'body.json']],
    [['api', 'repos/acme/app/issues', '-F', 'body=@/etc/passwd']],
  ])('%j is refused as a file flag', (argv) => {
    expect(why(argv)).toBe(FILE_FLAG);
  });

  test('a literal -f field on gh api is a write, not a file', () => {
    expect(planWrite(['api', 'repos/acme/app/issues/7/comments', '-f', 'body=@hi'], ONE)).toMatchObject({ kind: 'write', command: 'api POST issues/N/comments' });
  });

  test('pr create names exactly one plain --head', () => {
    expect(why(['pr', 'create', '--title', 't', '--body', 'b'])).toBe('Name the pushed branch with --head <branch>.');
    expect(why(['pr', 'create', '--head', 'fork:x', '--title', 't', '--body', 'b'])).toBe('Name the pushed branch with --head <branch>.');
    expect(why(['pr', 'create', '--head', 'x', '-H', 'y', '--title', 't', '--body', 'b'])).toBe('Name the pushed branch with --head <branch>.');
  });

  test('a link in the body or title is text the hire wrote, not a target', () => {
    expect(why(['pr', 'comment', '7', '--body', 'See https://github.com/acme/app/pull/3'])).toBeNull();
    expect(why(['issue', 'create', '-t', 'Crash at https://x.example', '-b', 'b'])).toBeNull();
    expect(why(['pr', 'comment', '7', '--body=see github.com/acme/app'])).toBeNull();
    expect(why(['pr', 'comment', '7', '-R', '--body', 'https://github.com/acme/app/pull/3'])).toBe('Name the issue or PR by number, not by URL.');
    expect(why(['pr', 'comment', '7', '--body', '--web'])).toBe(FILE_FLAG);
  });

  test('a URL target and another host are refused', () => {
    expect(why(['pr', 'comment', 'https://github.com/acme/app/pull/7', '--body', 'b'])).toBe('Name the issue or PR by number, not by URL.');
    expect(why(['issue', 'create', '--hostname', 'evil.example', '--title', 't'])).toBe('gh reaches github.com only.');
  });
});

describe('planWrite products scope', () => {
  test('a named repo outside the scope is refused, and -R must agree with an argument repo', () => {
    expect(why(['issue', 'create', '-R', 'other/repo', '--title', 't', '--body', 'b'])).toBe("other/repo is not one of this hire's repos.");
    expect(why(['issue', 'comment', 'acme/api#7', '-R', 'acme/app', '--body', 'b'], TWO)).toBe('acme/api is not the repo -R names.');
    expect(why(['issue', 'create', '--title', 't', '--body', 'b'], TWO)).toBe('Name the repo with -R: one of acme/app, acme/api.');
  });

  test('an open scope takes any org repo it names and nothing else', () => {
    expect(planWrite(['issue', 'create', '-R', 'Software-Development-LLC/bodhi-x', '--title', 't', '--body', 'b'], OPEN)).toMatchObject({ kind: 'write', repo: 'software-development-llc/bodhi-x' });
    expect(why(['issue', 'create', '-R', 'acme/app', '--title', 't', '--body', 'b'], OPEN)).toBe("acme/app is not one of this hire's repos.");
    expect(why(['issue', 'create', '--title', 't', '--body', 'b'], OPEN)).toBe('Name the repo with -R.');
  });
});

describe('role writes', () => {
  const roleWhy = (argv: string[], role: { approvesPrs?: boolean; deploys?: boolean }): string | null => {
    const plan = planWrite(argv, ONE, role);
    return plan.kind === 'refused' ? plan.why : null;
  };

  test('a role that approves PRs approves and requests changes, by CLI and by API', () => {
    expect(roleWhy(['pr', 'review', '5', '--approve'], { approvesPrs: true })).toBeNull();
    expect(roleWhy(['pr', 'review', '5', '-a'], { approvesPrs: true })).toBeNull();
    expect(roleWhy(['pr', 'review', '5', '--request-changes', '-b', 'x'], { approvesPrs: true })).toBeNull();
    expect(roleWhy(['api', 'repos/acme/app/pulls/5/reviews', '-f', 'event=APPROVE'], { approvesPrs: true })).toBeNull();
  });

  test('without it an approval is refused, and merge and delete stay refused for every role', () => {
    expect(roleWhy(['pr', 'review', '5', '--approve'], {})).toBe(HARD_LINE);
    expect(roleWhy(['api', 'repos/acme/app/pulls/5/reviews', '-f', 'event=APPROVE'], {})).toContain('never APPROVE');
    const all = { approvesPrs: true, deploys: true };
    expect(roleWhy(['pr', 'merge', '5'], all)).toBe(HARD_LINE);
    expect(roleWhy(['pr', 'close', '5', '--delete-branch'], all)).toBe(HARD_LINE);
    expect(roleWhy(['run', 'delete', '9'], all)).toBe(HARD_LINE);
    expect(roleWhy(['api', '-X', 'PUT', 'repos/acme/app/pulls/5/merge'], all)).toBe(HARD_LINE);
  });

  test('a role that deploys runs workflows and reruns runs on its repos only', () => {
    expect(roleWhy(['workflow', 'run', 'deploy.yml', '-R', 'acme/app'], { deploys: true })).toBeNull();
    expect(roleWhy(['run', 'rerun', '42', '-R', 'acme/app'], { deploys: true })).toBeNull();
    expect(roleWhy(['api', '-X', 'POST', 'repos/acme/app/actions/workflows/deploy.yml/dispatches', '-f', 'ref=main'], { deploys: true })).toBeNull();
    expect(roleWhy(['api', '-X', 'POST', 'repos/acme/app/actions/runs/42/rerun-failed-jobs'], { deploys: true })).toBeNull();
    expect(roleWhy(['workflow', 'run', 'deploy.yml', '-R', 'acme/other'], { deploys: true })).toContain('not one of');
    expect(roleWhy(['workflow', 'run', 'deploy.yml', '-R', 'acme/app'], {})).toContain('not one of the GitHub writes');
    expect(roleWhy(['run', 'rerun', '42', '-R', 'acme/app'], { approvesPrs: true })).toContain('not one of the GitHub writes');
  });

  test('a workflow starts on development or production outright, on another branch only if it is the default, never on a crew branch', () => {
    const d = { deploys: true };
    const plan = (argv: string[]) => planWrite(argv, ONE, d);
    for (const ref of ['development', 'production', 'refs/heads/production']) {
      expect(plan(['workflow', 'run', 'deploy.yml', '--ref', ref])).toMatchObject({ kind: 'write' });
      expect(plan(['workflow', 'run', 'deploy.yml', '--ref', ref])).not.toHaveProperty('defaultRef');
      expect(plan(['api', '-X', 'POST', 'repos/acme/app/actions/workflows/deploy.yml/dispatches', '-f', `ref=${ref}`])).not.toHaveProperty('defaultRef');
    }
    expect(plan(['workflow', 'run', 'deploy.yml'])).not.toHaveProperty('defaultRef');
    expect(plan(['workflow', 'run', 'deploy.yml', '-r', 'main'])).toMatchObject({ kind: 'write', defaultRef: 'main' });
    expect(plan(['api', '-X', 'POST', 'repos/acme/app/actions/workflows/deploy.yml/dispatches', '-f', 'ref=main'])).toMatchObject({ kind: 'write', defaultRef: 'main' });
    for (const ref of ['crew/ann/12-fix', 'refs/heads/crew/ann/x', 'refs/tags/v1', 'refs/pull/4/head']) {
      expect(roleWhy(['workflow', 'run', 'deploy.yml', '--ref', ref], d)).toBe(DISPATCH_REF_REFUSED);
      expect(roleWhy(['api', '-X', 'POST', 'repos/acme/app/actions/workflows/deploy.yml/dispatches', '-f', `ref=${ref}`], d)).toBe(DISPATCH_REF_REFUSED);
    }
    expect(roleWhy(['api', '-X', 'POST', 'repos/acme/app/actions/workflows/deploy.yml/dispatches'], d)).toContain('names one ref');
    expect(roleWhy(['workflow', 'run', 'deploy.yml', '--ref', 'development', '--ref', 'production'], d)).toBe('Name one --ref.');
    expect(plan(['run', 'rerun', '42'])).not.toHaveProperty('defaultRef');
  });

  test('runs, run logs and artifacts are never deleted, whatever the role', () => {
    const all = { approvesPrs: true, deploys: true };
    for (const tail of ['actions/runs/42', 'actions/runs/42/logs', 'actions/artifacts/7', 'actions/runs/42?x=1']) expect(roleWhy(['api', '-X', 'DELETE', `repos/acme/app/${tail}`], all)).toBe(HARD_LINE);
    expect(roleWhy(['run', 'delete', '42'], all)).toBe(HARD_LINE);
  });
});

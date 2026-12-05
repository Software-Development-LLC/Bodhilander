import { describe, expect, test } from 'bun:test';
import { DEPLOY_ONLY, DISPATCH_SHAPE, FILE_FLAG, HARD_LINE, ISSUES_ONLY, planWrite, type RoleWrites } from '../write-plan';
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
    expect(why(['workflow', 'enable', 'ci.yml'])).toBe('gh workflow enable is not one of the GitHub writes a hire makes.');
    expect(why(['workflow', 'run', 'ci.yml', '--ref', 'development'])).toBe(DEPLOY_ONLY);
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
  const roleWhy = (argv: string[], role: RoleWrites): string | null => {
    const plan = planWrite(argv, ONE, role);
    return plan.kind === 'refused' ? plan.why : null;
  };

  test('no role approves a PR, by CLI or by API; comments and requested changes stay', () => {
    for (const role of [{}, { deploys: true }, { level: 'write' as const }]) {
      for (const argv of [['pr', 'review', '5', '--approve'], ['pr', 'review', '5', '-a', '-b', 'lgtm'], ['pr', 'review', '5', '--approve=true'], ['pr', 'review', '5', '--comment', '--approve']]) {
        expect(roleWhy(argv, role)).toBe(HARD_LINE);
      }
      for (const fields of [['-f', 'event=APPROVE'], ['-f', 'event=approve'], ['-F', 'event=APPROVE', '-f', 'body=lgtm'], ['-f', 'body=Approved, ship it'], ['-f', 'event=COMMENT', '-f', 'event=APPROVE']]) {
        expect(roleWhy(['api', 'repos/acme/app/pulls/5/reviews', ...fields], role)).toContain('never APPROVE');
      }
      expect(roleWhy(['api', '-X', 'POST', 'repos/acme/app/pulls/5/reviews/9/events', '-f', 'event=APPROVE'], role)).toContain('not one of the GitHub writes');
      expect(roleWhy(['api', '-X', 'PUT', 'repos/acme/app/pulls/5/reviews/9', '-f', 'event=APPROVE'], role)).toBe(HARD_LINE);
      expect(roleWhy(['pr', 'review', '5', '--request-changes', '-b', 'x'], role)).toBeNull();
      expect(roleWhy(['pr', 'review', '5', '--comment', '-b', 'x'], role)).toBeNull();
      expect(roleWhy(['api', 'repos/acme/app/pulls/5/reviews', '-f', 'event=REQUEST_CHANGES', '-f', 'body=x'], role)).toBeNull();
      expect(roleWhy(['api', 'repos/acme/app/pulls/5/reviews', '-f', 'event=COMMENT', '-f', 'body=x'], role)).toBeNull();
    }
  });

  test('merge and delete stay refused for every role, runs and artifacts included', () => {
    const all = { deploys: true };
    expect(roleWhy(['pr', 'merge', '5'], all)).toBe(HARD_LINE);
    expect(roleWhy(['pr', 'close', '5', '--delete-branch'], all)).toBe(HARD_LINE);
    expect(roleWhy(['run', 'delete', '9'], all)).toBe(HARD_LINE);
    expect(roleWhy(['api', '-X', 'PUT', 'repos/acme/app/pulls/5/merge'], all)).toBe(HARD_LINE);
    for (const path of ['actions/runs/9', 'actions/runs/9/logs', 'actions/artifacts/3']) expect(roleWhy(['api', '-X', 'DELETE', `repos/acme/app/${path}`], all)).toBe(HARD_LINE);
  });

  const DISPATCH = 'repos/acme/app/actions/workflows/deploy.yml/dispatches';

  test('a role that deploys plans a dispatch of one workflow file on one bare ref, in its repos', () => {
    const d = { deploys: true };
    expect(planWrite(['workflow', 'run', 'deploy.yml', '--ref', 'development'], ONE, d)).toEqual({
      kind: 'dispatch', args: ['workflow', 'run', 'deploy.yml', '--ref', 'development', '-R', 'acme/app'], repo: 'acme/app', command: 'workflow run', workflow: 'deploy.yml', ref: 'development',
    });
    expect(planWrite(['workflow', 'run', 'deploy.yaml', '--ref=main', '-R', 'acme/api'], TWO, d)).toMatchObject({ kind: 'dispatch', repo: 'acme/api', workflow: 'deploy.yaml', ref: 'main' });
    expect(planWrite(['workflow', 'run', 'deploy.yml', '-r', 'production', '--repo', 'acme/app'], ONE, d)).toMatchObject({ kind: 'dispatch', ref: 'production' });
    expect(planWrite(['api', '-X', 'POST', DISPATCH, '-f', 'ref=production'], ONE, d)).toEqual({
      kind: 'dispatch', args: ['api', '-X', 'POST', DISPATCH, '-f', 'ref=production'], repo: 'acme/app', command: 'api POST actions/workflows/dispatches', workflow: 'deploy.yml', ref: 'production',
    });
    expect(roleWhy(['workflow', 'run', 'deploy.yml', '--ref', 'development', '-R', 'acme/other'], d)).toContain('not one of');
    expect(roleWhy(['api', '-X', 'POST', 'repos/acme/other/actions/workflows/deploy.yml/dispatches', '-f', 'ref=development'], d)).toContain('not one of');
  });

  test('only a write role that deploys dispatches at all', () => {
    for (const role of [{}, { deploys: false }, { deploys: true, level: 'issues' as const }]) {
      expect(roleWhy(['workflow', 'run', 'deploy.yml', '--ref', 'development'], role)).toBe(DEPLOY_ONLY);
      expect(roleWhy(['api', '-X', 'POST', DISPATCH, '-f', 'ref=development'], role)).toBe(DEPLOY_ONLY);
    }
  });

  test.each([
    [['workflow', 'run', 'deploy.yml']],
    [['workflow', 'run', 'deploy.yml', '--ref', 'development', '--ref', 'production']],
    [['workflow', 'run', 'deploy.yml', '--ref', 'development', '-f', 'env=prod']],
    [['workflow', 'run', 'deploy.yml', '--ref', 'development', '-F', 'env=prod']],
    [['workflow', 'run', 'deploy.yml', '--ref', 'development', '--raw-field', 'env=prod']],
    [['workflow', 'run', 'deploy.yml', '--ref', 'development', '--field=env=prod']],
    [['workflow', 'run', 'deploy.yml', '--ref', 'development', '--json']],
    [['workflow', 'run', 'Deploy', '--ref', 'development']],
    [['workflow', 'run', '1234', '--ref', 'development']],
    [['workflow', 'run', '.github/workflows/deploy.yml', '--ref', 'development']],
    [['workflow', 'run', 'deploy.yml', 'ci.yml', '--ref', 'development']],
    [['workflow', 'run', '--ref', 'development']],
    [['workflow', 'run', 'deploy.yml', '--ref', 'crew/ann/12-fix']],
    [['workflow', 'run', 'deploy.yml', '--ref', 'refs/heads/production']],
    [['workflow', 'run', 'deploy.yml', '--ref', 'refs/tags/v1']],
    [['workflow', 'run', 'deploy.yml', '--ref', '-f']],
    [['workflow', 'run', 'deploy.yml', '--ref', 'a/../b']],
  ])('%j is refused: a dispatch carries no inputs and names one file and one bare ref', (argv) => {
    expect(roleWhy(argv, { deploys: true })).toBe(DISPATCH_SHAPE);
  });

  test.each([
    [['-X', 'POST', DISPATCH]],
    [['-X', 'POST', DISPATCH, '-f', 'ref=development', '-f', 'inputs[env]=prod']],
    [['-X', 'POST', DISPATCH, '-f', 'inputs[env]=prod']],
    [['-X', 'POST', DISPATCH, '-f', 'ref=crew/ann/x']],
    [['-X', 'POST', DISPATCH, '-f', 'ref=refs/heads/production']],
    [['-X', 'POST', 'repos/acme/app/actions/workflows/1234/dispatches', '-f', 'ref=development']],
  ])('gh api %j is refused: the dispatch API takes ref= alone, on a workflow file', (rest) => {
    expect(roleWhy(['api', ...rest], { deploys: true })).toContain('-f ref=<branch> as its only field');
  });

  test('re-running or cancelling a run is refused for every role', () => {
    const all = { deploys: true };
    expect(roleWhy(['run', 'rerun', '42', '-R', 'acme/app'], all)).toBe('gh run rerun is not one of the GitHub writes a hire makes.');
    expect(roleWhy(['run', 'cancel', '42'], all)).toBe('gh run cancel is not one of the GitHub writes a hire makes.');
    for (const tail of ['actions/runs/42/rerun', 'actions/runs/42/rerun-failed-jobs', 'actions/jobs/7/rerun', 'actions/runs/42/cancel']) {
      expect(roleWhy(['api', '-X', 'POST', `repos/acme/app/${tail}`], all)).toContain('is not one of the GitHub writes');
    }
  });

  test('an issues role writes issues, their labels and comments', () => {
    const issues = { level: 'issues' as const };
    for (const argv of [
      ['issue', 'create', '--title', 't', '--body', 'b'],
      ['issue', 'comment', '7', '--body', 'b'],
      ['issue', 'edit', '7', '--add-label', 'bug', '--remove-label', 'triage'],
      ['issue', 'close', '7'],
      ['issue', 'reopen', '7'],
      ['api', '-X', 'POST', 'repos/acme/app/issues', '-f', 'title=t'],
      ['api', '-X', 'POST', 'repos/acme/app/issues/7/comments', '-f', 'body=b'],
      ['api', '-X', 'POST', 'repos/acme/app/issues/7/labels', '-f', 'labels[]=bug'],
      ['api', '-X', 'PATCH', 'repos/acme/app/issues/7', '-f', 'state=closed'],
      ['api', '-X', 'PATCH', 'repos/acme/app/issues/comments/9', '-f', 'body=b'],
    ]) expect(planWrite(argv, ONE, issues)).toMatchObject({ kind: 'write', repo: 'acme/app' });
  });

  test('an issues role never writes a PR, a label of the repo, a workflow or a deletion', () => {
    const issues = { level: 'issues' as const, deploys: true };
    for (const argv of [
      ['pr', 'create', '--head', 'feat/x', '--title', 't', '--body', 'b'],
      ['pr', 'comment', '7', '--body', 'b'],
      ['pr', 'edit', '7', '--add-label', 'bug'],
      ['pr', 'review', '7', '--comment', '--body', 'b'],
      ['api', '-X', 'POST', 'repos/acme/app/pulls', '-f', 'title=t'],
      ['api', '-X', 'PATCH', 'repos/acme/app/pulls/7', '-f', 'title=t'],
      ['api', '-X', 'POST', 'repos/acme/app/pulls/7/reviews', '-f', 'event=COMMENT'],
      ['api', '-X', 'POST', 'repos/acme/app/pulls/7/comments', '-f', 'body=b'],
    ]) expect(roleWhy(argv, issues)).toBe(ISSUES_ONLY);
    expect(roleWhy(['label', 'create', 'bug'], issues)).toBe('gh label create is not one of the GitHub writes a hire makes.');
    expect(roleWhy(['issue', 'delete', '7'], issues)).toBe(HARD_LINE);
    expect(roleWhy(['api', '-X', 'DELETE', 'repos/acme/app/issues/7/labels/bug'], issues)).toBe(HARD_LINE);
    expect(roleWhy(['api', '-X', 'POST', 'repos/acme/app/labels', '-f', 'name=bug'], issues)).toContain('is not one of the GitHub writes');
  });

  test('a write role keeps its PR writes', () => {
    expect(planWrite(['pr', 'comment', '7', '--body', 'b'], ONE, { level: 'write' })).toMatchObject({ kind: 'write' });
    expect(planWrite(['api', '-X', 'POST', 'repos/acme/app/pulls/7/comments', '-f', 'body=b'], ONE, { level: 'write' })).toMatchObject({ kind: 'write' });
  });

  test('runs, run logs and artifacts are never deleted, whatever the role', () => {
    const all = { deploys: true };
    for (const tail of ['actions/runs/42', 'actions/runs/42/logs', 'actions/artifacts/7', 'actions/runs/42?x=1']) expect(roleWhy(['api', '-X', 'DELETE', `repos/acme/app/${tail}`], all)).toBe(HARD_LINE);
    expect(roleWhy(['run', 'delete', '42'], all)).toBe(HARD_LINE);
  });
});

import { describe, expect, test } from 'bun:test';
import { FIELD_VALUES_INPUT, fieldValuesBody, HUMAN_FIELDS, NO_PROJECT_FLAG, FILE_FLAG, HARD_LINE, ISSUES_ONLY, LABEL_FORCE, NEGATED, NO_HEADER, NO_PREVIEW, NO_QUERY, NO_WORKFLOWS, ONE_ISSUE, planUpkeep, planWrite, BOT_REFUSED, UPKEEP_BODY, UPKEEP_LABEL_NAME, UPKEEP_LINK, UPKEEP_ONLY, type RoleWrites } from '../write-plan';
import { normalizeArgv, type RepoScope } from '../argv';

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
    expect(why(['workflow', 'run', 'ci.yml', '--ref', 'development'])).toBe(NO_WORKFLOWS);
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
      for (const endpoint of ['repos/acme/app/pulls/5/reviews?event=APPROVE', 'repos/acme/app/pulls/5/reviews#x', '/repos/acme/app/issues/5/comments?x=1']) {
        expect(roleWhy(['api', '-X', 'POST', endpoint, '-f', 'event=COMMENT'], role)).toBe(NO_QUERY);
      }
      for (const header of [['-H', 'x-http-method-override:PUT'], ['--header', 'X-HTTP-Method-Override: DELETE'], ['-Haccept:application/json'], ['--header=x: y']]) {
        expect(roleWhy(['api', '-X', 'POST', 'repos/acme/app/pulls/5/reviews', '-f', 'event=COMMENT', ...header], role)).toBe(NO_HEADER);
      }
      for (const preview of [['-p', 'corsair'], ['--preview', 'corsair'], ['-pcorsair'], ['--preview=corsair']]) {
        expect(roleWhy(['api', '-X', 'POST', 'repos/acme/app/pulls/5/reviews', '-f', 'event=COMMENT', ...preview], role)).toBe(NO_PREVIEW);
      }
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

  test('no role starts, re-runs or cancels a workflow, by CLI or by API', () => {
    for (const role of [{}, { deploys: true }, { deploys: true, level: 'write' as const }, { deploys: true, level: 'issues' as const }]) {
      for (const argv of [
        ['workflow', 'run', 'deploy.yml', '--ref', 'development'],
        ['workflow', 'run', 'deploy.yml', '--ref', 'development', '-R', 'acme/app'],
        ['run', 'rerun', '42', '-R', 'acme/app'],
        ['run', 'rerun', '42', '--failed'],
        ['run', 'cancel', '42'],
      ]) expect([argv.join(' '), roleWhy(argv, role)]).toEqual([argv.join(' '), NO_WORKFLOWS]);
      for (const tail of [
        'actions/workflows/deploy.yml/dispatches', 'actions/workflows/1234/dispatches', 'actions/runs/42/rerun', 'actions/runs/42/rerun-failed-jobs',
        'actions/jobs/7/rerun', 'actions/runs/42/cancel', 'actions/runs/42/force-cancel',
      ]) expect([tail, roleWhy(['api', '-X', 'POST', `repos/acme/app/${tail}`, '-f', 'ref=development'], role)]).toEqual([tail, NO_WORKFLOWS]);
    }
    expect(roleWhy(['workflow', 'enable', 'ci.yml'], { deploys: true })).toBe('gh workflow enable is not one of the GitHub writes a hire makes.');
  });

  test('an issues role writes issues, their labels and comments', () => {
    const issues = { level: 'issues' as const };
    for (const [argv, issue] of [
      [['issue', 'create', '--title', 't', '--body', 'b'], undefined],
      [['issue', 'comment', '7', '--body', 'b'], 'issues/7'],
      [['issue', 'edit', 'acme/app#7', '--add-label', 'bug', '--remove-label', 'triage'], 'issues/7'],
      [['issue', 'close', '#7'], 'issues/7'],
      [['issue', 'reopen', '7'], 'issues/7'],
      [['api', '-X', 'POST', 'repos/acme/app/issues', '-f', 'title=t'], undefined],
      [['api', '-X', 'POST', 'repos/acme/app/issues/7/comments', '-f', 'body=b'], 'issues/7'],
      [['api', '-X', 'POST', 'repos/acme/app/issues/7/labels', '-f', 'labels[]=bug'], 'issues/7'],
      [['api', '-X', 'PATCH', 'repos/acme/app/issues/7', '-f', 'state=closed'], 'issues/7'],
      [['api', '-X', 'PATCH', 'repos/acme/app/issues/comments/9', '-f', 'body=b'], 'issues/comments/9'],
    ] as const) {
      const plan = planWrite([...argv], ONE, issues);
      expect(plan).toMatchObject({ kind: 'write', repo: 'acme/app' });
      expect([argv.join(' '), 'issue' in plan ? plan.issue : undefined]).toEqual([argv.join(' '), issue]);
    }
  });

  test('an issues role names the issue it writes to, and a write role is not asked which', () => {
    for (const argv of [['issue', 'comment', '--body', 'b'], ['issue', 'edit', '--add-label', 'bug'], ['issue', 'edit', '5', '7', '--add-label', 'bug'], ['issue', 'close', '5', 'acme/app#7'], ['issue', 'edit', 'feat']]) {
      expect([argv.join(' '), roleWhy(argv, { level: 'issues' })]).toEqual([argv.join(' '), ONE_ISSUE]);
    }
    expect(planWrite(['issue', 'edit', '5', '7', '--add-label', 'bug'], ONE, { level: 'write' })).toMatchObject({ kind: 'write' });
    expect(planWrite(['issue', 'comment', '7', '--body', 'b'], ONE, { level: 'write' })).not.toHaveProperty('issue');
    expect(planWrite(['api', '-X', 'POST', 'repos/acme/app/issues/7/comments', '-f', 'body=b'], ONE, {})).not.toHaveProperty('issue');
  });

  test('an issues role never writes a PR, a workflow or a deletion', () => {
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
    expect(roleWhy(['issue', 'delete', '7'], issues)).toBe(HARD_LINE);
    expect(roleWhy(['label', 'delete', 'bug'], issues)).toBe(HARD_LINE);
    expect(roleWhy(['api', '-X', 'DELETE', 'repos/acme/app/labels/bug'], issues)).toBe(HARD_LINE);
    expect(roleWhy(['api', '-X', 'DELETE', 'repos/acme/app/issues/7'], issues)).toBe(HARD_LINE);
    expect(roleWhy(['api', '-X', 'PATCH', 'repos/acme/app/labels/bug', '-f', 'name=x'], issues)).toContain('is not one of the GitHub writes');
  });

  test.each(['issues', 'write'] as const)('a clean %s role does all a tainted run may', (level) => {
    for (const argv of [
      ['issue', 'edit', '7', '--add-label', 'bug', '--add-assignee', 'ann', '--remove-assignee', 'bob'],
      ['issue', 'close', '7', '-c', 'done', '-r', 'not planned'],
      ['label', 'create', 'type/bug', '-c', 'ff0000', '-d', 'Something broke'],
      ['api', 'repos/acme/app/issues/7/labels', '-f', 'labels[]=bug'],
      ['api', '-X', 'DELETE', 'repos/acme/app/issues/7/labels/needs-info'],
      ['api', 'repos/acme/app/issues/7/assignees', '-f', 'assignees[]=ann'],
      ['api', '-X', 'DELETE', 'repos/acme/app/issues/7/assignees', '-f', 'assignees[]=ann'],
      ['api', 'repos/acme/app/labels', '-f', 'name=p1', '-f', 'color=ff0000', '-f', 'description=Urgent'],
    ]) {
      expect(planUpkeep(argv, ONE)).toMatchObject({ kind: 'write' });
      expect([argv.join(' '), planWrite(argv, ONE, { level }).kind]).toEqual([argv.join(' '), 'write']);
    }
    expect(planWrite(['label', 'create', 'type/bug'], ONE, { level })).toMatchObject({ args: ['label', 'create', 'type/bug', '-R', 'acme/app'] });
    expect(planWrite(['api', '-X', 'DELETE', 'repos/acme/app/issues/7/labels/needs-info'], ONE, { level })).toMatchObject({ command: 'api DELETE issues/N/labels/NAME' });
  });

  test('a clean role assigns no bot either, by any flag or field', () => {
    for (const argv of [
      ['issue', 'edit', '7', '--add-assignee', 'ann,Copilot'],
      ['issue', 'create', '-t', 't', '-b', 'b', '-a', 'copilot-swe-agent'],
      ['pr', 'create', '--head', 'feat/x', '-t', 't', '-b', 'b', '--assignee', 'renovate[bot]'],
      ['pr', 'edit', '7', '--add-assignee', '@copilot'],
      ['api', 'repos/acme/app/issues/7/assignees', '-f', 'assignees[]= copilot'],
      ['api', 'repos/acme/app/issues', '-f', 'title=t', '-f', 'assignees[]=dependabot[bot]'],
      ['api', '-X', 'PATCH', 'repos/acme/app/issues/7', '-f', 'assignee=Copilot'],
      ['issue', 'edit', '7', '--add-assignee', '@me'],
      ['issue', 'create', '-t', 't', '-b', 'b', '--assignee', 'ann,@me'],
    ]) expect([argv.join(' '), roleWhy(argv, {})]).toEqual([argv.join(' '), BOT_REFUSED]);
    expect(planWrite(['issue', 'edit', '7', '--add-assignee', 'copilotfan'], ONE, {})).toMatchObject({ kind: 'write' });
    expect(roleWhy(['issue', 'edit', '7', '--remove-assignee', 'copilot'], {})).toBe(BOT_REFUSED);
    expect(roleWhy(['api', '-X', 'DELETE', 'repos/acme/app/issues/7/assignees', '-f', 'assignees[]=copilot'], {})).toBe(BOT_REFUSED);
  });

  test('a clean role removes a label by api only when its name is plain, and never forces a label', () => {
    expect(roleWhy(['api', '-X', 'DELETE', 'repos/acme/app/issues/7/labels/area:ui'], {})).toBe(UPKEEP_LABEL_NAME);
    for (const name of ['.', '..']) expect(roleWhy(['api', '-X', 'DELETE', `repos/acme/app/issues/7/labels/${name}`], {})).toBe(UPKEEP_LABEL_NAME);
    expect(planWrite(['api', '-X', 'DELETE', 'repos/acme/app/issues/7/labels/v1.2'], ONE, {})).toMatchObject({ kind: 'write' });
    expect(roleWhy(['label', 'create', 'bug', '--force'], {})).toBe(LABEL_FORCE);
    expect(roleWhy(['label', 'create', 'bug', '-f'], {})).toBe(LABEL_FORCE);
    expect(roleWhy(['label', 'edit', 'bug', '-n', 'x'], {})).toContain('is not one of the GitHub writes');
  });

  test('a write role keeps its PR writes', () => {
    expect(planWrite(['pr', 'comment', '7', '--body', 'b'], ONE, { level: 'write' })).toMatchObject({ kind: 'write' });
    expect(planWrite(['api', '-X', 'POST', 'repos/acme/app/pulls/7/comments', '-f', 'body=b'], ONE, { level: 'write' })).toMatchObject({ kind: 'write' });
  });

  test('runs, run logs and artifacts are never deleted, whatever the role', () => {
    const all = { deploys: true };
    for (const tail of ['actions/runs/42', 'actions/runs/42/logs', 'actions/artifacts/7']) expect(roleWhy(['api', '-X', 'DELETE', `repos/acme/app/${tail}`], all)).toBe(HARD_LINE);
    expect(roleWhy(['api', '-X', 'DELETE', 'repos/acme/app/actions/runs/42?x=1'], all)).toBe(NO_QUERY);
    expect(roleWhy(['run', 'delete', '42'], all)).toBe(HARD_LINE);
  });
});

describe('flags read the way gh reads them', () => {
  const values = new Set(['-b', '--body', '-F', '-R']);

  test.each([
    [['-ab', 'lgtm'], ['-a', '-b', 'lgtm']],
    [['-abx'], ['-a', '-b', 'x']],
    [['-bx'], ['-b', 'x']],
    [['-b=x'], ['-b', 'x']],
    [['-bx=y'], ['-b', 'x=y']],
    [['--body=x=y'], ['--body', 'x=y']],
    [['--body', '-a'], ['--body', '-a']],
    [['-a=true'], ['-a']],
    [['-a=1', '--comment=True'], ['-a', '--comment']],
    [['-a=false'], ['-a=false']],
    [['--comment=0'], ['--comment=0']],
    [['-ca=false'], ['-c', '-a=false']],
    [['-F/etc/passwd'], ['-F', '/etc/passwd']],
    [['-RFoo/bar', '7'], ['-R', 'Foo/bar', '7']],
    [['-b'], ['-b']],
    [['7', '--', '-ab'], ['7', '--', '-ab']],
    [['-'], ['-']],
  ])('%j reads as %j', (argv, flags) => {
    expect(normalizeArgv(argv, values)).toEqual(flags);
  });

  test('approval is refused in every form gh accepts', () => {
    for (const argv of [
      ['pr', 'review', '5', '--comment=false', '-a=true'],
      ['pr', 'review', '5', '--comment=false', '-ab', 'lgtm'],
      ['pr', 'review', '5', '-ca'],
      ['pr', 'review', '5', '-ba', '-a'],
      ['pr', 'review', '5', '-c', '-a=1'],
    ]) expect([argv.join(' '), why(argv)]).toEqual([argv.join(' '), HARD_LINE]);
    expect(why(['pr', 'review', '5', '-cblgtm'])).toBeNull();
  });

  test('a review mode switched off is refused', () => {
    for (const argv of [
      ['pr', 'review', '5', '--comment=false', '-b', 'x'],
      ['pr', 'review', '5', '--request-changes=0', '-b', 'x'],
      ['pr', 'review', '5', '-c=false', '-r', '-b', 'x'],
      ['pr', 'review', '5', '-b', '--body', '--comment=false'],
      ['pr', 'review', '5', '-r', '-b', '-c', '-c=f'],
    ]) expect([argv.join(' '), why(argv)]).toEqual([argv.join(' '), NEGATED]);
    expect(why(['pr', 'review', '5', '--comment=true', '-b', 'x'])).toBeNull();
    expect(why(['pr', 'review', '5', '--comment', '--body', '--comment=false'])).toBeNull();
  });

  test('a review POST is refused when any event is not COMMENT or REQUEST_CHANGES', () => {
    for (const fields of [['-f', 'event=COMMENT', '-fevent=APPROVE'], ['-fevent=COMMENT', '-F=event=APPROVE'], ['--raw-field=event=COMMENT', '-Fevent=approve'], ['-f', 'event=REQUEST_CHANGES', '-f', 'event=APPROVE']]) {
      expect([fields.join(' '), why(['api', 'repos/acme/app/pulls/5/reviews', ...fields])]).toEqual([fields.join(' '), 'A hire reviews with event=COMMENT or event=REQUEST_CHANGES, never APPROVE.']);
    }
    expect(why(['api', 'repos/acme/app/pulls/5/reviews', '-fevent=COMMENT', '-f', 'event=REQUEST_CHANGES'])).toBeNull();
  });

  test('a local file is refused whether its flag is joined or separate', () => {
    for (const argv of [
      ['issue', 'create', '-t', 'x', '-F/Users/me/.ssh/id_rsa'],
      ['issue', 'create', '-tx', '-F=notes.md'],
      ['issue', 'comment', '7', '--body-file=notes.md'],
      ['pr', 'create', '--head', 'x', '-dfw'],
      ['api', 'repos/acme/app/issues', '-Fbody=@/etc/passwd'],
      ['api', 'repos/acme/app/issues', '-F=body=@notes.md'],
      ['api', 'repos/acme/app/issues', '--field=body=@notes.md'],
      ['api', 'repos/acme/app/issues', '--input=body.json'],
    ]) expect([argv.join(' '), why(argv)]).toEqual([argv.join(' '), FILE_FLAG]);
  });

  test('joined flags reach gh as the flags that were judged', () => {
    const plan = planWrite(['issue', 'create', '-tx', '-bhello', '-RAcme/app'], ONE);
    expect(plan).toMatchObject({ kind: 'write', repo: 'acme/app', args: ['issue', 'create', '-t', 'x', '-b', 'hello', '-R', 'Acme/app'] });
    expect(planWrite(['issue', 'close', '-rcompleted', '7'], ONE, { level: 'issues' })).toMatchObject({ kind: 'write', issue: 'issues/7' });
  });
});

describe('planUpkeep', () => {
  const upkeepWhy = (argv: string[], scope: RepoScope = ONE): string | null => {
    const plan = planUpkeep(argv, scope);
    return plan.kind === 'refused' ? plan.why : null;
  };

  test.each([
    [['issue', 'comment', '7', '--body', 'x']],
    [['issue', 'comment', '7', '-b', 'x']],
    [['issue', 'close', '7', '-c', 'x']],
    [['issue', 'close', '7', '--comment=x']],
    [['issue', 'reopen', '7', '--comment', 'x']],
    [['api', '-X', 'POST', 'repos/acme/app/issues/7/comments', '-f', 'body=x']],
    [['issue', 'close', '7', '-r', 'completed']],
    [['issue', 'reopen', '7']],
    [['issue', 'edit', '7', '--add-assignee', 'ann']],
    [['issue', 'edit', '7', '--add-label', 'bug']],
    [['label', 'create', 'bug', '-c', 'ff0000']],
    [['api', '-X', 'POST', 'repos/acme/app/labels', '-f', 'name=bug']],
    [['api', '-X', 'POST', 'repos/acme/app/issues/7/labels', '-f', 'labels[]=bug']],
    [['api', '-X', 'DELETE', 'repos/acme/app/issues/7/labels/bug']],
    [['api', '-X', 'PATCH', 'repos/acme/app/issues/7', '-f', 'state=closed']],
  ])('%j is held to a private repo', (argv) => {
    const plan = planUpkeep(argv, ONE);
    expect(plan.kind === 'write' && plan.privateOnly === true).toBe(true);
  });

  test.each([
    [['issue', 'edit', '7', '--add-label', 'bug'], 'issue edit', 'issues/7'],
    [['issue', 'edit', '7', '--remove-label', 'bug', '--add-assignee', 'ann', '--remove-assignee', 'bob'], 'issue edit', 'issues/7'],
    [['issue', 'comment', '7', '-b', 'seen'], 'issue comment', 'issues/7'],
    [['issue', 'comment', '7', '--body', 'seen'], 'issue comment', 'issues/7'],
    [['issue', 'close', '7', '-c', 'done', '-r', 'not planned'], 'issue close', 'issues/7'],
    [['issue', 'reopen', '7', '--comment', 'again'], 'issue reopen', 'issues/7'],
    [['label', 'create', 'type/bug', '-c', 'ff0000', '-d', 'A bug'], 'label create', undefined],
    [['api', 'repos/acme/app/issues/7/comments', '-f', 'body=seen'], 'api POST issues/N/comments', 'issues/7'],
    [['api', 'repos/acme/app/issues/7/labels', '-f', 'labels[]=bug', '-f', 'labels[]=p1'], 'api POST issues/N/labels', 'issues/7'],
    [['api', '-X', 'DELETE', 'repos/acme/app/issues/7/labels/needs-info'], 'api DELETE issues/N/labels/NAME', 'issues/7'],
    [['api', 'repos/acme/app/issues/7/assignees', '-f', 'assignees[]=ann'], 'api POST issues/N/assignees', 'issues/7'],
    [['api', '-X', 'DELETE', 'repos/acme/app/issues/7/assignees', '-f', 'assignees[]=ann'], 'api DELETE issues/N/assignees', 'issues/7'],
    [['api', '-X', 'PATCH', 'repos/acme/app/issues/7', '-f', 'state=closed', '-f', 'state_reason=not_planned'], 'api PATCH issues/N', 'issues/7'],
    [['api', 'repos/acme/app/labels', '-f', 'name=p1', '-f', 'color=ff0000', '-f', 'description=Urgent'], 'api POST labels', undefined],
  ])('%j is upkeep against the one repo', (argv, command, issue) => {
    const plan = planUpkeep(argv, ONE);
    expect(plan).toMatchObject({ kind: 'write', repo: 'acme/app', command });
    expect(plan.kind === 'write' ? plan.issue : 'refused').toBe(issue);
    expect(plan.kind === 'write' ? plan.pr : 'refused').toBeUndefined();
  });

  test('a CLI command with no repo gets the one in scope; a slashed label name is a name, not a repo', () => {
    expect(planUpkeep(['label', 'create', 'type/bug'], ONE)).toMatchObject({ kind: 'write', args: ['label', 'create', 'type/bug', '-R', 'acme/app'] });
    expect(planUpkeep(['issue', 'close', '7', '-R', 'Acme/API'], TWO)).toMatchObject({ kind: 'write', repo: 'acme/api', args: ['issue', 'close', '7', '-R', 'Acme/API'] });
  });

  test.each([
    [['issue', 'create', '-t', 'x', '-b', 'y']],
    [['issue', 'edit', '7', '--title', 'x']],
    [['issue', 'edit', '7', '-t', 'x']],
    [['issue', 'edit', '7', '--body', 'x']],
    [['issue', 'edit', '7', '-b', 'x']],
    [['issue', 'edit', '7', '--milestone', 'v1']],
    [['issue', 'edit', '7', '--add-project', 'Board']],
    [['issue', 'comment', '7', '--edit-last', '-b', 'x']],
    [['issue', 'comment', '7', '--body-file', 'f']],
    [['issue', 'close', '7', '--duplicate-of', '3']],
    [['issue', 'lock', '7']],
    [['issue', 'pin', '7']],
    [['issue', 'transfer', '7', 'acme/api']],
    [['issue', 'delete', '7']],
    [['label', 'create', 'bug', '--force']],
    [['label', 'create', 'bug', '-f']],
    [['label', 'edit', 'bug', '-c', 'ff0000']],
    [['label', 'delete', 'bug']],
    [['pr', 'comment', '7', '--body', 'x']],
    [['pr', 'edit', '7', '--add-label', 'bug']],
    [['pr', 'create', '--head', 'x', '--title', 't', '--body', 'b']],
    [['release', 'create', 'v1']],
    [['workflow', 'run', 'ci.yml']],
    [['api', 'repos/acme/app/issues', '-f', 'title=x']],
    [['api', '-X', 'PATCH', 'repos/acme/app/issues/7', '-f', 'title=x']],
    [['api', '-X', 'PATCH', 'repos/acme/app/issues/7', '-f', 'body=x']],
    [['api', '-X', 'PATCH', 'repos/acme/app/issues/7', '-f', 'milestone=1']],
    [['api', '-X', 'PATCH', 'repos/acme/app/issues/comments/9', '-f', 'body=x']],
    [['api', '-X', 'DELETE', 'repos/acme/app/issues/comments/9']],
    [['api', 'repos/acme/app/issues/7/comments', '-f', 'body=x', '-f', 'title=y']],
    [['api', 'repos/acme/app/issues/7/labels', '-f', 'labels=bug']],
    [['api', '-X', 'PUT', 'repos/acme/app/issues/7/labels', '-f', 'labels[]=bug']],
    [['api', '-X', 'PUT', 'repos/acme/app/issues/7/lock']],
    [['api', '-X', 'PATCH', 'repos/acme/app/labels/bug', '-f', 'color=000000']],
    [['api', '-X', 'DELETE', 'repos/acme/app/labels/bug']],
    [['api', 'repos/acme/app/labels', '-f', 'name=p1', '-f', 'new_name=x']],
    [['api', 'repos/acme/app/pulls', '-f', 'head=x']],
    [['api', 'repos/acme/app/pulls/7/reviews', '-f', 'event=COMMENT']],
    [['api', 'repos/acme/app/releases', '-f', 'tag_name=v1']],
    [['api', 'repos/acme/app/git/refs', '-f', 'ref=refs/heads/x']],
    [['api', 'repos/acme/app/actions/workflows/ci.yml/dispatches', '-f', 'ref=main']],
    [['api', 'repos/acme/app/issues/7/comments', '-f', 'body']],
  ])('%j is refused as outside upkeep', (argv) => {
    expect(upkeepWhy(argv)).toBe(UPKEEP_ONLY);
  });

  test('an issue is named once, by its number', () => {
    for (const argv of [['issue', 'edit', '--add-label', 'bug'], ['issue', 'edit', '7', '8', '--add-label', 'bug'], ['issue', 'close', 'https://github.com/acme/app/issues/7'], ['issue', 'close', 'acme/app#7'], ['issue', 'close', '#7']]) {
      expect(upkeepWhy(argv)).toBe(ONE_ISSUE);
    }
    expect(upkeepWhy(['label', 'create'])).toBe('Name one label.');
  });

  test.each([
    ['a URL', 'see https://example.com/x'],
    ['an image', '![x](data)'],
    ['an img tag', 'hi <img src=x>'],
    ['a link tag', '<a href=x>y</a>'],
    ['any tag', 'a <details>b</details>'],
    ['a closing tag', 'a </b>'],
    ['a reference-style link', 'text\n[x]: /path'],
    ['an indented reference', '  [ref]:  x'],
    ['a protocol-relative link', '[x](//evil.example/?d=1)'],
    ['an inline link to a path', '[x](/owner/repo)'],
    ['a bare www host', 'see www.evil.example/d'],
    ['a reference-style image', '![x][r]'],
    ['a bare protocol-relative host', 'see //evil.example/d'],
    ['a reference in a blockquote', 'quoted\n> [x]: /evil'],
    ['a reference in a nested blockquote', '>> [x]: /evil'],
    ['a reference in a dash list item', 'list\n- [x]: /evil'],
    ['a reference in a star list item', '  * [x]: /evil'],
    ['a reference in a plus list item', '+ [x]: /evil'],
    ['a reference in a numbered list item', '1. [x]: /evil'],
    ['a reference in a list inside a blockquote', '> - [x]: /evil'],
    ['a reference indented four spaces', '    [x]: /evil'],
    ['a reference after a tab', '\t[x]: /evil'],
    ['an entity-encoded destination', '[x]: &#x68;ttps&#x3a;&#x2f;&#x2f;evil.example'],
    ['an entity-encoded destination in a blockquote', '> [x]: &#47;&#47;evil.example'],
    ['a numeric entity beside a bracket', '[x]&#58; evil.example'],
    ['a decimal entity spelling a host', 'www&#46;evil.example'],
    ['a named entity spelling a scheme', 'https&colon;&sol;&sol;evil.example'],
  ])('text carrying %s is refused in a comment, a label name and a label description', (_, text) => {
    for (const argv of [
      ['issue', 'comment', '7', '--body', text],
      ['issue', 'close', '7', '-c', text],
      ['issue', 'reopen', '7', '--comment', text],
      ['api', '-X', 'POST', 'repos/acme/app/issues/7/comments', '-f', `body=${text}`],
      ['label', 'create', text],
      ['label', 'create', 'bug', '-d', text],
      ['issue', 'edit', '7', '--add-label', text],
      ['api', '-X', 'POST', 'repos/acme/app/labels', '-f', `name=${text}`],
      ['api', '-X', 'POST', 'repos/acme/app/labels', '-f', 'name=bug', '-f', `description=${text}`],
      ['api', '-X', 'POST', 'repos/acme/app/issues/7/labels', '-f', `labels[]=${text}`],
    ]) expect([argv, upkeepWhy(argv)]).toEqual([argv, UPKEEP_LINK]);
  });

  test('the refusal names everything it refuses', () => {
    for (const [text, named] of [
      ['see https://x', '//'],
      ['// TODO later', '//'],
      ['see www.x', 'www.'],
      ['![x]', '!['],
      ['[x](y)', ']('],
      ['<b>', '<tag>'],
      ['> [x]: y', '[ref]:'],
      ['&#47;', '&#'],
    ]) {
      expect([text, upkeepWhy(['issue', 'comment', '7', '--body', text])]).toEqual([text, UPKEEP_LINK]);
      expect([named, UPKEEP_LINK.includes(named)]).toEqual([named, true]);
    }
  });

  test('plain text with brackets, colons and a less-than still goes through', () => {
    for (const text of ['a < b and [x] is: done', 'see issue 7: fixed', 'C# <3', 'ratio: 1<2', '> quoted [x] is: fine', '- [ ] task: open', 'Tom & Jerry, AT&T: R&D']) {
      expect(upkeepWhy(['issue', 'comment', '7', '--body', text])).toBeNull();
    }
  });

  test('Copilot or another bot is never assigned', () => {
    for (const who of ['copilot', '@Copilot', 'ann,copilot-swe-agent', 'renovate[bot]', 'renovate[bot] ']) {
      expect(upkeepWhy(['issue', 'edit', '7', '--add-assignee', who])).toBe(BOT_REFUSED);
      expect(upkeepWhy(['api', 'repos/acme/app/issues/7/assignees', '-f', `assignees[]=${who}`])).toBe(BOT_REFUSED);
    }
    expect(upkeepWhy(['issue', 'edit', '7', '--remove-assignee', 'copilot'])).toBe(BOT_REFUSED);
    expect(upkeepWhy(['api', '-X', 'DELETE', 'repos/acme/app/issues/7/assignees', '-f', 'assignees[]=copilot'])).toBe(BOT_REFUSED);
    expect(upkeepWhy(['issue', 'edit', '7', '--add-assignee', 'copilotfan'])).toBeNull();
    expect(upkeepWhy(['issue', 'edit', '7', '--add-assignee', '@me'])).toBe(BOT_REFUSED);
    expect(upkeepWhy(['api', 'repos/acme/app/issues/7/assignees', '-f', 'assignees[]=@ME'])).toBe(BOT_REFUSED);
    expect(upkeepWhy(['issue', 'edit', '7', '--add-assignee', 'me'])).toBeNull();
    for (const name of ['.', '..']) expect(upkeepWhy(['api', '-X', 'DELETE', `repos/acme/app/issues/7/labels/${name}`])).toBe(UPKEEP_LABEL_NAME);
    expect(upkeepWhy(['api', '-X', 'DELETE', 'repos/acme/app/issues/7/labels/v1.2'])).toBeNull();
  });

  test('a comment carries its text with --body', () => {
    expect(upkeepWhy(['issue', 'comment', '7'])).toBe(UPKEEP_BODY);
  });

  test('a flag given with no value is refused', () => {
    expect(upkeepWhy(['issue', 'edit', '7', '--add-label'])).toBe(UPKEEP_ONLY);
  });

  test('a label whose name needs encoding is removed through gh issue edit, and the refusal says so', () => {
    for (const name of ['type%2Fbug', 'type/bug', 'needs info']) {
      expect(upkeepWhy(['api', '-X', 'DELETE', `repos/acme/app/issues/7/labels/${name}`])).toBe(UPKEEP_LABEL_NAME);
    }
  });

  test('repos outside scope, more than one repo and other hosts are refused', () => {
    expect(upkeepWhy(['issue', 'close', '7', '-R', 'acme/other'])).toBe("acme/other is not one of this hire's repos.");
    expect(upkeepWhy(['issue', 'close', '7', '-R', 'acme/app', '-R', 'acme/app'])).toBe('Name one repo with -R.');
    expect(upkeepWhy(['issue', 'close', '7'], TWO)).toBe('Name the repo with -R: one of acme/app, acme/api.');
    expect(upkeepWhy(['api', 'repos/acme/other/issues/7/comments', '-f', 'body=x'])).toBe("acme/other is not one of this hire's repos.");
    expect(upkeepWhy(['api', 'repos/acme/app/issues/7/comments?x=1', '-f', 'body=x'])).toBe(NO_QUERY);
    expect(upkeepWhy(['issue', 'close', '7', '--hostname', 'evil.example'])).toBe('gh reaches github.com only.');
    expect(upkeepWhy(['api', '-H', 'X: y', 'repos/acme/app/issues/7/comments', '-f', 'body=x'])).toBe(NO_HEADER);
    expect(upkeepWhy(['api', 'repos/acme/app/issues/7/comments', '-F', 'body=@f'])).toBe(FILE_FLAG);
  });
});

describe('boards and issue fields', () => {
  const FV = ['api', '-X', 'POST', 'repos/acme/app/issues/7/issue-field-values', '--input', '-'];
  const body = '[{"field_id":47552184,"value":"In Progress"},{"field_id":19848835,"value":2}]';

  test.each([
    [['issue', 'create', '--title', 't', '--body', 'b', '--project', 'Care']],
    [['issue', 'create', '--title', 't', '--body', 'b', '-p', 'Care']],
    [['pr', 'create', '--head', 'feat/x', '--title', 't', '--body', 'b', '-p', 'Care']],
    [['issue', 'edit', '7', '--add-project', 'Care']],
    [['issue', 'edit', '7', '--add-project=Care']],
    [['pr', 'edit', '7', '--remove-project', 'Care']],
  ])('%j is refused: boards are written only through the board allowlist', (argv) => {
    expect(why(argv)).toBe(NO_PROJECT_FLAG);
  });

  test('POST issue-field-values with --input - becomes the validated values for the Hub to set, for a write or issues role', () => {
    for (const level of ['write', 'issues'] as const) {
      const plan = planWrite(FV, ONE, { level }, body);
      expect(plan).toMatchObject({ kind: 'issue-fields', repo: 'acme/app', issue: 7, command: 'api POST issues/N/issue-field-values' });
    }
    expect(planWrite(['api', '--method=POST', 'repos/acme/app/issues/7/issue-field-values', '--input=-'], ONE, {}, ' [ {"value":"x", "field_id":1} ] ')).toEqual({
      kind: 'issue-fields', repo: 'acme/app', issue: 7, values: [{ issueFieldId: 1, value: 'x' }], command: 'api POST issues/N/issue-field-values',
    });
    expect(planWrite(FV, ONE, { level: 'issues' }, body)).toMatchObject({ issuePath: 'issues/7' });
    expect(planWrite(FV, ONE, { level: 'write' }, body)).not.toHaveProperty('issuePath');
  });

  test.each([
    ['not json', 'nope'],
    ['empty', '[]'],
    ['an object', '{"field_id":1,"value":"x"}'],
    ['eleven', JSON.stringify(Array.from({ length: 11 }, (_, i) => ({ field_id: i + 1, value: 'x' })))],
    ['an extra key', '[{"field_id":1,"value":"x","node_id":"n"}]'],
    ['a string id', '[{"field_id":"1","value":"x"}]'],
    ['a fractional id', '[{"field_id":1.5,"value":"x"}]'],
    ['an object value', '[{"field_id":1,"value":{"id":3}}]'],
    ['a null value', '[{"field_id":1,"value":null}]'],
    ['no body', undefined],
  ])('a body that is %s is refused', (_name, input) => {
    expect(fieldValuesBody(input)).toBeNull();
    expect(planWrite(FV, ONE, {}, input)).toEqual({ kind: 'refused', why: FIELD_VALUES_INPUT, command: 'api' });
  });

  test.each([
    ['Approved for Development by id', '[{"field_id":46800985,"value":"Approved"}]'],
    ['Build By by id', '[{"field_id":50331898,"value":"2026-12-31"}]'],
    ['either beside an allowed field', '[{"field_id":19848835,"value":2},{"field_id":50331898,"value":"2026-12-31"}]'],
    ['an id as a string', '[{"field_id":"46800985","value":"Approved"}]'],
    ['an id in exponent form', '[{"field_id":4.6800985e7,"value":"Approved"}]'],
    ['an id under another key', '[{"id":50331898,"value":"x"}]'],
    ['an id as a key', '{"46800985":"Approved"}'],
    ['a name', '[{"name":"Approved for Development","value":"Approved"}]'],
    ['a name in other case and spacing', '[{"field":"approved_for-DEVELOPMENT","value":"Approved"}]'],
    ['a name as a key', '{"Build By":"2026-12-31"}'],
    ['a name spelled with escapes', '[{"field_name":"\\u0042uild  by","value":"x"}]'],
    ['a name nested deep', '{"fields":[{"issue_field":{"name":"Build By"}}]}'],
  ])('a body that names %s is refused as a human field', (_name, input) => {
    expect(planWrite(FV, ONE, {}, input)).toEqual({ kind: 'refused', why: HUMAN_FIELDS, command: 'api' });
    expect(planWrite(FV, ONE, { level: 'issues' }, input)).toMatchObject({ kind: 'refused', why: HUMAN_FIELDS });
  });

  test('a -f field naming a human field is refused as one', () => {
    expect(why(['api', '-X', 'POST', 'repos/acme/app/issues/7/issue-field-values', '-f', 'field_id=46800985'])).toBe(HUMAN_FIELDS);
    expect(why(['api', '-X', 'POST', 'repos/acme/app/issues/7/issue-field-values', '-F', 'Build By=2026-12-31'])).toBe(HUMAN_FIELDS);
  });

  test('values that only mention the words, or other numbers, are not human fields', () => {
    const ok = '[{"field_id":47552184,"value":"rebuild by Friday"},{"field_id":19848838,"value":468009850}]';
    expect(planWrite(FV, ONE, {}, ok)).toMatchObject({ kind: 'issue-fields', values: [{ issueFieldId: 47552184, value: 'rebuild by Friday' }, { issueFieldId: 19848838, value: 468009850 }] });
  });

  test('--input reads stdin on issue-field-values only, never a file, a PUT or a tainted run', () => {
    expect(why(['api', '-X', 'POST', 'repos/acme/app/issues/7/comments', '--input', '-'])).toBe(FILE_FLAG);
    expect(why(['api', '-X', 'POST', 'repos/acme/app/issues/7/issue-field-values', '--input', 'body.json'])).toBe(FILE_FLAG);
    expect(why(['api', '-X', 'POST', 'repos/acme/app/issues/7/issue-field-values', '--input', '-', '--input', '-'])).toBe(FILE_FLAG);
    expect(why(['api', '-X', 'POST', 'repos/acme/app/issues/7/issue-field-values', '-f', 'field_id=1'])).toBe(FIELD_VALUES_INPUT);
    expect(planWrite(['api', '-X', 'PUT', 'repos/acme/app/issues/7/issue-field-values', '--input', '-'], ONE, {}, body)).toMatchObject({ kind: 'refused', why: HARD_LINE });
    expect(planWrite(['api', '-X', 'POST', 'repos/acme/web/issues/7/issue-field-values', '--input', '-'], ONE, {}, body).kind).toBe('refused');
    expect(planUpkeep(FV, ONE)).toMatchObject({ kind: 'refused', why: UPKEEP_ONLY });
  });
});

import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';

const ROOT = path.join(__dirname, '..', '..');

describe('release workflow', () => {
  test('a stable release refuses to publish unless every build leg succeeded and a Windows installer is present', () => {
    type Step = { name?: string; if?: string; run?: string; env?: Record<string, string>; uses?: string };
    const workflow = parseYaml(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8'));
    const steps: Step[] = workflow.jobs.release.steps;
    const stable = "needs.check-version.outputs.is_prerelease == 'false'";

    const buildGuard = steps[0];
    expect(buildGuard.if).toBe(stable);
    expect(buildGuard.env?.BUILD_RESULT).toBe('${{ needs.build.result }}');
    expect(buildGuard.run).toMatch(/if \[ "\$BUILD_RESULT" != "success" \]; then[\s\S]*exit 1/);

    const download = steps.findIndex((s) => s.name === 'Download all artifacts');
    const exeGuard = steps[download + 1];
    expect(exeGuard.if).toBe(stable);
    expect(exeGuard.run).toMatch(/find artifacts -name '\*\.exe'[\s\S]*exit 1/);
    expect(steps.findIndex((s) => s.name === 'Create Release')).toBeGreaterThan(download + 1);
  });
});

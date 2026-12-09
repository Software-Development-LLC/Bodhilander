/**
 * The hire folder and the run scope every owner-only boundary reads. Scope
 * comes from the delivery frame as is; nothing here derives or widens it.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { CREW_ORG } from '../gateway/argv';
import type { RunScope } from '../protocol';

export interface HirePaths {
  root: string;
  owner: string;
  circle: string;
  skills: string;
  run: string;
  ghConfig: string;
  shell: string;
  git: string;
  /** The run's clones, one folder per owner/name. */
  repos: string;
  /** The gateway's bare mirrors, filled with the owner's token: owner runs read them, and nothing in a run writes them. */
  mirrors: string;
  /** Where a run leaves a push's git bundle for the gateway: writable by an owner run, and denied to its reads. */
  drop: string;
}

export function hirePaths(userData: string, hireId: string): HirePaths {
  const root = path.join(userData, 'crew', hireId);
  return {
    root,
    owner: path.join(root, 'owner'),
    circle: path.join(root, 'circle'),
    skills: path.join(root, 'skills'),
    run: path.join(root, 'run'),
    ghConfig: path.join(root, 'gh-config'),
    shell: path.join(root, 'empty-shell'),
    git: path.join(root, 'git'),
    repos: path.join(root, 'repos'),
    mirrors: path.join(root, 'mirrors'),
    drop: path.join(root, 'git-drop'),
  };
}

export interface BuildPaths {
  dir: string;
  repos: string;
  /** The BODHI_ROOT team-up works in: where `gh repo clone` puts the org's repos. */
  bodhiRoot: string;
  /** The run's cwd, a local bodhi-code folder for team-up's records; it is never pushed. */
  cwd: string;
}

/** A build's own folder; its clones sit inside it, apart from the hire's. */
export function buildPaths(paths: HirePaths, buildId: string): BuildPaths {
  if (!isBuildId(buildId)) throw new Error(`not a build id: ${buildId}`);
  const dir = path.join(paths.root, 'builds', buildId);
  const repos = path.join(dir, 'repos');
  const bodhiRoot = path.join(repos, CREW_ORG);
  return { dir, repos, bodhiRoot, cwd: path.join(bodhiRoot, 'bodhi-code') };
}

/** The bodhi plugin a build runs team-up from, copied out of the account so the sandbox can read it and no run can write it; its hooks run outside the sandbox. */
export function pluginDir(paths: HirePaths): string {
  return path.join(paths.root, 'plugin');
}

/** The document skills, copied the same way. */
export function docsPluginDir(paths: HirePaths): string {
  return path.join(paths.root, 'plugin-docs');
}

/** The localhost port a build run serves its app on, the only one its screenshots may reach. */
export const buildServerPort = (buildId: string): number => 20_000 + (createHash('sha256').update(buildId).digest().readUInt32BE(0) % 20_000);

/** A build run's server port, as `CREW_SERVER_PORT` and `PORT`; nothing for any other run. */
export function serverPortEnv(job: { id: string; kind: string }): Record<string, string> {
  if (job.kind !== 'build') return {};
  const port = String(buildServerPort(job.id));
  return { CREW_SERVER_PORT: port, PORT: port };
}

const isBuildId = (id: string): boolean => /^[A-Za-z0-9-]+$/.test(id);

const listDirs = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
};

/** Removes every build folder under `crewRoot` whose build is not `live`, including ones no build row knows. */
export function sweepBuildDirs(crewRoot: string, live: (buildId: string) => boolean): string[] {
  const removed: string[] = [];
  for (const hire of listDirs(crewRoot)) {
    const builds = path.join(crewRoot, hire, 'builds');
    for (const id of listDirs(builds)) {
      if (isBuildId(id) && live(id)) continue;
      fs.rmSync(path.join(builds, id), { recursive: true, force: true });
      removed.push(id);
    }
  }
  return removed;
}

export function cwdFor(paths: HirePaths, scope: RunScope): string {
  return scope === 'owner' ? paths.owner : paths.circle;
}

export function settingsPathFor(paths: HirePaths, scope: RunScope): string {
  return path.join(paths.run, `settings-${scope}.json`);
}

const TEMP_ROOTS = ['/tmp', '/private/tmp', '/var/folders'];

const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

const under = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** A hire folder under a temp dir loses the cross-hire write boundary, since Bash may write its temp dir. */
export function underTempDir(dir: string, tmpdir: string | undefined): boolean {
  const roots = [...TEMP_ROOTS, ...(tmpdir ? [tmpdir] : [])].flatMap((r) => [r, real(r)]);
  const p = real(dir);
  return roots.some((r) => under(p, r));
}

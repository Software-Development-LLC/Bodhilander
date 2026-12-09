/**
 * Which GitHub reads taint. Only a person outside the org taints, so a repo only org members can write to is
 * clean whatever a bot or app wrote in it. The Hub sends the clean set; until it does, no repo is clean.
 */
import type { GithubAuthFrame, GithubTrustFrame } from './protocol';
import { CREW_ORG } from './gateway/argv';

export class GithubTrust {
  private clean: Set<string> | null = null;
  private at = 0;
  private auth: Omit<GithubAuthFrame, 'type'> | null = null;
  private readonly listeners = new Set<() => void>();

  applyTrust(frame: Pick<GithubTrustFrame, 'cleanRepos' | 'at'>): void {
    if (frame.at < this.at) return;
    this.at = frame.at;
    this.clean = new Set(frame.cleanRepos.map((r) => r.toLowerCase()));
  }

  applyAuth(frame: Omit<GithubAuthFrame, 'type'>): void {
    this.auth = { authorizedAt: frame.authorizedAt, lostAt: frame.lostAt, login: frame.login, authorizeUrl: frame.authorizeUrl };
    for (const l of this.listeners) l();
  }

  isClean(repo: string): boolean {
    const r = repo.toLowerCase();
    return r.startsWith(`${CREW_ORG}/`) && (this.clean?.has(r) ?? false);
  }

  /** The owner's GitHub authorization, or null before the Hub has said. */
  authorization(): Omit<GithubAuthFrame, 'type'> | null {
    return this.auth;
  }

  onAuth(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  clear(): void {
    this.clean = null;
    this.at = 0;
    this.auth = null;
  }
}

export const githubTrust = new GithubTrust();

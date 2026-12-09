/**
 * Tunables the Hub publishes as live settings. Each is read at its point of use, so an edit in Bodhilander
 * applies to the next call with no restart. The code default holds only until the first settings frame.
 */
import type { SettingEntry, SettingValue, SettingsFrame } from './protocol';

export const MACHINE_SETTING_DEFAULTS = {
  'gateway.maxOutputBytes': 64 * 1024 * 1024,
  'gateway.timeoutMs': 10 * 60_000,
  'gateway.tokenReuseMs': 5 * 60_000,
  'gateway.tokenWaitMs': 20_000,
  'webFetch.timeoutMs': 20_000,
  'webFetch.maxBytes': 2 * 1024 * 1024,
  'screenshot.timeoutMs': 30_000,
  'screenshot.maxBytes': 8 * 1024 * 1024,
} as const satisfies Record<string, SettingValue>;

export type MachineSettingKey = keyof typeof MACHINE_SETTING_DEFAULTS;

const sameType = (a: SettingValue, b: SettingValue): boolean => (Array.isArray(a) ? Array.isArray(b) : typeof a === typeof b);

export class LiveSettings {
  private entries: SettingEntry[] = [];
  private at = 0;
  private admin = false;
  private readonly listeners = new Set<() => void>();

  apply(frame: Pick<SettingsFrame, 'entries' | 'at' | 'admin'>): void {
    if (frame.at < this.at) return;
    this.at = frame.at;
    this.entries = frame.entries;
    this.admin = frame.admin === true;
    for (const l of this.listeners) l();
  }

  /** The hire's own value, else the org's, else the code default. A value of the wrong type is ignored. */
  get<K extends MachineSettingKey>(key: K, hireId?: string): (typeof MACHINE_SETTING_DEFAULTS)[K] {
    const fallback = MACHINE_SETTING_DEFAULTS[key];
    const pick = (scope: string) => this.entries.find((e) => e.scope === scope && e.key === key && sameType(e.value, fallback));
    const hit = (hireId ? pick(hireId) : undefined) ?? pick('org');
    return (hit?.value ?? fallback) as (typeof MACHINE_SETTING_DEFAULTS)[K];
  }

  list(): SettingEntry[] {
    return [...this.entries];
  }

  /** Whether the last frame said this machine's owner may edit org scope. */
  isAdmin(): boolean {
    return this.admin;
  }

  received(): boolean {
    return this.at > 0;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  clear(): void {
    this.entries = [];
    this.at = 0;
    this.admin = false;
  }
}

export const liveSettings = new LiveSettings();

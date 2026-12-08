import { describe, expect, test } from 'bun:test';
import { HIRE, crewDb } from '../../__tests__/crew-db';
import { addAllowRule, addChatRule, allowRules, rulesInForce } from '../rules';

describe('rulesInForce', () => {
  test('matches only stored rules the writers themselves would produce', () => {
    const { db } = crewDb();
    addAllowRule(db, HIRE, 'owner', 'Bash(gh pr view:*)', 'r1');
    addAllowRule(db, HIRE, 'owner', 'Bash(gh:*)', 'r2');
    addChatRule(db, HIRE, 'chat:owner', 'Bash(make build:*)');
    addChatRule(db, HIRE, 'chat:owner', 'Bash(ls -la src)');
    addChatRule(db, HIRE, 'chat:owner', 'Bash(gh pr:*)');
    addChatRule(db, HIRE, 'chat:owner', 'Bash(bash:*)');
    addChatRule(db, HIRE, 'chat:owner', 'Read(//etc/passwd)');
    expect(rulesInForce(db, HIRE, 'chat:owner', 'owner')).toEqual(['Bash(gh pr view:*)', 'Bash(ls -la src)']);
  });

  test('an Always rule holds only in the run scope it was saved under', () => {
    const { db } = crewDb();
    expect(addAllowRule(db, HIRE, 'owner', 'Bash(gh pr view:*)', 'r1')).toBe('added');
    expect(rulesInForce(db, HIRE, 'chat:owner', 'owner')).toEqual(['Bash(gh pr view:*)']);
    expect(rulesInForce(db, HIRE, 'chat:owner', 'circle')).toEqual([]);
    expect(addAllowRule(db, HIRE, 'circle', 'Bash(gh pr view:*)', 'r2')).toBe('added');
    expect(addAllowRule(db, HIRE, 'circle', 'Bash(gh pr view:*)', 'r3')).toBe('held');
    expect(rulesInForce(db, HIRE, 'chat:owner', 'circle')).toEqual(['Bash(gh pr view:*)']);
    expect(allowRules(db, HIRE)).toEqual(['Bash(gh pr view:*)']);
  });
});

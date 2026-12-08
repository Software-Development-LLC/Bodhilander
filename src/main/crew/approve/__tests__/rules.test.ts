import { describe, expect, test } from 'bun:test';
import { HIRE, crewDb } from '../../__tests__/crew-db';
import { addAllowRule, addChatRule, rulesInForce } from '../rules';

describe('rulesInForce', () => {
  test('matches only stored rules the writers themselves would produce', () => {
    const { db } = crewDb();
    addAllowRule(db, HIRE, 'Bash(gh pr view:*)', 'r1');
    addAllowRule(db, HIRE, 'Bash(gh:*)', 'r2');
    addChatRule(db, HIRE, 'chat:owner', 'Bash(make build:*)');
    addChatRule(db, HIRE, 'chat:owner', 'Bash(make build fast)');
    addChatRule(db, HIRE, 'chat:owner', 'Bash(gh pr:*)');
    addChatRule(db, HIRE, 'chat:owner', 'Bash(bash:*)');
    addChatRule(db, HIRE, 'chat:owner', 'Read(//etc/passwd)');
    expect(rulesInForce(db, HIRE, 'chat:owner')).toEqual(['Bash(gh pr view:*)', 'Bash(make build fast)']);
  });
});

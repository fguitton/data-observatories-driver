import { expect, test } from 'bun:test';

import { isAuditMutationCall } from '../../../../tooling/eslint-plugin-repo/index.mjs';
import { auditAttention, AUDIT_FAILED } from '../../src/components/operations/auditAttention';
import { groupCounts } from '../../src/components/operations/nav';

test('lost audit entries are listed under Activity with since when, until marked as seen (OPS-44)', () => {
    expect(auditAttention(undefined, false)).toEqual([]);
    expect(auditAttention(null, false)).toEqual([]);
    const many = auditAttention({ count: 3, since: 100 }, false);
    expect(many).toEqual([
        {
            id: 'audit:lost',
            group: 'activity',
            level: 'error',
            title: '3 audit entries could not be written',
            body: 'The actions went ahead, but Activity has no record of them. The gateway log names each one.',
            since: { text: 'The first was lost', at: 100 },
            clear: true
        }
    ]);
    const [one] = auditAttention({ count: 1, since: 100 }, false);
    expect(one?.title).toBe('1 audit entry could not be written');
    expect(one?.body).toBe(
        'The action went ahead, but Activity has no record of it. The gateway log names each one.'
    );
    expect(groupCounts(many)).toEqual({ activity: { count: 1, errors: 1 } });
});

test('a failed check for lost audit entries is said, never shown as all clear', () => {
    expect(auditAttention(undefined, true)).toEqual([
        {
            id: 'audit:failed',
            group: 'activity',
            level: 'warn',
            title: AUDIT_FAILED,
            body: 'Audit entries that could not be written may be missing from this list.'
        }
    ]);
});

// The shapes oxlint hands the `repo/no-audit-mutation` rule.
const id = (name: string) => ({ type: 'Identifier', name });
const member = (object: object, name: string) => ({
    type: 'MemberExpression',
    computed: false,
    object,
    property: id(name)
});
const call = (callee: object, args: object[] = []) => ({
    type: 'CallExpression',
    callee,
    arguments: args
});
const auditsCollection = call(member(id('db'), 'collection'), [
    { type: 'Literal', value: 'audits' }
]);

test('application code may insert and read audit entries, never change or remove them', () => {
    for (const verb of ['update', 'updateOne', 'deleteMany', 'softDelete', 'findOneAndReplace'])
        expect(isAuditMutationCall(call(member(member(id('dbCol'), 'audits'), verb)))).toBe(true);
    expect(isAuditMutationCall(call(member(auditsCollection, 'updateMany')))).toBe(true);
    expect(isAuditMutationCall(call(member(id('audits'), 'drop')))).toBe(true);

    expect(isAuditMutationCall(call(member(member(id('dbCol'), 'audits'), 'insertLog')))).toBe(
        false
    );
    expect(isAuditMutationCall(call(member(auditsCollection, 'find')))).toBe(false);
    expect(isAuditMutationCall(call(member(member(id('dbCol'), 'walls'), 'update')))).toBe(false);
    const other = call(member(id('db'), 'collection'), [{ type: 'Literal', value: 'walls' }]);
    expect(isAuditMutationCall(call(member(other, 'deleteOne')))).toBe(false);
});

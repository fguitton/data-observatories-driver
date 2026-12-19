import { expect, test } from 'bun:test';

import { OPS_GROUPS, opsGroupsFor } from '../../src/components/operations/nav';

// Finding 50: the link says what its page calls itself, as in the prototype (A08: "Activity").
test('the Activity link carries the Activity page name', () => {
    const activity = OPS_GROUPS.find((group) => group.id === 'activity');
    expect(activity?.links).toEqual([{ to: '/admin/audit', label: 'Activity' }]);
});

// Decision 97: operators and administrators reach Trusted publishers; People stays admin-only.
test('Trusted publishers is in Operations for operators and administrators only', () => {
    const links = (role: string) =>
        opsGroupsFor({ role }).flatMap((group) => group.links.map((link) => link.to));
    for (const role of ['operator', 'admin']) expect(links(role)).toContain('/admin/publishers');
    for (const role of ['user', 'superuser']) expect(links(role)).toEqual([]);
    expect(links('operator')).not.toContain('/admin/users');
    expect(links('admin')).toContain('/admin/users');
});

// PLT-62: Trash lives in Operations, for operators and administrators, who empty it by hand.
test('Trash is in Operations for operators and administrators only', () => {
    const links = (role: string) =>
        opsGroupsFor({ role }).flatMap((group) => group.links.map((link) => link.to));
    for (const role of ['operator', 'admin']) expect(links(role)).toContain('/admin/trash');
    for (const role of ['user', 'superuser']) expect(links(role)).not.toContain('/admin/trash');
});

// Decision 111: administrators keep the allowed domains in Settings; operators do not see it.
test('Sign-in settings are in Operations for administrators only', () => {
    const links = (role: string) =>
        opsGroupsFor({ role }).flatMap((group) => group.links.map((link) => link.to));
    expect(links('admin')).toContain('/admin/settings/sign-in');
    for (const role of ['operator', 'user'])
        expect(links(role)).not.toContain('/admin/settings/sign-in');
});

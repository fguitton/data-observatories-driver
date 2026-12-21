import { expect, test } from 'bun:test';

import { divergence, type GraphNode } from '../../src/lib/versionGraph';

const saved = (id: string, parentId: string | null, mergeParentId?: string): GraphNode => ({
    id,
    parentId,
    ...(mergeParentId ? { mergeParentId } : {}),
    isMutableHead: false,
    isAutoSave: false
});
const working = (id: string, parentId: string | null): GraphNode => ({
    id,
    parentId,
    isMutableHead: true,
    isAutoSave: false
});

test('a branch started from a main version counts its own versions ahead and main’s since behind', () => {
    // main: v1 - v2 - v4; branch from v2: v3 - v5
    const nodes = [
        saved('v1', null),
        saved('v2', 'v1'),
        saved('v3', 'v2'),
        saved('v4', 'v2'),
        saved('v5', 'v3')
    ];
    expect(divergence(nodes, 'v4', 'v5')).toEqual({
        known: true,
        base: 'v2',
        ahead: 2,
        behind: 1
    });
    // A branch with no version of its own yet is level with the version it started from.
    expect(divergence(nodes, 'v2', 'v2')).toEqual({ known: true, base: 'v2', ahead: 0, behind: 0 });
});

test('after a merge, main’s merge version has the branch version as its second parent', () => {
    const nodes = [saved('v1', null), saved('v2', 'v1'), saved('v3', 'v1'), saved('m', 'v2', 'v3')];
    expect(divergence(nodes, 'm', 'v3')).toEqual({ known: true, base: 'v3', ahead: 0, behind: 2 });
});

test('a branch whose history reaches a working copy has no known base', () => {
    // Before this change a branch's first version pointed at main's working copy.
    const nodes = [saved('v1', null), working('main-head', 'v1'), saved('b1', 'main-head')];
    expect(divergence(nodes, 'v1', 'b1')).toEqual({
        known: false,
        base: null,
        ahead: 1,
        behind: 1
    });
});

test('a shortcut to an older common ancestor cannot revert a later shared edit', () => {
    const nodes = [
        saved('old', null),
        saved('shared', 'old'),
        saved('later', 'shared'),
        saved('left', 'later', 'old'),
        saved('right', 'shared')
    ];
    for (const order of [nodes, [...nodes].reverse()]) {
        expect(divergence(order, 'left', 'right').base).toBe('shared');
        expect(divergence(order, 'right', 'left').base).toBe('shared');
    }
});

test('criss-cross, incomplete, cyclic and disconnected histories have no safe automatic base', () => {
    const nodes = [
        saved('root', null),
        saved('a', 'root'),
        saved('b', 'root'),
        saved('left', 'a', 'b'),
        saved('right', 'b', 'a'),
        saved('lost', 'root', 'gone'),
        saved('cycle', 'cycle'),
        saved('other', null)
    ];
    for (const tip of ['right', 'lost', 'cycle', 'other'])
        expect(divergence(nodes, 'left', tip)).toMatchObject({ known: false, base: null });
});

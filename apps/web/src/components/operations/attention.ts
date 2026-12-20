import { hasPermission, type Account } from '@repo/db/permissions';
import { queryOptions, useMutation, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';

import type { $adminDevicesList, $adminListWalls } from '~/server/admin.fns';
import { adminDevicesQueryOptions, adminWallsQueryOptions } from '~/server/admin.queries';
import {
    $auditAttention,
    $clearAuditFailures,
    $contentAttention,
    $programHealth
} from '~/server/operations.fns';

import { auditAttention } from './auditAttention';
import { CONTENT_FAILED, contentAttention } from './contentAttention';
import { groupCounts } from './nav';
import { heldAttention, partialCounts, wallAttention, type AttentionItem } from './wallAttention';

export const programHealthQueryOptions = () =>
    queryOptions({
        queryKey: ['program-health'],
        queryFn: () => $programHealth(),
        refetchInterval: 30000,
        retry: false
    });

type Source<T> = { data?: T; isPending: boolean; isError: boolean };
type Wall = Awaited<ReturnType<typeof $adminListWalls>>[number];
type Device = Awaited<ReturnType<typeof $adminDevicesList>>[number];
type Health = Awaited<ReturnType<typeof $programHealth>>;

/**
 * What needs attention in the facility (decision 56), from the data Vizzy holds today: screens
 * enrolled on a wall that are not connected, devices waiting for enrolment, and the programmable
 * services check. Hardware state from OVE-HWM needs the facility API (decisions 17 to 20).
 * `state` is `ready` only once every check answered: a pending check is `loading`, and walls or
 * devices that could not be read are an `error`, never "all clear".
 */
/** Shown on the Facility page and named by the rail's marker when walls or devices fail to load. */
export const ATTENTION_FAILED = 'Could not check the displays and devices';

export function facilityAttention(
    walls: Source<Wall[]>,
    devices: Source<Device[]>,
    health: Source<Health>
) {
    const items: AttentionItem[] = [];
    if (health.isError)
        items.push({
            group: 'execution',
            id: 'program-health',
            level: 'error',
            title: 'Can’t check whether project code can run',
            body: 'New previews and releases with code may fail on this server. Slides already on displays keep showing.',
            recheck: true
        });
    else if (health.data?.state === 'unavailable')
        items.push({
            group: 'execution',
            id: 'program-health',
            level: 'error',
            title: 'Builds unavailable',
            body:
                `New previews and releases with code will fail. Check ${health.data.mode} and its logs. Running displays are unaffected.` +
                (health.data.mode === 'Development Docker'
                    ? ' Start Docker, then run bun run dev:setup.'
                    : ''),
            recheck: true
        });
    else if (health.data?.state === 'busy')
        items.push({
            group: 'execution',
            id: 'program-health',
            level: 'warn',
            title: 'Project code is at capacity',
            body: `Every slot on ${health.data.mode} is in use. New previews wait until one is free.`,
            to: { to: '/admin/capacity' },
            action: 'Investigate'
        });
    if (health.data?.storageIssue)
        items.push({
            group: 'execution',
            id: 'storage-health',
            level: 'error',
            title: 'Media storage needs attention',
            body: health.data.storageIssue,
            to: { to: '/admin/capacity' },
            action: 'Investigate'
        });
    if (health.data?.mail?.delivered === false)
        items.push({
            group: 'execution',
            id: 'sign-in-mail',
            level: 'error',
            title: 'Sign-in email failed',
            body: 'Check the mail settings and connection on this gateway.',
            to: { to: '/admin/capacity' },
            action: 'Investigate'
        });
    const stopped = health.data?.stopped ?? [];
    if (stopped.length)
        items.push({
            group: 'execution',
            id: 'program-engine',
            level: 'error',
            title:
                stopped.length === 1
                    ? `${stopped[0]!.name}: project code stopped`
                    : `Server code stopped for ${stopped.length} projects`,
            body: `${stopped[0]!.reason[0]!.toUpperCase() + stopped[0]!.reason.slice(1)}. This server won’t start ${stopped.length === 1 ? 'it' : 'them'} again until the container engine responds.`,
            to: { to: '/admin/capacity' },
            action: 'Investigate'
        });
    const cannotStart = health.data?.cannotStart;
    if (cannotStart)
        items.push({
            group: 'execution',
            id: 'program-engine-start',
            level: 'error',
            title: 'Project code can’t start on this server',
            body: `${cannotStart.failedProbes} ${cannotStart.failedProbes === 1 ? 'attempt has' : 'attempts have'} failed since ${new Date(cannotStart.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. The server keeps trying, waiting longer each time. Check the container engine.`,
            to: { to: '/admin/capacity' },
            action: 'Investigate'
        });
    const partial = partialCounts(walls.data ?? []);
    if (partial) items.push(partial);
    for (const wall of walls.data ?? []) {
        const item = wallAttention(wall);
        if (item) items.push(item);
        const held = heldAttention(wall);
        if (held) items.push(held);
    }
    const pending = (devices.data ?? []).filter((d) => d.status === 'pending').length;
    if (pending)
        items.push({
            id: 'devices:pending',
            level: 'info',
            title: `${pending} ${pending === 1 ? 'device' : 'devices'} awaiting enrolment`,
            body:
                pending === 1
                    ? 'Enrol it on its display by scanning the code it shows.'
                    : 'Enrol them on their display by scanning the code they show.',
            to: { to: '/admin/devices', search: { status: 'pending' } },
            action: 'Review'
        });
    const order = { error: 0, warn: 1, info: 2 } as const;
    items.sort((a, b) => order[a.level] - order[b.level]);
    const state: 'loading' | 'error' | 'ready' =
        walls.isError || devices.isError
            ? 'error'
            : walls.isPending || devices.isPending || health.isPending
              ? 'loading'
              : 'ready';
    return {
        items,
        /** One count for the rail badge and the list: every item shown under Needs attention. */
        count: items.length,
        state,
        errors: items.filter((i) => i.level === 'error').length,
        warnings: items.filter((i) => i.level === 'warn').length
    };
}

export const contentAttentionQueryOptions = () =>
    queryOptions({
        queryKey: ['content-attention'],
        queryFn: () => $contentAttention(),
        refetchInterval: 30000,
        retry: false
    });

export const auditAttentionQueryOptions = () =>
    queryOptions({
        queryKey: ['audit-attention'],
        queryFn: () => $auditAttention(),
        refetchInterval: 30000,
        retry: false
    });

type RailCounts = ReturnType<typeof groupCounts>;
/** The rail's last answered counts, kept in the shell so a page loading never changes them. */
let lastAnswered: RailCounts | undefined;

/**
 * What the rail's group markers count (flow review 35): each group's count once every check
 * answered, and the last answered counts while checks are loading again, so a badge never
 * flickers between pages. Undefined while nothing has answered yet.
 */
export function railCounts(
    loading: boolean,
    groups: RailCounts,
    last: RailCounts | undefined
): RailCounts | undefined {
    return loading ? last : groups;
}

/**
 * Everything Operations lists under Needs attention, on top of Facility (decision 56): the
 * facility's own items, the programmable services check, Content's (OPS-13) and, for those who
 * may read the audit log, lost audit entries (OPS-44), with each group's count for the rail
 * (OPS-72). Content failing to load is said apart from the facility.
 */
export function useOperationsAttention(user: Account | null | undefined) {
    const walls = useQuery({ ...adminWallsQueryOptions(), refetchInterval: 30000 });
    const devices = useQuery({ ...adminDevicesQueryOptions(), refetchInterval: 30000 });
    const health = useQuery(programHealthQueryOptions());
    const content = useQuery(contentAttentionQueryOptions());
    // Lost audit entries are for those who may read the audit log: Administrators (OPS-44).
    const auditor = hasPermission(user, 'audit.view');
    const audit = useQuery({ ...auditAttentionQueryOptions(), enabled: auditor });
    const clearAudit = useMutation({
        mutationFn: (count: number) => $clearAuditFailures({ data: { count } }),
        onSettled: () => audit.refetch()
    });
    const facility = facilityAttention(walls, devices, health);
    const order = { error: 0, warn: 1, info: 2 } as const;
    const items = [
        ...facility.items,
        ...contentAttention(content.data),
        ...(auditor ? auditAttention(audit.data, audit.isError) : [])
    ].sort((a, b) => order[a.level] - order[b.level]);
    const loading =
        facility.state === 'loading' || content.isPending || (auditor && audit.isPending);
    const rail = railCounts(loading, groupCounts(items), lastAnswered);
    useEffect(() => {
        if (!loading) lastAnswered = rail;
    }, [loading, rail]);
    return {
        items,
        /** Any check still waiting for its first answer. */
        loading,
        /** The facility's checks: walls, devices and the programmable services check. */
        state: facility.state,
        groups: groupCounts(items),
        rail,
        contentState: content.isError
            ? ('error' as const)
            : content.isPending
              ? ('loading' as const)
              : ('ready' as const),
        contentFailed: CONTENT_FAILED,
        recheck: () => void health.refetch(),
        rechecking: health.isFetching,
        /** Mark the lost audit entries shown as seen; a newer loss keeps them listed. */
        clear: () => {
            if (audit.data?.count) clearAudit.mutate(audit.data.count);
        },
        clearing: clearAudit.isPending,
        retry: () => {
            void walls.refetch();
            void devices.refetch();
            void content.refetch();
            if (auditor) void audit.refetch();
        },
        retrying: walls.isFetching || devices.isFetching || content.isFetching || audit.isFetching
    };
}

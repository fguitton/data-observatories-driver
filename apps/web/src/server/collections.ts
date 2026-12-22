import '@tanstack/react-start/server-only';
import { db } from '@repo/db';
import { createCollections } from '@repo/db/collections';
import type { SessionDocument, UserDocument } from '@repo/db/documents';
import { workspaceCollections } from '@repo/db/project-library';

import { JobDocument } from '~/lib/jobs/types';
import type { PortalGrant } from '~/lib/portalTokens';
import { EDITING_HOLDS, type EditingHold } from '~/server/cluster/editingHold';
import { CLUSTER_MEMBERS, type Member, type WallMonitor } from '~/server/cluster/registry';

import type { StoredAccessToken } from './accessTokens';
import type { StoredPreferences } from './accountPreferences';
import { AUDIT_FAILURES, type AuditFailures } from './auditFailures';
import { TimingArchive } from './timingArchive';
import type { Partition } from './workspace/persistence';
import type { Release, Run } from './workspace/runs';
import type { Activity, Head, Stored } from './workspace/store';
import type { Journal } from './workspace/trace';
// ── Typed collection layer ────────────────────────────────────────────────────

export const timingArchive = new TimingArchive(db);
export const dbCol = createCollections(db);

// ── Raw MongoDB collections ───────────────────────────────────────────────────
// Better Auth owns users/sessions write path — kept raw permanently.
// jobs uses Date timestamps and is an infrastructure concern — kept raw.

export type WorkspaceDocuments = {
    releases: Release;
    partitions: Partition;
    journal: Journal;
    runs: Run;
    reviews: import('./workspace/mergeReviews').Review;
    activity: Activity;
    heads: Head;
    objects: Stored;
};
export const collections = {
    captures: db.collection<import('./capture/queue').Job>('versionCaptures'),
    captureWorkers: db.collection<{ _id: string; expires: Date; busy: boolean; problem?: string }>(
        'captureWorkers'
    ),
    editorVisits: db.collection<{ _id: string; scope: string; name: string; expires: Date }>(
        'workspaceEditorVisits'
    ),
    previewSessions: db.collection<import('./workspace/previewSession').PreviewSession>(
        'workspacePreviewSessions'
    ),
    draftPreviews: db.collection<import('./workspace/live').Draft>('workspaceDraftPreviews'),
    portalGrants: db.collection<PortalGrant>('vizzyPortalGrants'),
    workspace: workspaceCollections<WorkspaceDocuments>(db),
    cluster: {
        members: db.collection<Member>(CLUSTER_MEMBERS),
        monitors: db.collection<WallMonitor>('vizzyWallMonitors'),
        holds: db.collection<EditingHold>(EDITING_HOLDS)
    },
    users: db.collection<UserDocument>('user'),
    sessions: db.collection<SessionDocument>('session'),
    jobs: db.collection<JobDocument>('jobs'),
    preferences: db.collection<StoredPreferences>('accountPreferences'),
    accessTokens: db.collection<StoredAccessToken>('accessTokens'),
    auditFailures: db.collection<AuditFailures>(AUDIT_FAILURES),
    publishRequests:
        db.collection<import('./publishRequestStore').StoredPublishRequest>('publishRequests')
} as const;

import { isDeepStrictEqual } from 'node:util';

import type { AuthContext } from '@repo/db/documents';
import { hasPermission } from '@repo/db/permissions';
import { env } from '@repo/env';
import type { ClientSession } from 'mongodb';
import * as Y from 'yjs';

import { objectStore } from '~/lib/assetStorage';
import { canManageExperiments } from '~/lib/authz';
import { projectRoleOf } from '~/lib/projectRole';
import { discover, workspaceSettings } from '~/lib/workspace';
import { z } from '~/lib/zod';
import { logAudit } from '~/server/audit';
import { collections, dbCol } from '~/server/collections';
import { actorFromAuthContext, canEditProject, canPublishProject } from '~/server/projectAuthz';

import { buildRevision } from './build';
import { deployment, serviceControl } from './deployment';
import { deploymentOverview } from './deploymentOverview';
import { document, editFile, merge, resolveFile } from './drafts';
import {
    validateBranch,
    pinnedFiles,
    projectPushPolicy,
    gitHttp,
    history,
    limitedBody
} from './git';
import { gitAccount } from './gitAccess';
import { publicationImpact } from './impact';
import { initializeWorkspace } from './initialize';
import { inputSettings } from './inputs';
import {
    branchDivergence,
    MergeRefused,
    mergeIntoMain,
    type MergeChange,
    type MergeDeps
} from './mergeIntoMain';
import { parameters } from './parameters';
import { program, pin } from './program';
import { landPush } from './pushedMerge';
import { pairPush } from './pushVersion';
import { review } from './review';
import { runsProjectCode, startsTestRuns } from './runAccess';
import { controlTask } from './runs';
import { buildVersion, NoChanges, saveVersion, SourceDecisionRequired } from './saveVersion';
import { openWorkspace, settings, updateSettings } from './settings';
import { repository, WorkspaceError, conflict, digest, editorLimit, type Head } from './store';
import { scheduleFigures } from './versionPreview';
import { workspaceWriteRefusal } from './writeAccess';

let visitIndexes: Promise<unknown> | undefined;
async function visit(project: string, branch: string, email: string) {
    // Presence is advisory and short lived. Do not change the draft revision,
    // create a source head or depend on a browser closing cleanly.
    const visits = collections.editorVisits;
    await (visitIndexes ??= Promise.all([
        visits.createIndex({ expires: 1 }, { expireAfterSeconds: 0 }, {}),
        visits.createIndex({ scope: 1, expires: 1 })
    ]).catch((error) => {
        visitIndexes = undefined;
        throw error;
    }));
    const scope = project + ':' + branch;
    const user = await collections.users.findOne({ email }, { projection: { name: 1 } });
    await visits.updateOne(
        { _id: digest(scope + '/' + email.toLowerCase()) },
        {
            $set: {
                scope,
                name: user?.name?.trim().slice(0, 96) || 'An editor',
                expires: new Date(Date.now() + 90000)
            }
        },
        { upsert: true }
    );
}
const json = (value: unknown, status = 200) =>
    Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
export async function mergeDeps(): Promise<MergeDeps> {
    const { flushLocal, flushPeers } = await import('../yjs/canvasSave');
    const { receiveCanvas } = await import('../yjs/canvasBridge');
    const { runCommitPersistenceTask } = await import('~/lib/busState.persistence');
    const { getCluster } = await import('../cluster/access');
    return {
        workspace: collections.workspace,
        storage: objectStore(),
        commits: {
            insertBranchWorkingCopy: (...args) => dbCol.commits.insertBranchWorkingCopy(...args),
            ensureMainHead: (...args) => dbCol.commits.ensureMainHead(...args),
            workingSetMatches: (...args) => dbCol.commits.workingSetMatches(...args),
            findByProjectStage: (project, stage) =>
                dbCol.commits.findByProjectStage(project, stage),
            readCanvasHead: (id) => dbCol.commits.readCanvasHead(id),
            saveHeadSnapshot: (id, expected, snapshot, checkpoints) =>
                dbCol.commits.saveHeadSnapshot(id, expected, snapshot, checkpoints),
            stageHeadSnapshot: (session, id, expected, snapshot, extra) =>
                dbCol.commits.stageHeadSnapshot(session, id, expected, snapshot, extra)
        },
        versions: dbCol.versions,
        flush: async (id) => (await flushPeers(id)) && (await flushLocal(id)),
        serialize: runCommitPersistenceTask,
        relay: (delta) => {
            getCluster()?.relay(delta);
            receiveCanvas(delta);
        },
        build: async (repo, head, configuration) =>
            (await buildRevision(repo, head, configuration ?? (await settings(repo)))).programs,
        scheduleFigures,
        announce: announceMerge
    };
}

/** What a slide or code save does for people showing main, done once for a merge. */
async function announceMerge(change: MergeChange) {
    const { broadcastToEditorsByCommit, notifyControllersByCommit } =
        await import('~/lib/busState.broadcast');
    const { applySlideList } = await import('~/lib/busState.persistence');
    const { refreshLivePrograms } = await import('../bus/bus.binding');
    const { getCluster } = await import('../cluster/access');
    for (const list of change.slides) {
        const payload = JSON.stringify({
            type: 'slides_updated',
            commitId: list.commitId,
            slides: list.slides,
            revision: list.revision
        });
        broadcastToEditorsByCommit(list.commitId, payload);
        notifyControllersByCommit(list.commitId, payload);
        getCluster()?.relay({ kind: 'slides', commitId: list.commitId, payload });
        applySlideList(list.commitId, list.slides as never, list.revision);
        await refreshLivePrograms(list.commitId, list.changedPrograms);
    }
    if (change.code) {
        const { compileDraft } = await import('./live');
        await compileDraft(
            repository(collections.workspace, objectStore(), change.project),
            change.code
        );
    }
    const { announce } = await import('./studioBus');
    if (change.code)
        announce(change.code._id, { type: 'change', path: '', version: change.code.version });
}
export function summary(head: Head) {
    const files = head.files
        .map((f) => ({ path: f.path, hash: f.hash, size: f.size, revision: f.revision }))
        .sort((a, b) => a.path.localeCompare(b.path));
    return {
        version: head.version,
        lastPush: head.lastPush,
        namedRef: !!head.refName,
        gitHidden: !!head.gitHidden,
        refName:
            head.refName ?? (head._id.includes(':') ? 'legacy-' + head._id.split(':')[1] : 'main'),
        commit: head.commit,
        dirty: head.dirty,
        files,
        entries: discover(
            files.map((f) => f.path),
            new Map(head.files.map((f) => [f.path, f.identity]))
        )
    };
}
export async function workspaceRequest(
    request: Request,
    context: unknown,
    id: string,
    path: string,
    surface: 'workspace' | 'git' = 'workspace'
) {
    const auth = (context as { authContext?: AuthContext })?.authContext ?? {};
    const target = path.replace(/^branches\/[a-f0-9]{32}\//, '');
    if (surface === 'workspace' && target.startsWith('git/'))
        return new Response(null, { status: 404 });
    const operation = surface === 'git' ? 'git' : target.startsWith('files/') ? 'files' : target;
    let recorded = false;
    const audit = {
        record: async (session: ClientSession, details: Record<string, string | boolean> = {}) => {
            await report(new Response(), session, details);
        },
        entry: undefined as string | undefined,
        actorId: undefined as string | undefined,
        tokenId: undefined as string | undefined,
        refused: false,
        refusal: undefined as { branch: string; advice: string } | undefined,
        readOnly: false,
        action: operation
    };
    const response = await handleRequest(request, auth, id, path, audit, surface);
    if (!recorded || !response.ok) await report(response);
    return response;
    async function report(
        response: Response,
        session?: ClientSession,
        details?: Record<string, string | boolean>
    ) {
        const denied = audit.refused || response.status === 401 || response.status === 403;
        // Keep continuous reads off the audit write path. Never store bodies, query strings or Git credentials.
        if (
            session ||
            denied ||
            response.status >= 500 ||
            (!audit.readOnly &&
                ((request.method !== 'GET' && operation !== 'review') || operation === 'program'))
        ) {
            const action = /^[a-z-]{1,32}(?:\/(?:tasks|services))?$/.test(audit.action)
                ? audit.action
                : 'unknown';
            const query = new URL(request.url).searchParams;
            const entry = audit.entry ?? query.get('entry');
            const commit = query.get('commit');
            const wall = query.get('wall');
            await logAudit(
                {
                    action: 'workspace.' + action.replace('/', '.'),
                    authContext: operation === 'git' || audit.tokenId ? null : auth,
                    actorId: audit.actorId,
                    projectId: id,
                    resourceId: id,
                    resourceType: 'project',
                    outcome: denied
                        ? 'denied'
                        : response.ok
                          ? 'success'
                          : response.status >= 500
                            ? 'error'
                            : 'failure',
                    reasonCode: audit.refused
                        ? 'GIT_REF_REFUSED'
                        : response.ok
                          ? null
                          : 'HTTP_' + response.status,
                    executionContext: {
                        request,
                        surface: 'http',
                        operation: action,
                        path:
                            surface === 'git'
                                ? '/api/projects/:projectId/git'
                                : '/api/projects/:projectId/workspace/' + action,
                        details: {
                            ...details,
                            ...audit.refusal,
                            ...(audit.tokenId ? { tokenId: audit.tokenId } : {}),
                            status: response.status,
                            ...(wall && /^[a-zA-Z0-9_-]{1,128}$/.test(wall) ? { wall } : {}),
                            ...(commit && /^[a-f0-9]{24}$/.test(commit) ? { commit } : {}),
                            ...(entry &&
                            /^(application|slide|controller|element)\/[A-Za-z0-9_-]{1,96}$/.test(
                                entry
                            )
                                ? { entry }
                                : {})
                        }
                    }
                },
                session
            );
            if (session) recorded = true;
        }
    }
}
async function handleRequest(
    request: Request,
    auth: AuthContext,
    id: string,
    path: string,
    audit: {
        record: (
            session: ClientSession,
            details?: Record<string, string | boolean>
        ) => Promise<void>;
        entry?: string;
        actorId?: string;
        tokenId?: string;
        refused: boolean;
        refusal?: { branch: string; advice: string };
        readOnly: boolean;
        action: string;
    },
    surface: 'workspace' | 'git'
) {
    try {
        const branch = surface === 'workspace' ? /^branches\/([a-f0-9]{32})\//.exec(path) : null;
        if (branch) path = path.slice(branch[0].length);
        const repo = repository(collections.workspace, objectStore(), id, branch?.[1]);

        const project = await dbCol.projects.findById(id);
        if (!project || project.deletedAt) return json({ error: 'Project unavailable' }, 404);
        const method = request.method;
        const pending: { version?: Awaited<ReturnType<typeof pairPush>> } = {};
        const pair = async (head: Head, session: ClientSession) => {
            pending.version = await pairPush(dbCol, project, head, session);
        };
        const finishPush = async () => {
            const saved = pending.version;
            if (!saved) return;
            scheduleFigures(saved.id);
            // Release the Git worker before compiling. Retry interrupted builds during publication review.
            try {
                const source = repository(
                    collections.workspace,
                    objectStore(),
                    id,
                    saved.branch || undefined
                );
                const result = await buildVersion(
                    await mergeDeps(),
                    source,
                    saved.head,
                    saved.slides,
                    undefined,
                    saved.configuration
                );
                await dbCol.versions.setBuild(saved.id, result);
            } catch (error) {
                console.warn('[Versions] Could not finish push validation', error);
            }
            (await import('./studioBus')).projectUpdate(id, {
                kind: 'version_saved',
                branch: saved.branch
            });
        };
        if (surface === 'workspace' && path === 'presentation' && method === 'GET') {
            if (request.headers.has('authorization')) {
                const user = await gitAccount(request, id, 'presentation');
                if (user instanceof Response) return user;
                audit.actorId = 'user:' + user.email.toLowerCase();
                audit.tokenId = user.tokenId;
            } else {
                const person = actorFromAuthContext(auth);
                if (
                    !auth.user ||
                    auth.device ||
                    auth.portal ||
                    auth.user.impersonatedBy ||
                    !person ||
                    !(await canEditProject(person, id))
                )
                    return json(
                        { error: 'You need edit access to preview this presentation.' },
                        403
                    );
            }
            const { localPresentation } = await import('./presentation');
            return json(await localPresentation(repo, project, new URL(request.url)));
        }
        if (surface === 'git') {
            const user = await gitAccount(request, id, path);
            if (user instanceof Response) return user;
            audit.actorId = 'user:' + user.email.toLowerCase();
            audit.tokenId = user.tokenId;
            let head = await openWorkspace(repo);
            if (
                !head.version &&
                method === 'GET' &&
                path === 'info/refs' &&
                new URL(request.url).searchParams.get('service') === 'git-upload-pack' &&
                !(await repo.refs()).length
            ) {
                // Git advertises refs before it can negotiate a clone. Fetch and
                // ls-remote use this same read service. Never seed receive-pack.
                try {
                    audit.action = 'initialize';
                    head = await initializeWorkspace(
                        repo,
                        head,
                        project,
                        new URL(env.VITE_BASE_URL).origin,
                        (session, source) => audit.record(session, { source, trigger: 'git' }),
                        { id: user.id, name: user.name }
                    );
                } catch (error) {
                    if (!(error instanceof WorkspaceError) || error.status !== 409) throw error;
                    head = await repo.head();
                    if (!head.version && !(await repo.refs()).length) throw error;
                } finally {
                    audit.action = 'git';
                }
            }
            const { announce } = await import('./studioBus');
            const response = await gitHttp(repo, head, request, path, {
                pair,
                by: user.email,
                reopen: async (ref, archived, common, patch) => {
                    if (
                        !user.manage &&
                        projectRoleOf(project, user) !== 'owner' &&
                        archived.origin?.by.toLowerCase() !== user.email.toLowerCase()
                    )
                        throw new WorkspaceError(
                            'Ask the creator or a project owner to restore this experiment in Studio.',
                            403
                        );
                    const candidates = await dbCol.versions.find(
                        { projectId: id, branch: '', sourceCommit: common },
                        { sort: { number: -1 }, limit: 1 }
                    );
                    const next = await (
                        await import('./reopen')
                    ).reopenExperiment(
                        {
                            commits: dbCol.commits,
                            versions: dbCol.versions,
                            workspace: collections.workspace
                        },
                        project,
                        repo,
                        head,
                        ref,
                        archived,
                        candidates,
                        patch,
                        user.email,
                        audit.record,
                        pair
                    );
                    process.__BROADCAST_PROJECTS_CHANGED__?.(id);
                    return next;
                },
                prepareBranch: async (history) =>
                    (await import('./branch')).planGitExperiment(project, user.email, history),
                denied: (ref, advice) => {
                    audit.refused = true;
                    audit.refusal = { branch: ref, advice };
                },
                authorize: (name, empty) =>
                    projectPushPolicy(name, empty, request.headers.get('x-vizzy-import') === '1'),
                // A pushed Git merge of another branch brings its slides (VER-60).
                land: async (landing) => {
                    const landed = await landPush(await mergeDeps(), project, {
                        ...landing,
                        by: user.email,
                        record: (session, details) => audit.record(session, details)
                    });
                    if (landed.archived)
                        announce(id, {
                            type: 'project',
                            update: { kind: 'merged', branch: landed.archived._id.slice(25) }
                        });
                    if (landed.archived)
                        announce(landed.archived._id, {
                            type: 'change',
                            path: '',
                            version: landed.archived.version
                        });
                    if (landed.head.lastPush?.slides?.merged)
                        announce(id, {
                            type: 'project',
                            update: { kind: 'version_saved', branch: landed.head._id.slice(25) }
                        });
                    return landed.head;
                },
                changed: (next) => {
                    announce(next._id, { type: 'change', path: '', version: next.version });
                    announce(id, {
                        type: 'project',
                        update: { kind: 'branch_changed', branch: next._id.slice(25) }
                    });
                }
            });
            await finishPush();
            return response;
        }
        const actor = actorFromAuthContext(auth);
        const author = async () => {
            const row = await collections.users.findOne(
                { email: actor!.email },
                { projection: { _id: 1, name: 1 } }
            );
            return { id: row ? String(row._id) : actor!.email, name: row?.name };
        };
        if (method !== 'GET' && request.headers.get('x-vizzy-workspace') !== '1')
            return json({ error: 'Missing workspace header' }, 403);
        if ((path === 'program' && method === 'GET') || (path === 'call' && method === 'POST'))
            return json(await program(repo, request, auth, path === 'call', audit));
        const refusal = workspaceWriteRefusal({
            mayEdit: !!actor && (await canEditProject(actor, id)),
            mayPublish: !!actor && canPublishProject(actor),
            impersonating: !!auth.user?.impersonatedBy,
            path,
            method
        });
        if (!actor || refusal)
            return json({ error: refusal ?? 'You need edit access to this project.' }, 403);
        const manages = (creator?: string) =>
            canManageExperiments(
                actor,
                !!auth.user?.impersonatedBy,
                projectRoleOf(project, actor) === 'owner' ||
                    creator?.trim().toLowerCase() === actor.email.trim().toLowerCase()
            );
        const branchState = branch ? await repo.head() : null;
        if (branch && !branchState?.version)
            return json(
                {
                    error: 'This experiment no longer exists. Reload to see the current experiments.'
                },
                404
            );
        if (
            branchState?.gitHidden &&
            method !== 'GET' &&
            !['branch-ref', 'recovery-key', 'review', 'releases'].includes(path)
        )
            throw new WorkspaceError(
                'This experiment is archived. Restore it before making changes.',
                409
            );
        if (
            branchState?.origin?.pending &&
            method !== 'GET' &&
            [
                'settings',
                'versions',
                'merge',
                'wall-preview',
                'releases',
                'branches',
                'preview-runtime'
            ].includes(path)
        )
            throw new WorkspaceError(
                'Choose the starting slides in Versions first. Your Git changes are already saved.',
                409
            );
        if (path === 'my-git-refusal' && method === 'GET' && !branch) {
            return json(await dbCol.audits.lastGitRefusal(id, actor.email));
        }
        if (path === 'merge-editors' && method === 'GET' && branch) {
            const main = id + ':',
                experiment = main + branch[1];
            const rows = await collections.editorVisits
                .find(
                    { scope: { $in: [main, experiment] }, expires: { $gt: new Date() } },
                    { projection: { scope: 1, name: 1 } }
                )
                .toArray();
            const names = (scope: string) =>
                rows
                    .filter((row) => row.scope === scope)
                    .map((row) => row.name)
                    .sort();
            return json({ main: names(main), experiment: names(experiment) });
        }
        if (path === 'visit' && method === 'POST') {
            audit.readOnly = true;
            if (branchState?.origin?.automatic && branchState.version === 1) {
                const touched = await collections.workspace.heads.updateOne(
                    { _id: branchState._id, version: 1, gitHidden: { $ne: true } },
                    { $max: { lastVisit: Date.now() } }
                );
                if (!touched.matchedCount) throw conflict();
            }
            if (
                new URL(request.url).searchParams.get('editing') === '1' &&
                auth.user &&
                !auth.user.impersonatedBy
            )
                await visit(id, branch?.[1] ?? '', actor.email);
            return json({ active: true });
        }
        if (path === 'recovery-key' && method === 'POST') {
            if (!auth.user || auth.device || auth.portal || auth.user.impersonatedBy)
                throw new WorkspaceError('Draft recovery locked', 403);
            audit.readOnly = true;
            const { issueRecovery } = await import('./recovery');
            return await issueRecovery(request, actor.email, id + (branch ? ':' + branch[1] : ''));
        }
        if (method === 'POST' && path === 'library-snapshot') {
            const current = await settings(repo);
            const { indexLibrary } = await import('./library');
            const media = await indexLibrary(repo, current.value.library ?? {});
            const hash = await repo.put(
                Buffer.from(JSON.stringify({ media, configVersion: current.version }))
            );
            return json({ hash });
        }
        if (method === 'POST' && path === 'library-preview') {
            const { name, input, hash } = z
                .object({
                    name: z.enum(['#assetInfo', '#assetPart', '#assetTile']),
                    input: z.object({
                        path: z.string().startsWith('library/'),
                        x: z.number().int().optional(),
                        y: z.number().int().optional(),
                        z: z.number().int().optional(),
                        prefetch: z.boolean().optional(),
                        index: z.number().int().nonnegative().optional(),
                        version: z.string().optional(),
                        variant: z
                            .union([z.literal('poster'), z.number().int().positive()])
                            .optional()
                    }),
                    hash: z.string().regex(/^[a-f0-9]{64}$/)
                })
                .parse(JSON.parse((await limitedBody(request, 2048)).toString()));
            audit.readOnly = true;
            const { readBundle } = await import('./runs');
            const { libraryCall } = await import('./library');
            const bundle = await readBundle(repo, hash);
            const current = await settings(repo);
            if (
                bundle.configVersion !== current.version ||
                !current.value.library?.[input.path] ||
                bundle.media?.[input.path]?.id !== current.value.library[input.path]
            )
                throw new WorkspaceError(
                    'Media links changed. Wait for the preview to update, then try again.',
                    409
                );
            return json(await libraryCall(repo, bundle.media, name, input));
        }
        if (method === 'GET' && !branch && path === 'version-preview') {
            audit.readOnly = true;
            const params = new URL(request.url).searchParams;
            const format = project.stages.find((s) => s.id === params.get('format'));
            if (!format) throw new WorkspaceError('Choose a format in this project.', 404);
            const number = z.coerce.number().int().positive().parse(params.get('version'));
            const offset = z.coerce
                .number()
                .int()
                .nonnegative()
                .parse(params.get('offset') ?? 0);
            const { versionPreview } = await import('./versionPreview');
            return json(
                await versionPreview(
                    dbCol,
                    repo,
                    number,
                    format.id,
                    format.layout,
                    offset,
                    params.get('source') === '1',
                    (await import('../capture/read')).historyImage
                )
            );
        }
        if (
            method === 'GET' &&
            !branch &&
            (path === 'version-history' || path === 'version-comparison')
        ) {
            audit.readOnly = true;
            const params = new URL(request.url).searchParams;
            const number = z.coerce.number().int().positive();
            if (path === 'version-history') {
                const before = params.has('before')
                    ? number.parse(params.get('before'))
                    : undefined;
                const selected = params.has('branch')
                    ? z
                          .string()
                          .regex(/^([a-f0-9]{32})?$/)
                          .parse(params.get('branch'))
                    : undefined;
                const limit = params.has('limit') ? number.max(50).parse(params.get('limit')) : 30;
                const page = await dbCol.versions.page(id, before, selected, limit);
                if (before || selected === undefined) return json(page);
                const current = await repo.at(selected || undefined).head();
                const draft = current.gitHidden
                    ? null
                    : {
                          branch: selected,
                          source: current.commit || null,
                          dirty: current.dirty,
                          needsBase: !!current.origin?.pending,
                          base: current.origin?.baseVersion ?? null
                      };
                return json({ ...page, draft });
            }
            const { compareVersions } = await import('./compareVersions');
            return json(
                await compareVersions(
                    dbCol,
                    repo,
                    number.parse(params.get('from')),
                    number.parse(params.get('to')),
                    params.get('path') ?? undefined
                )
            );
        }
        if (method === 'GET' && path === 'publications' && !branch) {
            const params = new URL(request.url).searchParams;
            const format = params.get('format');
            if (!format || !project.stages.some((s) => s.id === format))
                return json({ error: 'Format unavailable' }, 404);
            const before = params.has('before')
                ? z
                      .number()
                      .int()
                      .positive()
                      .parse(Number(params.get('before')))
                : undefined;
            return json(await dbCol.commits.publicationHistory(id, format, before));
        }
        if (method === 'GET' && path === 'branches') {
            const sources = await dbCol.versions.latestSources(id);
            const refs = await repo.refs();
            const starts = new Map(
                (
                    await dbCol.versions.findByIds([
                        ...new Set(
                            refs.flatMap((ref) =>
                                ref.origin?.baseVersion ? [ref.origin.baseVersion] : []
                            )
                        )
                    ])
                )
                    .filter((v) => v.projectId === id)
                    .map((v) => [v.id, v.number])
            );
            const rows = refs.map(
                ({
                    key,
                    name,
                    commit,
                    dirty,
                    gitHidden,
                    origin,
                    description,
                    reopened,
                    version,
                    lastVisit,
                    lastArchive,
                    idleArchive
                }) => ({
                    ...(gitHidden && lastArchive
                        ? {
                              archivedBy: lastArchive.by,
                              archiveReason: lastArchive.reason,
                              archiveTime: lastArchive.at
                          }
                        : gitHidden && idleArchive
                          ? { archiveReason: 'idle', archiveTime: idleArchive }
                          : {}),
                    ...(origin?.automatic &&
                    origin.via === 'studio' &&
                    !gitHidden &&
                    version === 1 &&
                    !dirty &&
                    !sources.changed.has(key ?? '') &&
                    Math.max(origin.at, lastVisit ?? 0) <= Date.now() - 23 * 86400000
                        ? { archiveReview: Math.max(origin.at, lastVisit ?? 0) + 30 * 86400000 }
                        : {}),
                    startedFrom: origin?.baseVersion ? starts.get(origin.baseVersion) : undefined,
                    reopenedFrom: reopened?.number,
                    description,
                    mayManage: !!key && manages(origin?.by),
                    needsBase: !!origin?.pending,
                    creator: origin?.by,
                    key: key ?? '',
                    name,
                    commit,
                    dirty,
                    versioned:
                        !!commit && !dirty && sources.saved.get(key ?? '')?.commit === commit,
                    settingsChanged: sources.changed.has(key ?? ''),
                    archived: !!gitHidden
                })
            );
            if (!rows.some((r) => !r.key))
                rows.unshift({
                    mayManage: false,
                    startedFrom: undefined,
                    reopenedFrom: undefined,
                    needsBase: false,
                    creator: undefined,
                    description: undefined,
                    key: '',
                    name: 'main',
                    commit: '',
                    dirty: false,
                    versioned: false,
                    settingsChanged: sources.changed.has(''),
                    archived: false
                });
            return json(
                rows.sort(
                    (a, b) => Number(!!a.key) - Number(!!b.key) || a.name.localeCompare(b.name)
                )
            );
        }
        if (method === 'GET' && path === 'divergence' && !branch) {
            const format = z.string().min(1).parse(new URL(request.url).searchParams.get('format'));
            return json(await branchDivergence(await mergeDeps(), project, format));
        }
        if (method === 'GET' && path === 'pinned-source') {
            const url = new URL(request.url);
            const commit = z
                .string()
                .regex(/^[a-f0-9]{24}$/)
                .parse(url.searchParams.get('commit'));
            const pin = await collections.workspace.releases.findOne({ _id: commit, project: id });
            if (!pin) throw new WorkspaceError('Unknown project release', 404);
            return json(await pinnedFiles(repo, pin, url.searchParams.get('path')));
        }
        if (method === 'GET' && path === 'impact') {
            const params = new URL(request.url).searchParams;
            const stage = z.string().min(1).max(128).parse(params.get('stage'));
            const action = z.enum(['publish', 'unpublish']).parse(params.get('action'));
            return json(await publicationImpact(id, stage, action));
        }
        if (method === 'GET' && path === 'relaunch')
            return json(await (await import('./relaunch')).earlierReleases(id));
        if (method === 'GET' && path === 'runtime')
            return json(deploymentOverview(await deployment(id, 'overview')));
        if (
            (method === 'GET' && (path === 'run' || path === 'run/logs')) ||
            (method === 'POST' &&
                (path === 'runtime/services' ||
                    path === 'runtime/tasks' ||
                    path === 'runtime/retry'))
        ) {
            if (!runsProjectCode(auth))
                return json({ error: 'Administrator access required' }, 403);
            if (path === 'run/logs') {
                const path = z
                    .string()
                    .regex(/^(?:server\/services|tasks)\/[A-Za-z][A-Za-z0-9_-]*\.ts$/)
                    .parse(new URL(request.url).searchParams.get('path'));
                return json(
                    await (
                        await import('./trace')
                    ).programEvents(collections.workspace.journal, id, path)
                );
            }
            if (method === 'GET') return json(await deployment(id, 'run'));
        }
        if (path === 'runtime/services' && method === 'POST') {
            const input = z
                .object({
                    release: z.string().regex(/^[a-f0-9]{24}$/),
                    name: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/),
                    version: z.uuid().nullable(),
                    requestId: z.uuid(),
                    action: z.enum(['pause', 'resume', 'restart'])
                })
                .strict()
                .parse(JSON.parse((await limitedBody(request, 1024)).toString()));
            const db = collections.workspace;
            const changed = await db.client.withSession((session) =>
                session.withTransaction(
                    async () => {
                        const release = await db.releases.findOne(
                            { _id: input.release, project: id },
                            { session }
                        );
                        if (
                            !release ||
                            !Object.hasOwn(release.services ?? {}, input.name) ||
                            !(await dbCol.projects.taskStage(
                                id,
                                release.stage,
                                input.release,
                                false,
                                session,
                                true
                            ))
                        )
                            throw conflict();
                        const applied = await serviceControl(db.runs, id, input, session);
                        if (applied)
                            await audit.record(session, {
                                service: input.name,
                                release: input.release,
                                action: input.action,
                                requestId: input.requestId
                            });
                        return applied;
                    },
                    { writeConcern: { w: 'majority' } }
                )
            );
            if (!changed) audit.readOnly = true;
            return json({ changed }, changed ? 202 : 200);
        }
        const mutate = <T>(
            details: Record<string, string | boolean>,
            write: (session: ClientSession) => Promise<T>
        ) =>
            collections.workspace.client.withSession((session) =>
                session.withTransaction(
                    async () => {
                        const result = await write(session);
                        await audit.record(session, details);
                        return result;
                    },
                    { writeConcern: { w: 'majority' } }
                )
            );

        if (path === 'confirm-formats' && !branch && method === 'POST') {
            if (
                !auth.user ||
                auth.user.impersonatedBy ||
                auth.device ||
                auth.portal ||
                projectRoleOf(project, actor) !== 'owner'
            )
                return json({ error: 'Only a project owner can confirm these formats.' }, 403);
            const formats = z
                .array(z.string())
                .min(2)
                .parse(JSON.parse((await limitedBody(request, 32768)).toString()));
            await mutate({ action: 'confirm-formats' }, async (session) => {
                if (!(await dbCol.projects.confirmFormats(id, formats, actor.email, session)))
                    throw conflict();
            });
            (await import('./studioBus')).projectUpdate(id, { kind: 'branch_changed', branch: '' });
            return json({ confirmed: true });
        }
        if (path === 'merge-review' && branch && (method === 'GET' || method === 'PUT')) {
            const { getReview, reviewState, shareReview } = await import('./mergeReviews');
            const hash = z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .parse(new URL(request.url).searchParams.get('review'));
            const row = await getReview(collections.workspace, hash, id, branch[1]!);
            if (method === 'GET') return json(reviewState(row));
            const body = z
                .object({
                    revision: z.number().int().nonnegative(),
                    choices: z
                        .array(
                            z.union([
                                z
                                    .object({
                                        key: z.string().max(600),
                                        side: z.enum(['main', 'branch'])
                                    })
                                    .strict(),
                                z
                                    .object({
                                        key: z.string().max(600),
                                        text: z.string().max(256000)
                                    })
                                    .strict()
                            ])
                        )
                        .max(500)
                })
                .strict()
                .parse(JSON.parse((await limitedBody(request, 300000)).toString()));
            const shared = await mutate({ branch: branch[1], review: hash }, async (session) => {
                await repo.assertHead(branchState!, session);
                return shareReview(
                    collections.workspace,
                    row,
                    body.revision,
                    actor.email,
                    body.choices,
                    session
                );
            });
            (await import('./studioBus')).projectUpdate(id, {
                kind: 'merge_state',
                branch: branch[1]!
            });
            return json(shared);
        }
        if (path === 'preview-runtime') {
            const preview = await import('./previewSession');
            const source = repo.branch ? id + ':' + repo.branch : id;
            const canControl = startsTestRuns(auth);
            const canManageInputs = hasPermission(actor, 'inputs.manage');
            if (method === 'GET')
                return json({ ...(await preview.status(source)), canControl, canManageInputs });
            if (method !== 'POST' || !canControl)
                return json(
                    { error: 'Test runs cannot be started while acting as someone else' },
                    403
                );
            const body = preview.control.parse(
                JSON.parse((await limitedBody(request, 32768)).toString())
            );
            if (
                !canManageInputs &&
                (body.action === 'sandbox' || body.action === 'reset' || body.action === 'renew') &&
                (body.action === 'sandbox' || (await preview.status(source)).mode === 'sandbox')
            )
                return json({ error: 'Only people who manage data sources can do this.' }, 403);
            if (body.action === 'renew') {
                audit.readOnly = true;
                return json(await preview.updateSession(source, body));
            }
            return json(
                await mutate({ action: body.action, source }, (tx) =>
                    preview.updateSession(source, body, tx)
                )
            );
        }
        if (path === 'runtime/retry' && method === 'POST') {
            const { run, controlVersion } = z
                .object({
                    run: z.string().regex(/^[a-f0-9]{24}:backend:[A-Za-z0-9_-]{1,128}$/),
                    controlVersion: z.uuid()
                })
                .strict()
                .parse(JSON.parse((await limitedBody(request, 1024)).toString()));
            await mutate({ run, action: 'retry' }, async (session) => {
                if (
                    !(await (
                        await import('./runs')
                    ).retryBackend(collections.workspace.runs, id, run, controlVersion, session))
                )
                    throw conflict();
            });
            return json({ ok: true });
        }
        if (path === 'runtime/tasks' && method === 'POST') {
            const { run, controlVersion, action } = z
                .object({
                    run: z.string().regex(/^[a-f0-9]{24}:task:[A-Za-z][A-Za-z0-9_-]*$/),
                    controlVersion: z.uuid(),
                    action: z.enum(['cancel', 'restart'])
                })
                .strict()
                .parse(JSON.parse((await limitedBody(request, 1024)).toString()));
            await mutate({ run, action }, async (session) => {
                if (
                    !(await controlTask(
                        collections.workspace.runs,
                        id,
                        run,
                        controlVersion,
                        action,
                        session
                    ))
                )
                    throw conflict();
            });
            return json({ ok: true });
        }
        if (path === 'inputs') {
            const admin = hasPermission(actor, 'inputs.manage') && !auth.user?.impersonatedBy;
            let change;
            if (method === 'PUT') {
                if (!admin)
                    return json({ error: 'Only people who manage data sources can do this.' }, 403);
                const { name, enabled } = z
                    .object({ name: z.string(), enabled: z.boolean() })
                    .strict()
                    .parse(JSON.parse((await limitedBody(request, 256)).toString()));
                change = { name, enabled, email: actor.email };
            } else if (method !== 'GET') return json({ error: 'Method not allowed' }, 405);
            const settings = change
                ? await mutate({ name: change.name, enabled: change.enabled }, (session) =>
                      inputSettings(id, change, session)
                  )
                : await inputSettings(id);
            const approved = settings.filter((s) => s.enabled);
            const last = await (
                await import('./feed')
            ).lastKnown(collections.workspace.runs, id, approved);
            return json({
                admin,
                inputs: settings.map(({ name, enabled }) => ({
                    name,
                    enabled,
                    updated: enabled ? last[name]?.updated : undefined
                }))
            });
        }
        const base = await openWorkspace(repo);
        const file = path.startsWith('files/') ? path.slice(6) : '';
        if (method === 'GET') {
            if (path === 'preview-walls' && canPublishProject(actor) && !auth.user?.impersonatedBy)
                return json(
                    (
                        await dbCol.walls.find({
                            allowLivePreview: true,
                            boundSource: { $nin: ['signage', 'live'] }
                        })
                    ).map((w) => ({
                        wall: w.wallId,
                        name: w.name,
                        revision: w.bindingRevision ?? 0,
                        occupied: !!w.boundProjectId
                    }))
                );
            if (path === 'branch-base' && base.origin?.pending) {
                const candidates = base.origin.candidates ?? [];
                const options = candidates.length
                    ? await dbCol.versions.findByIds(candidates)
                    : await dbCol.versions.find(
                          { projectId: id },
                          { sort: { number: -1 }, limit: 64 }
                      );
                return json(
                    options
                        .filter((v) => v.projectId === id)
                        .map((v) => ({
                            id: v.id,
                            number: v.number,
                            message: v.message,
                            match: candidates.includes(v.id)
                        }))
                );
            }
            if (path === 'settings') return json(await settings(repo));
            if (path === 'backgrounds' || path === 'elements') {
                const entries = summary(base).entries.filter(
                    (e) => e.kind === (path === 'elements' ? 'element' : 'slide')
                );
                const sources = await repo.source(
                    base.files.filter((f) => entries.some((e) => e.path === f.path))
                );
                const project = path === 'elements' ? null : await dbCol.projects.findById(id);
                const usage = await Promise.all(
                    (project?.stages ?? [])
                        .filter((s) => !s.archivedAt && s.headCommitId)
                        .map(async (stage) => {
                            const head = await dbCol.commits.findById(stage.headCommitId!);
                            return head?.projectId === id
                                ? head.content.slides.flatMap((slide) =>
                                      slide.program?.kind === 'slide'
                                          ? [
                                                {
                                                    entry: slide.program.name,
                                                    stage: stage.name,
                                                    commit: stage.headCommitId,
                                                    slide: slide.name
                                                }
                                            ]
                                          : []
                                  )
                                : [];
                        })
                );
                return json({
                    version: base.version,
                    usage: usage.flat(),
                    entries: entries.map((e) => {
                        try {
                            return { ...e, fields: parameters(sources.get(e.path) ?? '', e.path) };
                        } catch (error) {
                            return { ...e, fields: {}, error: (error as Error).message };
                        }
                    })
                });
            }
            if (path === 'sessions') return json(await (await import('./live')).sessions(repo));
            if (path === 'tree') {
                const key = branch?.[1] ?? '';
                const latest = await dbCol.versions.latest(id, key);
                const versioned =
                    !!base.commit && !base.dirty && latest?.sourceCommit === base.commit;
                const settingsChanged = !isDeepStrictEqual(
                    latest ? latest.configuration?.value : { sdk: 1, schedules: {} },
                    (await dbCol.versions.configuration(id, key)).value
                );
                if (
                    new URL(request.url).searchParams.has('recovery') &&
                    !auth.user?.impersonatedBy
                ) {
                    const account = await collections.users.findOne(
                        { email: actor.email },
                        { projection: { _id: 1 } }
                    );
                    if (account)
                        return json({
                            ...summary(base),
                            versioned,
                            settingsChanged,
                            scope: digest(String(account._id) + '/' + base._id)
                        });
                }
                return json({ ...summary(base), versioned, settingsChanged });
            }
            if (path === 'activity') {
                const before = Number(
                    new URL(request.url).searchParams.get('before') ?? Number.MAX_SAFE_INTEGER
                );
                if (!Number.isSafeInteger(before) || before < 1)
                    throw new WorkspaceError('Invalid activity cursor');
                return json(await repo.activity(before));
            }
            if (path === 'history') return json(await history(repo, base));
            if (file) {
                const current = base.files.find((f) => f.path === file);
                // A single head snapshot also fences a restore after a remote deletion.
                if (
                    new URL(request.url).searchParams.has('review') &&
                    (!current || current.size > editorLimit)
                )
                    return json({
                        version: base.version,
                        commit: base.commit,
                        lastPush: base.lastPush,
                        movedTo: !current
                            ? base.moves?.find(
                                  (m) =>
                                      m.from === file &&
                                      base.files.some(
                                          (f) => f.path === m.to && f.size <= editorLimit
                                      )
                              )?.to
                            : undefined,
                        unavailable: current ? 'large' : 'deleted'
                    });
                const doc = await document(repo, base, file);
                try {
                    return json({
                        seed: base.commit + ':' + (current!.seed ?? current!.hash),
                        revision: current!.revision ?? current!.hash,
                        pristine: !current!.draft,
                        resolvedBy: current!.resolvedBy,
                        commit: base.commit,
                        lastPush: base.lastPush,
                        version: base.version,
                        text: doc.getText('source').toString(),
                        update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
                    });
                } finally {
                    doc.destroy();
                }
            }
        } else {
            if (path === 'debug' && method === 'POST') {
                const { debugInvocation } = await import('./debug');
                return json(
                    await debugInvocation(
                        repo,
                        JSON.parse((await limitedBody(request, 128000)).toString())
                    )
                );
            }
            const raw = (await limitedBody(request)).toString();
            if (
                path === 'wall-preview' &&
                method === 'POST' &&
                canPublishProject(actor) &&
                !auth.user?.impersonatedBy
            ) {
                const input = z
                    .object({
                        wall: z.string(),
                        revision: z.number().int().nonnegative(),
                        commit: z.string().regex(/^[a-f0-9]{24}$/),
                        slide: z.string(),
                        artifact: z.string().regex(/^[a-f0-9]{64}$/),
                        token: z.string().optional()
                    })
                    .parse(JSON.parse(raw));
                return json(
                    await (
                        await import('./wallPreview')
                    ).previewWall(repo, await mergeDeps(), input, {
                        email: actor.email,
                        signal: request.signal
                    })
                );
            }
            if (path === 'relaunch' && method === 'POST') {
                const input = z
                    .object({
                        wall: z.string(),
                        revision: z.number().int().nonnegative(),
                        commit: z.string().regex(/^[a-f0-9]{24}$/)
                    })
                    .parse(JSON.parse(raw));
                return json(
                    await (
                        await import('./relaunch')
                    ).relaunchWall(id, input, { email: actor.email, signal: request.signal })
                );
            }
            if (path === 'settings' && method === 'PUT') {
                const input = z
                    .object({ version: z.number().int().nonnegative(), value: workspaceSettings })
                    .strict()
                    .parse(JSON.parse(raw));
                return json(
                    await mutate({}, (session) =>
                        updateSettings(repo, base, input.version, input.value, actor.email, session)
                    )
                );
            }
            if (path === 'merge' && method === 'POST' && branch) {
                const { review, choices, manual, reviewRevision, ...expected } = z
                    .object({
                        main: z.number().int(),
                        branch: z.number().int(),
                        review: z
                            .string()
                            .regex(/^[a-f0-9]{64}$/)
                            .optional(),
                        reviewRevision: z.number().int().nonnegative().optional(),
                        manual: z
                            .record(z.string().startsWith('code:').max(600), z.string().max(256000))
                            .optional(),
                        choices: z
                            .record(z.string().max(600), z.enum(['main', 'branch']))
                            .refine((c) => Object.keys(c).length <= 500)
                            .optional()
                    })
                    .strict()
                    .parse(JSON.parse(raw));
                try {
                    const merged = await mergeIntoMain(await mergeDeps(), {
                        project,
                        branch: branch[1],
                        expected,
                        choices,
                        manual,
                        reviewRevision,
                        review,
                        actor: actor.email,
                        author: await author(),
                        record: (session) =>
                            audit.record(session, {
                                event: 'BRANCH_MERGED',
                                branch: branch[1],
                                merged: true
                            })
                    });
                    (await import('./studioBus')).projectUpdate(id, {
                        kind: 'merged',
                        branch: branch[1]!
                    });
                    return json({
                        name: merged.name,
                        versions: merged.versions,
                        code: merged.code
                    });
                } catch (error) {
                    if (error instanceof MergeRefused)
                        return json(
                            {
                                error: error.message,
                                conflicts: error.conflicts,
                                review: error.review,
                                shared: error.shared
                            },
                            409
                        );
                    throw error;
                }
            }
            if (path === 'versions' && method === 'POST') {
                const input = z
                    .object({
                        message: z.string().max(500),
                        sourceDecision: z
                            .string()
                            .regex(/^[a-f0-9]{64}$/)
                            .optional(),
                        /** The format on screen, which names the version's number. */
                        format: z.string().max(100).optional(),
                        head: z
                            .string()
                            .regex(/^[a-f0-9]{24}$/)
                            .optional()
                    })
                    .strict()
                    .parse(JSON.parse(raw));
                const deps = await mergeDeps();
                const key = branch?.[1] ?? '';
                const saved = await saveVersion(deps, {
                    expectedHead: input.head,
                    reportUnchanged: true,
                    sourceDecision: input.sourceDecision,
                    project,
                    branch: key,
                    actor: actor.email,
                    author: await author(),
                    message: input.message,
                    record: (session) =>
                        audit.record(session, { event: 'VERSION_SAVED', branch: key })
                });
                if (!saved) throw new NoChanges();
                if (saved.code)
                    (await import('./studioBus')).announce(saved.code._id, {
                        type: 'change',
                        path: '',
                        version: saved.code.version
                    });
                (await import('./studioBus')).projectUpdate(id, {
                    kind: 'version_saved',
                    branch: key
                });
                const paired = await dbCol.versions.findById(saved.id);
                return json({
                    id: saved.id,
                    number: paired?.number ?? null,
                    git: saved.git,
                    build: saved.build,
                    tree: saved.code ? { ...summary(saved.code), versioned: true } : null
                });
            }
            const body = z
                .object({
                    version: z.number().int(),
                    stageCommit: z
                        .string()
                        .regex(/^[a-f0-9]{24}$/)
                        .optional(),
                    artifact: z.string().optional(),
                    resolve: z.boolean().optional(),
                    revision: z.string().min(1).max(64).optional(),
                    text: z.string().optional(),
                    message: z.string().optional(),
                    update: z.string().optional()
                })
                .parse(JSON.parse(raw));
            const resolving = !!file && method === 'PUT' && body.resolve && body.text !== undefined;
            // Keep the client's optimistic concurrency check. The saved version independently
            // selects the source to build, even when the user reviews an older snapshot again.
            if (!(resolving && body.revision) && body.version !== base.version) throw conflict();
            if (path === 'initialize' && method === 'POST') {
                if (branch || auth.user?.impersonatedBy)
                    return json(
                        { error: 'Stop acting as someone else to add the first code.' },
                        403
                    );
                return json(
                    summary(
                        await initializeWorkspace(
                            repo,
                            base,
                            project,
                            new URL(env.VITE_BASE_URL).origin,
                            (session, source) =>
                                audit.record(session, { source, trigger: 'studio' }),
                            await author()
                        )
                    )
                );
            }
            if (path === 'branch-base' && method === 'PUT' && branch && base.origin?.pending) {
                const { number } = z
                    .object({ number: z.number().int().positive() })
                    .parse(JSON.parse(raw));
                const [version] = await dbCol.versions.find(
                    { projectId: id, number },
                    { limit: 1 }
                );
                if (!version)
                    throw new WorkspaceError('Choose a saved version of this project.', 409);
                const seed = await (
                    await import('./branch')
                ).experimentSeed(project, version, actor.email);
                const next = await mutate(
                    { branch: branch[1], baseVersion: version.id },
                    async (session) => {
                        const updated = await repo.setBase(base, version.id, session);
                        await seed(branch[1]!, session);
                        await pair(updated, session);
                        return updated;
                    }
                );
                (await import('./studioBus')).announce(next._id, {
                    type: 'change',
                    path: '',
                    version: next.version
                });
                (await import('./studioBus')).projectUpdate(id, {
                    kind: 'branch_changed',
                    branch: branch[1]!
                });
                await finishPush();
                return json(summary(next));
            }
            if (path === 'branch-ref' && method === 'PUT') {
                if (!branch || !manages(base.origin?.by))
                    return json(
                        {
                            error: 'Ask the experiment creator, project owner or an authorised operator.'
                        },
                        403
                    );
                const change = z
                    .union([
                        z
                            .object({
                                version: z.number(),
                                name: z.string(),
                                description: z.string().trim().max(280).optional()
                            })
                            .strict(),
                        z.object({ version: z.number(), hidden: z.boolean() }).strict()
                    ])
                    .parse(JSON.parse(raw));
                if ('name' in change) validateBranch(change.name);
                const next = await mutate(
                    {
                        branch: branch[1],
                        previous: base.refName ?? '',
                        event:
                            'hidden' in change
                                ? change.hidden
                                    ? 'BRANCH_ARCHIVED'
                                    : 'BRANCH_RESTORED'
                                : 'BRANCH_RENAMED',
                        ...('name' in change ? { name: change.name } : { hidden: change.hidden })
                    },
                    (session) =>
                        repo.changeRef(
                            base,
                            'hidden' in change && change.hidden
                                ? {
                                      ...change,
                                      archive: { reason: 'manual', by: actor.email, at: Date.now() }
                                  }
                                : change,
                            session
                        )
                );
                (await import('./studioBus')).announce(next._id, {
                    type: 'change',
                    path: '',
                    version: next.version
                });
                (await import('./studioBus')).projectUpdate(id, {
                    kind: next.gitHidden ? 'archived' : 'branch_changed',
                    branch: branch[1]!
                });
                return json(summary(next));
            }
            if (path === 'branches' && method === 'POST') {
                const name = z.object({ name: z.string() }).parse(JSON.parse(raw)).name;
                validateBranch(name);
                if (base.dirty)
                    throw new WorkspaceError(
                        'Save main’s code as a version before branching.',
                        409
                    );
                const key = branch?.[1] ?? '';
                const savedFirst = await saveVersion(await mergeDeps(), {
                    project,
                    branch: key,
                    message: 'Saved before starting ' + name,
                    actor: actor.email,
                    expectedCode: base.version
                });
                const version = savedFirst
                    ? await dbCol.versions.findById(savedFirst.id)
                    : await dbCol.versions.latest(id, key);
                if (!version || (version.sourceCommit ?? '') !== base.commit)
                    throw new WorkspaceError(
                        'Save a version before starting an experiment. Reload if the code changed.',
                        409
                    );
                const seed = await (
                    await import('./branch')
                ).experimentSeed(project, version, actor.email);
                const created = await repo.createNamed(
                    name,
                    {
                        files: base.files,
                        commit: base.commit,
                        pack: base.pack,
                        origin: {
                            via: 'studio',
                            by: actor.email,
                            at: Date.now(),
                            baseVersion: version.id
                        }
                    },
                    async (createdKey, session) => {
                        await repo.assertHead(base, session);
                        await seed(createdKey, session);
                        await audit.record(session, {
                            branch: createdKey,
                            baseVersion: version.id
                        });
                    }
                );
                (await import('./studioBus')).projectUpdate(id, {
                    kind: 'branch_changed',
                    branch: created._id.slice(25)
                });
                return json({ key: created._id.slice(25), name, savedFirst: !!savedFirst });
            }

            if (path === 'review' && method === 'POST' && body.stageCommit)
                return json(await review(await mergeDeps(), repo, base, body.stageCommit));
            if (path === 'draft-build' && method === 'POST') {
                audit.readOnly = true;
                return json(await (await import('./live')).compileDraft(repo, base));
            }
            if (path === 'builds' && method === 'POST')
                return json(await buildRevision(repo, base, await settings(repo)));
            if (path === 'releases' && method === 'POST' && body.stageCommit)
                return json(
                    await pin(
                        repo,
                        await mergeDeps(),
                        auth,
                        body.stageCommit,
                        body.artifact,
                        (session) => audit.record(session, { stageCommit: body.stageCommit! })
                    )
                );
            if (
                file &&
                (method === 'DELETE' ||
                    (method === 'PUT' && body.text !== undefined) ||
                    (method === 'POST' && body.update))
            ) {
                const next =
                    method === 'POST'
                        ? await merge(repo, base, file, body.update!)
                        : resolving
                          ? await resolveFile(
                                repo,
                                base,
                                file,
                                body.text!,
                                actor.email,
                                body.revision
                            )
                          : await editFile(
                                repo,
                                base,
                                file,
                                method === 'DELETE' ? null : body.text!
                            );
                (await import('./studioBus')).announce(next._id, {
                    type: 'change',
                    path: file,
                    version: next.version
                });
                return json(summary(next));
            }
        }
        return json({ error: 'Unknown operation' }, 404);
    } catch (e) {
        if (e instanceof NoChanges && e.author && e.at && e.at >= Date.now() - 60000) {
            const saver = await collections.users.findOne(
                { email: e.author },
                { projection: { name: 1 } }
            );
            const name = saver?.name?.trim();
            return json(
                {
                    error:
                        e.message +
                        (name ? ' ' + name + ' just saved it.' : ' It was just saved.') +
                        ' Later edits stay in the draft.'
                },
                409
            );
        }
        if (e instanceof SourceDecisionRequired)
            return json({ error: e.message, sourceDecision: e.decision }, 409);
        if (e instanceof WorkspaceError) return json({ error: e.message }, e.status);
        if (e instanceof SyntaxError || e instanceof z.ZodError)
            return json({ error: 'Invalid workspace data' }, 400);
        console.warn('[Workspace] Operation failed', e instanceof Error ? e.name : 'error');
        return json({ error: 'Couldn’t finish that. Try again.' }, 500);
    }
}

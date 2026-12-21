import {
    importWorkspaceSettings,
    getWorkspaceSettings,
    saveWorkspaceSettings
} from '@repo/db/config';
import { legacyWorkspaceSettings } from '@repo/db/workspace-settings';
import type { ClientSession, Db } from 'mongodb';

import { workspaceSettings, type Settings, discover } from '~/lib/workspace';

import { prepareCommit } from './git';
import { WorkspaceError, type Repository, type Head } from './store';

const scope = (repo: Repository) => (repo.branch ? repo.id + ':' + repo.branch : repo.id);
export async function settings(repo: Repository) {
    const id = scope(repo);
    let row = await getWorkspaceSettings(id);
    // Pre-existing presentation forks shared main's settings. Snapshot them once.
    if (!row && repo.branch && !(await repo.head()).refName) {
        const previous = await getWorkspaceSettings(repo.id);
        await saveWorkspaceSettings(
            id,
            previous?.value ?? { sdk: 1, schedules: {} },
            0,
            'workspace-migration'
        );
        row = await getWorkspaceSettings(id);
    }
    return {
        version: row?.version ?? 0,
        value: workspaceSettings.parse(row?.value ?? { sdk: 1, schedules: {} })
    };
}

export async function updateSettings(
    repo: Repository,
    base: Head,
    version: number,
    value: Settings,
    email: string,
    session?: ClientSession
) {
    if (base.gitHidden)
        throw new WorkspaceError('Restore this experiment before changing its settings.', 409);
    if (session && base.version) await repo.assertHead(base, session);
    const services = new Set(
        discover(base.files.map((f) => f.path))
            .filter((e) => e.kind === 'service')
            .map((e) => e.name)
    );
    if (Object.keys(value.services ?? {}).some((n) => !services.has(n)))
        throw new WorkspaceError('Select an existing service');
    const tasks = new Set(
        discover(base.files.map((f) => f.path))
            .filter((e) => e.kind === 'task')
            .map((e) => e.name)
    );
    if (
        value.boundTasks?.some((n) => !Object.hasOwn(value.schedules, n)) ||
        Object.keys(value.schedules).some((name) => !tasks.has(name))
    )
        throw new WorkspaceError('Select an existing task');
    if (!(await saveWorkspaceSettings(scope(repo), value, version, email, session)))
        throw new WorkspaceError(
            'Someone else changed these settings. Close and reopen this panel, then save again.',
            409
        );
    return { version: version + 1, value };
}

export async function openWorkspace(repo: Repository, database?: Db) {
    const base = await repo.head();
    const legacy = base.files.find((f) => f.path === 'vizzy.json');
    if (!legacy) return base;
    const raw = (await repo.read(legacy.hash)).toString();
    let value: Settings;
    try {
        const parsed = legacyWorkspaceSettings.parse(JSON.parse(raw));
        value = { sdk: parsed.sdk, schedules: parsed.schedules };
    } catch {
        return base;
    }
    const next = await importWorkspaceSettings(
        scope(repo),
        value,
        async () => {
            const files = base.files.filter((f) => f !== legacy);
            const patch = base.dirty
                ? { files, dirty: true }
                : await prepareCommit(
                      repo,
                      { ...base, files, dirty: true },
                      'Move project schedules into Vizzy settings'
                  );
            return (session) =>
                repo.stage(base, patch, session, { by: 'workspace-migration', path: legacy.path });
        },
        database
    );
    return next ?? base;
}

import { saveWorkspaceSettings } from '@repo/db/config';

import { objectStore } from '~/lib/assetStorage';
import { collections } from '~/server/collections';

import { forkSource } from './git';
import { readBundle } from './runs';
import { settings } from './settings';
import { repository } from './store';
/**
 * A named experiment from a saved version: Git ref and code from the version's pinned code (or
 * its branch's latest), and settings from the same place. Returns the new branch's key.
 */
export async function branchWorkspace(
    project: string,
    commit: string,
    from: string | undefined,
    name: string
) {
    const db = collections.workspace,
        storage = objectStore();
    const pinned = await db.releases.findOne({ _id: commit, project });
    const source = repository(db, storage, project, from);
    const config = pinned
        ? await readBundle(source, pinned.artifact)
        : (await settings(source)).value;
    const created = await forkSource(source, name, pinned ?? undefined);
    const key = created._id.slice(project.length + 1);
    await saveWorkspaceSettings(
        project + ':' + key,
        {
            sdk: config.sdk,
            ...(config.library ? { library: config.library } : {}),
            ...(config.services ? { services: config.services } : {}),
            ...(config.boundTasks ? { boundTasks: config.boundTasks } : {}),
            schedules: config.schedules
        },
        0,
        'presentation-fork'
    );
    return key;
}

import { authMiddleware, operatorMiddleware } from '@repo/auth/tanstack/middleware';
import { db } from '@repo/db';
import { createServerFn } from '@tanstack/react-start';

import { objectStore } from '~/lib/assetStorage';
import { libraryId } from '~/lib/projectLibrary';
import { APP_DATA_DIR, ASSET_DIR } from '~/lib/serverVariables';
import { z } from '~/lib/zod';

import { actorFromAuthContext } from './projectAuthz';
import { emptyTrash, projectTrash, restoreFromTrash, trashList } from './trash';

/** The Trash list in Operations (PLT-62, AUT-61). */
export const $trash = createServerFn({ method: 'POST' })
    .middleware([operatorMiddleware])
    .handler(() => trashList(db));

/** A project's own Trash, in its Media: the project's owners and editors. */
export const $projectTrash = createServerFn({ method: 'POST' })
    .middleware([authMiddleware])
    .validator(libraryId)
    .handler(async ({ context, data }) => {
        const actor = actorFromAuthContext(context);
        if (!actor) throw Error('Only this project’s owners and editors can see its Trash.');
        return projectTrash(db, actor, data);
    });

/** Undo a removal, or Restore: the project's owners and editors, or operators and administrators. */
export const $restoreAsset = createServerFn({ method: 'POST' })
    .middleware([authMiddleware])
    .validator(libraryId)
    .handler(async ({ context, data }) => {
        const actor = actorFromAuthContext(context);
        if (!actor) throw Error('Only this project’s owners and editors can restore it.');
        await restoreFromTrash(db, data, actor);
        return true;
    });

/** Empty Trash by hand: operators and administrators, after confirming the count. */
export const $emptyTrash = createServerFn({ method: 'POST' })
    .middleware([operatorMiddleware])
    .validator(z.object({ count: z.number().int().min(1) }))
    .handler(({ context, data }) =>
        emptyTrash(
            db,
            { directory: ASSET_DIR, dataDir: APP_DATA_DIR, store: objectStore() },
            data.count,
            context.user.email
        )
    );

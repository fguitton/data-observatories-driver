import { authMiddleware, operatorMiddleware } from '@repo/auth/tanstack/middleware';
import { db } from '@repo/db';
import { createServerFn } from '@tanstack/react-start';

import { objectStore } from '~/lib/assetStorage';
import { isAdmin, isOperator } from '~/lib/authz';
import { libraryId } from '~/lib/projectLibrary';
import { APP_DATA_DIR, ASSET_DIR } from '~/lib/serverVariables';
import { z } from '~/lib/zod';

import { actorFromAuthContext, canEditProject } from './projectAuthz';
import { emptyTrash, restoreFromTrash, trashList, trashedProject } from './trash';

/** The Trash list in Operations (PLT-62, AUT-61). */
export const $trash = createServerFn({ method: 'POST' })
    .middleware([operatorMiddleware])
    .handler(() => trashList(db));

/** Undo a removal, or restore from Operations: the project's owners and editors, or operators. */
export const $restoreAsset = createServerFn({ method: 'POST' })
    .middleware([authMiddleware])
    .validator(libraryId)
    .handler(async ({ context, data }) => {
        const project = await trashedProject(db, data);
        if (!project) throw Error('This file is no longer in Trash.');
        const actor = actorFromAuthContext(context);
        const staff = actor && (isOperator(actor.role) || isAdmin(actor.role));
        if (!actor || !(staff || (await canEditProject(actor, project))))
            throw Error('Only this project’s owners and editors can restore it.');
        await restoreFromTrash(db, data, context.user.email);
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

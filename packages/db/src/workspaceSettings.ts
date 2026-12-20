import { config, z } from 'zod';
config({ jitless: true });
export const workspaceSettings = z
    .object({
        sdk: z.literal(1),
        library: z
            .record(
                z
                    .string()
                    .max(160)
                    .regex(/^library\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/),
                z.string().regex(/^[a-f0-9]{24}$/)
            )
            .refine((value) => Object.keys(value).length <= 100, 'Link up to 100 media files.')
            .optional(),
        services: z
            .record(
                z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/),
                z
                    .object({
                        mode: z.enum(['always', 'demand']),
                        warm: z.boolean(),
                        version: z.number().int().min(1).max(65535)
                    })
                    .strict()
            )
            .refine((v) => Object.keys(v).length <= 4, 'Turn on up to four services.')
            .optional(),
        boundTasks: z.array(z.string()).max(200).optional(),
        schedules: z.record(
            z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
            z.number().int().min(60).max(31536000)
        )
    })
    .strict();
export type Settings = z.infer<typeof workspaceSettings>;

// Early files could only set SDK and schedules. Do not activate services or
// remove a file with newer or unrecognised keys on opening a workspace.
export const legacyWorkspaceSettings = workspaceSettings
    .pick({ sdk: true, schedules: true })
    .extend({
        version: z.literal(1),
        schedules: workspaceSettings.shape.schedules.default({})
    })
    .strict();

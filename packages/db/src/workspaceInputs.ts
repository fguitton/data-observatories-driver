import { z } from 'zod';
export const inputCatalog = z
    .array(
        z
            .object({
                name: z
                    .string()
                    .regex(/^[a-z][a-z0-9-]{0,39}$/)
                    .refine((n) => n !== 'constructor'),
                url: z
                    .string()
                    .max(2048)
                    .refine((raw) => {
                        try {
                            const u = new URL(raw);
                            return u.protocol === 'wss:' && !u.username && !u.password && !u.hash;
                        } catch {
                            return false;
                        }
                    }),
                subscribe: z.string().max(4096).optional()
            })
            .strict()
    )
    .max(4)
    .refine((rows) => new Set(rows.map((row) => row.name)).size === rows.length);

export function validInputSetting(key: string, value: unknown) {
    if (key === 'workspace-inputs.catalog') return inputCatalog.safeParse(value).success;
    if (!key.startsWith('workspace-input.')) return true;
    return (
        /^workspace-input\.[a-f0-9]{24}\.[a-z][a-z0-9-]{0,39}$/.test(key) &&
        !key.endsWith('.constructor') &&
        (value === false || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)))
    );
}

// Ordinary main-era rows can lack a counter and start at 1 on the first edit.
export function validConfigVersion(version: unknown) {
    return (
        version === undefined ||
        (typeof version === 'number' &&
            Number.isSafeInteger(version) &&
            version >= 1 &&
            version < Number.MAX_SAFE_INTEGER)
    );
}

import { createHash } from 'node:crypto';

import { inputCatalog } from '../../../../packages/db/src/workspaceInputs';
import { z } from './zod';
export { inputCatalog };
export const bindingDigest = (input: z.infer<typeof inputCatalog>[number]) =>
    createHash('sha256').update(JSON.stringify(input)).digest('hex');
export const inputKey = (id: string, name: string) => 'workspace-input.' + id + '.' + name;

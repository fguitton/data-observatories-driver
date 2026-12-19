import { expect, test } from 'bun:test';

import { canPublishProject } from '../../src/lib/authz';
import { canEditIn } from '../../src/lib/projectRole';
import { workspaceWriteRefusal } from '../../src/server/workspace/writeAccess';

// The project as canEditProject reads it; it decides with canEditIn once the project is loaded.
const project = {
    collaborators: [
        { email: 'owner@example.test', role: 'owner' as const },
        { email: 'editor@example.test', role: 'editor' as const },
        { email: 'viewer@example.test', role: 'viewer' as const }
    ]
};
const people = {
    owner: { email: 'owner@example.test', role: 'user' },
    editor: { email: 'editor@example.test', role: 'user' },
    viewer: { email: 'viewer@example.test', role: 'user' },
    outsider: { email: 'outsider@example.test', role: 'user' },
    operator: { email: 'operator@example.test', role: 'operator' },
    admin: { email: 'admin@example.test', role: 'admin' }
};

test('who may merge into main is exactly who may change main', () => {
    const allowed: string[] = [];
    for (const [name, person] of Object.entries(people)) {
        const access = {
            mayEdit: canEditIn(project, person),
            mayPublish: canPublishProject(person),
            impersonating: false
        };
        const merge = workspaceWriteRefusal({ ...access, path: 'merge', method: 'POST' });
        // Changing main: its code (a file save) and its settings, through the same gate.
        const code = workspaceWriteRefusal({ ...access, path: 'files/app.tsx', method: 'PUT' });
        const settings = workspaceWriteRefusal({ ...access, path: 'settings', method: 'PUT' });
        expect([name, merge]).toEqual([name, code]);
        expect([name, merge]).toEqual([name, settings]);
        expect([name, merge === null]).toEqual([name, access.mayEdit]);
        if (merge === null) allowed.push(name);
    }
    expect(allowed).toEqual(['owner', 'editor', 'admin']);
});

import type { Settings } from '@repo/db/workspace-settings';

import { entryId, discover, type Kind } from '../../../../packages/sdk/discovery';
export { discover, kinds, type Kind } from '../../../../packages/sdk/discovery';
export { workspaceSettings, type Settings } from '@repo/db/workspace-settings';
export function manifest(
    files: Map<string, string>,
    settings: Settings = { sdk: 1, schedules: {} }
) {
    const entries = discover(
        [...files.keys()],
        new Map([...files].map(([path, text]) => [path, entryId(text)]))
    );
    const names = new Set<string>();
    for (const e of entries) {
        const key = e.kind + '/' + e.name;
        if (names.has(key)) throw Error('Duplicate workspace entry ' + key);
        names.add(key);
    }
    for (const name of Object.keys(settings.services ?? {}))
        if (!names.has('service/' + name)) throw Error('Unknown service ' + name);
    for (const task of Object.keys(settings.schedules))
        if (!names.has('task/' + task)) throw Error('Unknown scheduled task ' + task);
    for (const task of settings.boundTasks ?? [])
        if (!Object.hasOwn(settings.schedules, task))
            throw Error('Bound task ' + task + ' needs a schedule');
    return { ...settings, entries };
}
export function scaffold(kind: Kind, name: string) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) throw Error('Use a name beginning with a letter');
    const path = {
        element: 'elements/' + name + '.tsx',
        slide: 'slides/' + name + '/screen.tsx',
        application: 'project/screen.tsx',
        controller: 'project/controller.tsx',
        service: 'server/services/' + name + '.ts',
        backend: 'server/index.ts',
        function: 'server/functions/' + name + '.ts',
        task: 'tasks/' + name + '.ts'
    }[kind];
    const text =
        kind === 'slide'
            ? [
                  "import { defineElement, h, onSlideChange } from '@dsi-icl/vizzy-sdk'",
                  '',
                  'export const parameters = {',
                  "  title: { label: 'Title', default: '" + name + "' },",
                  "  size: { label: 'Font size (vw)', default: 6, min: 1, max: 30 }",
                  '} as const;',
                  '',
                  'export default defineElement(() => {',
                  '  const root = <main style="display:grid;place-items:center;height:100vh;background:#153349;color:white;font:6vw system-ui">' +
                      name +
                      '</main>',
                  '  onSlideChange(({ current }) => {',
                  "    root.textContent = String(current.parameters.title ?? '" + name + "')",
                  "    root.style.fontSize = String(current.parameters.size ?? 6) + 'vw'",
                  '  })',
                  '  return root',
                  '})',
                  ''
              ].join('\n')
            : kind === 'element'
              ? [
                    "import { defineElement, h } from '@dsi-icl/vizzy-sdk'",
                    "export const parameters = { title: { label: 'Title', default: '" +
                        name +
                        "' } } as const;",
                    'export default defineElement(({parameters: values}) => (',
                    '  <main style="display:grid;place-items:center;height:100vh;background:#153349;color:white;font:6vw system-ui">{values?.title ?? parameters.title.default}</main>',
                    '))',
                    ''
                ].join('\n')
              : kind === 'service'
                ? "import type { ServiceEvent } from '@dsi-icl/vizzy-sdk'\nexport default (state: { count?: number }, event: ServiceEvent) => ({ count: (state.count ?? 0) + 1, public: { updated: event.now } })\n"
                : kind === 'backend'
                  ? 'export default (state = {}, event) => ({ ...state, lastEvent: event })\n'
                  : kind === 'task'
                    ? 'export default (job, previous) => ({ runs: (previous?.runs ?? 0) + 1, time: Date.now() })\n'
                    : kind === 'function'
                      ? 'export default (input, state) => ({ input, state, time: Date.now() })\n'
                      : 'import { defineElement, h } from \'@dsi-icl/vizzy-sdk\'\n\nexport default defineElement(() => (\n  <main style="display:grid;place-items:center;height:100vh;background:#153349;color:white;font:6vw system-ui">' +
                        name +
                        '</main>\n))\n';
    return {
        path,
        text: kind === 'slide' || kind === 'element' ? '// @vizzy-id ' + name + '\n' + text : text
    };
}

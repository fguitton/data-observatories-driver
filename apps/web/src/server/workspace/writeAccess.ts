/**
 * Who may write through the workspace API, decided before any route runs: people who may change
 * the project (`canEditProject`), with a few actions only for people who may publish. Merging an
 * experiment into main is a change to main, so it needs exactly what any other change to main
 * needs and nothing more.
 */
export function workspaceWriteRefusal(input: {
    mayEdit: boolean;
    mayPublish: boolean;
    impersonating: boolean;
    path: string;
    method: string;
}) {
    if (!input.mayEdit) return 'You need edit access to this project.';
    if (
        input.method === 'POST' &&
        ['freeze', 'wall-preview', 'relaunch', 'releases'].includes(input.path) &&
        (!input.mayPublish || input.impersonating)
    )
        return 'Only people who can publish this project can do this.';
    return null;
}

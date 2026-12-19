/**
 * The toast after publishing (row 26): it says the Gallery has it now, and Undo puts back what was
 * published before, or withdraws it when nothing was, only while this version is still the one
 * published.
 */
export function publishedNotice(input: {
    projectId: string;
    stageId: string;
    now: string | null;
    before: string | null;
}) {
    return {
        title: 'Published to the Gallery',
        description: input.before
            ? 'Visitors get this version now. Displays showing the earlier one finish it first.'
            : 'Visitors can choose it in the Gallery now.',
        undo: {
            projectId: input.projectId,
            stageId: input.stageId,
            commitId: input.before,
            expectedPublished: input.now
        }
    };
}

import { Button } from '@repo/ui/components/button';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';

import { projectQueryOptions } from '~/server/projects.queries';

/**
 * A project that does not exist and one the person may not open get the same refusal, so the page
 * never tells who can see what. The server answers 404. An unknown page inside a project that has
 * loaded says the page does not exist instead.
 */
export function ProjectUnavailable() {
    const { projectId } = useParams({ strict: false });
    const queryClient = useQueryClient();
    const project = projectId
        ? queryClient.getQueryData(projectQueryOptions(projectId).queryKey)
        : undefined;
    if (projectId && project)
        return (
            <div className="flex flex-col items-start gap-3 px-gutter py-10">
                <h1 className="text-title font-semibold">This page doesn’t exist</h1>
                <p className="text-text-2">
                    The project is still here. This address doesn’t match any of its pages.
                </p>
                <Button
                    nativeButton={false}
                    render={<Link to="/quarry/projects/$projectId" params={{ projectId }} />}
                >
                    Open project overview
                </Button>
            </div>
        );
    return (
        <div className="flex flex-col items-start gap-3 px-gutter py-10">
            <h1 className="text-title font-semibold">This project isn’t available</h1>
            <p className="text-text-2">
                It may have been deleted, or it hasn’t been shared with you. Ask its owner to add
                you.
            </p>
            <Button nativeButton={false} render={<Link to="/quarry" />}>
                Back to projects
            </Button>
        </div>
    );
}

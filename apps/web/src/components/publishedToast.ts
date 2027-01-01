import type { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { publishedNotice } from '~/lib/publishNotice';
import type { PublicationResult } from '~/server/projects';
import { $publishCommit } from '~/server/projects.fns';

/**
 * "Published to the Gallery", with Undo (row 26). Undo happens in this message, so this message
 * says how it went: while it runs, once done, or why it was refused, which stays until closed.
 */
export function showPublished(
    queryClient: ReturnType<typeof useQueryClient>,
    target: { projectId: string; stageId: string },
    published: PublicationResult
) {
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    if (!published.changed) {
        toast.success('Already published to the Gallery');
        return;
    }
    const notice = publishedNotice({ ...target, now: published.now, before: published.before });
    const id = toast.success(notice.title, {
        description: notice.description,
        action: published.now
            ? {
                  label: 'Undo',
                  onClick: (event) => {
                      // Keep this message: it reports the Undo it offered.
                      event.preventDefault();
                      toast.loading('Undoing…', { id, description: undefined, action: undefined });
                      void $publishCommit({ data: notice.undo }).then(
                          () => {
                              toast.success(
                                  notice.undo.commitId
                                      ? 'The earlier release is back in the Gallery.'
                                      : 'Withdrawn from the Gallery.',
                                  { id, duration: 4000 }
                              );
                              void queryClient.invalidateQueries({ queryKey: ['projects'] });
                          },
                          (e: Error) =>
                              toast.error('Couldn’t undo. Nothing changed.', {
                                  id,
                                  description: e.message,
                                  duration: Infinity,
                                  closeButton: true
                              })
                      );
                  }
              }
            : undefined
    });
}

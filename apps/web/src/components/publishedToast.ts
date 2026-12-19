import type { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { publishedNotice } from '~/lib/publishNotice';
import { $publishCommit } from '~/server/projects.fns';

/** "Published to the Gallery", with Undo (row 26). */
export function showPublished(
    queryClient: ReturnType<typeof useQueryClient>,
    published: Parameters<typeof publishedNotice>[0]
) {
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    const notice = publishedNotice(published);
    toast.success(notice.title, {
        description: notice.description,
        action: published.now
            ? {
                  label: 'Undo',
                  onClick: () =>
                      void $publishCommit({ data: notice.undo }).then(
                          () => {
                              toast.success(
                                  notice.undo.commitId
                                      ? 'The earlier release is back in the Gallery.'
                                      : 'Withdrawn from the Gallery.'
                              );
                              void queryClient.invalidateQueries({ queryKey: ['projects'] });
                          },
                          (e: Error) => toast.error(e.message)
                      )
              }
            : undefined
    });
}

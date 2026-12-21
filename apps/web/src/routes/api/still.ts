import { createFileRoute } from '@tanstack/react-router';

import { publishedStill } from '~/server/capture/read';
export const Route = createFileRoute('/api/still')({
    server: { handlers: { GET: ({ request, context }) => publishedStill(request, context) } }
});

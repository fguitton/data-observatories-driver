import { GlobeSimpleIcon } from '@phosphor-icons/react';
import { createFileRoute } from '@tanstack/react-router';

import { WallNotice } from '~/components/wall/WallNotice';

export const Route = createFileRoute('/web-placeholder')({
    head: () => ({
        meta: [{ title: 'Web Placeholder · Vizzy Studio' }]
    }),
    component: WebPlaceholder
});

function WebPlaceholder() {
    return (
        <WallNotice>
            <GlobeSimpleIcon size={64} weight="thin" />
            <p className="text-lg">No URL configured</p>
        </WallNotice>
    );
}

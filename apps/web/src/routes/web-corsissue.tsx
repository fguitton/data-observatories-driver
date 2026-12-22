import { YinYangIcon } from '@phosphor-icons/react';
import { createFileRoute } from '@tanstack/react-router';

import { WallNotice } from '~/components/wall/WallNotice';

export const Route = createFileRoute('/web-corsissue')({
    head: () => ({
        meta: [{ title: 'CORS Issue · Vizzy Studio' }]
    }),
    component: WebNoNet
});

function WebNoNet() {
    return (
        <WallNotice>
            <YinYangIcon size={64} weight="thin" />
            <p className="text-lg">Your target URL is actively rejecting CORS requests</p>
        </WallNotice>
    );
}

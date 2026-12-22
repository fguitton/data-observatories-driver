import { NetworkXIcon } from '@phosphor-icons/react';
import { createFileRoute } from '@tanstack/react-router';

import { WallNotice } from '~/components/wall/WallNotice';

export const Route = createFileRoute('/web-nonet')({
    head: () => ({
        meta: [{ title: 'Network Error · Vizzy Studio' }]
    }),
    component: WebNoNet
});

function WebNoNet() {
    return (
        <WallNotice>
            <NetworkXIcon size={64} weight="thin" />
            <p className="text-lg">An error occured fetch your content</p>
        </WallNotice>
    );
}

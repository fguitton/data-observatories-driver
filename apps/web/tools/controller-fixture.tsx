import { ControllerFrame } from '@repo/ui/components/project-card';
import { createRef } from 'react';
import { createRoot } from 'react-dom/client';

const frame = createRef<HTMLIFrameElement>();
const root = createRoot(document.querySelector('main')!);
const render = (url: string, token: string) =>
    root.render(
        <ControllerFrame
            key={url}
            src={url}
            wallId="room"
            title="Test controller"
            frame={frame}
            token={token}
        />
    );
Object.assign(window, { render });

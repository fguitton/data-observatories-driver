// src/client.tsx
import { StartClient } from '@tanstack/react-start/client';
import { StrictMode } from 'react';
import { hydrateRoot } from 'react-dom/client';

import { ErrorBoundary } from '~/components/ErrorBoundary';

// Browsers offer the Web Crypto API that Vizzy relies on only over HTTPS or at localhost, so say
// that instead of failing on the first call.
if (!window.isSecureContext) {
    const heading = document.createElement('h1');
    heading.textContent = 'Open Vizzy over HTTPS';
    heading.style.cssText = 'font-size: 1.5rem; font-weight: 600; margin-bottom: 0.75rem';
    const text = document.createElement('p');
    text.textContent =
        'Browsers turn off security features that Vizzy needs at plain HTTP addresses. ' +
        'Use an https:// address, or localhost on the machine running Vizzy.';
    const main = document.createElement('main');
    main.style.cssText =
        'font-family: system-ui, sans-serif; max-width: 36rem; margin: 4rem auto; padding: 0 1rem';
    main.append(heading, text);
    document.body.replaceChildren(main);
} else
    hydrateRoot(
        document,
        <StrictMode>
            <ErrorBoundary>
                <StartClient />
            </ErrorBoundary>
        </StrictMode>,
        {
            onCaughtError: (err) => {
                console.error('onCaughtError', err);
            },
            onRecoverableError: (err) => {
                if (
                    err instanceof Error &&
                    err.message.includes('Hydration failed because the server rendered text')
                )
                    console.debug('Hydration failed.');
                else console.error(err);
            },
            onUncaughtError: (err) => {
                console.error(' onCaughtError', err);
            }
        }
    );

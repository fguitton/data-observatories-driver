/**
 * For separately hosted controllers only. Set galleryOrigin in trusted configuration,
 * never from the query string, referrer or an incoming message.
 */
export function connectGalleryController(galleryOrigin, wallId, receive) {
    if (new URL(galleryOrigin).origin !== galleryOrigin || galleryOrigin === 'null' || !wallId)
        throw Error('A Gallery origin and wall are required');
    if (window.parent === window) throw Error('Open this controller from Gallery');
    let channel;
    let retry;
    const request = () => {
        channel?.port1.close();
        const current = new MessageChannel();
        channel = current;
        current.port1.onmessage = ({ data }) => {
            if (
                channel !== current ||
                data?.type !== 'vizzy:controller:grant' ||
                data.wallId !== wallId ||
                typeof data.token !== 'string' ||
                !data.token
            )
                return;
            clearTimeout(retry);
            receive(data.token);
        };
        retry = setTimeout(request, 2000);
        window.parent.postMessage({ type: 'vizzy:controller:ready', wallId }, galleryOrigin, [
            current.port2
        ]);
    };
    request();
    return () => {
        clearTimeout(retry);
        channel?.port1.close();
        channel = undefined;
    };
}

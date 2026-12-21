/** For externally hosted controllers. Pin the Gallery origin in trusted configuration. */
export declare function connectGalleryController(
    galleryOrigin: string,
    wallId: string,
    receive: (token: string) => void
): () => void;

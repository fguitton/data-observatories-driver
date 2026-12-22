import { paintBuiltIn } from './builtInBackgrounds';

export type PaintRequest = {
    background: Parameters<typeof paintBuiltIn>[1];
    position: Parameters<typeof paintBuiltIn>[2];
    layout: Parameters<typeof paintBuiltIn>[3];
};

let canvas: OffscreenCanvas | undefined;

self.onmessage = ({ data }: MessageEvent<PaintRequest>) => {
    const { background, position, layout } = data;
    canvas ??= new OffscreenCanvas(layout.screenWidth, layout.screenHeight);
    if (!canvas.getContext('2d')) throw new Error('Worker canvas unavailable');
    paintBuiltIn(canvas, background, position, layout);
    const image = canvas.transferToImageBitmap();
    self.postMessage(image, { transfer: [image] });
};

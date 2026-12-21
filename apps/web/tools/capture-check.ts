import assert from 'node:assert/strict';

import sharp from 'sharp';

import type { CaptureScene } from '../src/lib/capture';
import { captureTile, startBrowser } from '../src/server/capture/browser';
import { compose } from '../src/server/capture/compose';

const sdk = (
    await Bun.file(new URL('../../../packages/sdk/index.js', import.meta.url)).text()
).replace(/^export /gm, '');
const scene: CaptureScene = {
    layout: { columns: 2, rows: 1, screenWidth: 240, screenHeight: 120 },
    project: 'p',
    commit: 'version',
    slide: 'one',
    slides: [{ id: 'one', name: 'First' }],
    fonts: [],
    now: 1700000000000,
    elapsed: 2000,
    data: { source: 'snapshot', sequence: 3, updated: 1699999999990, value: { votes: 42 } },
    entries: {
        'application/Project': {
            code: `
 ${sdk}
 waitUntilReady(new Promise(resolve=>{
 subscribe('*',async data=>{
 if(data.votes!==42||(await publicState()).votes!==42||serverNow()!==1700000000000)throw Error();
 document.body.style.background=vizzyContext.col===0?'#f00':'#00f';
 resolve();
 });
 }));
 `
        }
    },
    layers: [
        {
            type: 'text',
            numericId: 1,
            config: {
                cx: 240,
                cy: 60,
                width: 80,
                height: 80,
                visible: true,
                scaleX: 1,
                scaleY: 1,
                rotation: 0,
                zIndex: 1
            },
            textHtml: '<div style="height:48px;background:#0f0"></div>'
        } as CaptureScene['layers'][number]
    ]
};
const blocked = async (): Promise<never> => {
    throw Error('Unexpected resource');
};
const browser = await startBrowser();
try {
    const result = await compose(scene.layout, (col, row) =>
        captureTile(browser, scene, col, row, { asset: blocked, media: blocked })
    );
    const pixels = await sharp(result.image).raw().toBuffer();
    for (const [x, channel] of [
        [5, 0],
        [239, 1],
        [240, 1],
        [475, 2]
    ]) {
        const offset = (60 * 480 + x) * 3;
        assert.ok(
            pixels[offset + channel] > 200,
            'Unexpected colour at ' + x + ' ' + pixels.subarray(offset, offset + 3).toString('hex')
        );
    }
    const overlay: CaptureScene = {
        ...scene,
        program: { kind: 'slide', name: 'Background' },
        entries: {
            'slide/Background': { code: "document.body.style.background='#00f'" },
            'element/Box': {
                code: 'document.body.style.background=vizzyContext.parameters.colour',
                defaults: { colour: '#0f0' }
            }
        },
        layers: [
            {
                type: 'web',
                numericId: 2,
                url: 'vizzy:element/Box',
                config: scene.layers[0].config
            } as CaptureScene['layers'][number]
        ]
    };
    const tile = await sharp(
        await captureTile(browser, overlay, 1, 0, { asset: blocked, media: blocked })
    )
        .raw()
        .toBuffer();
    assert(
        tile[(60 * 240 + 3) * 3 + 1] > 240 && tile[(60 * 240 + 110) * 3 + 2] > 240,
        'Program element and slide background must be composited'
    );
    const denied = {
        ...scene,
        entries: {
            'application/Project': {
                code: `vizzyPort.start();vizzyPort.postMessage({id:'1',name:'#dispatch',input:'vote'});`
            }
        }
    };
    await assert.rejects(
        captureTile(browser, denied, 0, 0, { asset: blocked, media: blocked }),
        /unavailable data/
    );
    const external = {
        ...scene,
        entries: {},
        layers: [{ ...scene.layers[0], type: 'image', url: 'https://example.invalid/tracker.png' }]
    } as CaptureScene;
    await assert.rejects(captureTile(browser, external, 0, 0, { asset: blocked, media: blocked }));
    console.log('Dual display projection, SDK snapshot, seam, external and write isolation OK');
} finally {
    await browser.close();
}

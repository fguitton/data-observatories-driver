/// <reference types="bun" />
// Run from the repository root with bun apps/web/tools/wall-animation-bench.ts
// Compare style delivery only. Culling, transport and video decode are outside this measurement.
import { chromium } from 'playwright';

const browser = await chromium.launch({ executablePath: Bun.argv[2] });
try {
    for (const count of [8, 64])
        for (const mode of ['inline', 'variable', 'timeline'] as const) {
            const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
            const cdp = await page.context().newCDPSession(page);
            await cdp.send('Performance.enable');
            const metrics = async () =>
                Object.fromEntries(
                    (await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value])
                );
            await page.evaluate(
                ({ count, mode }) => {
                    document.head.innerHTML =
                        '<style>@keyframes move {0%,100%{transform:translate3d(0px,0,0) rotate(0deg);opacity:1}50%{transform:translate3d(60px,0,0) rotate(20deg);opacity:.4}}.variable{animation:move 2s cubic-bezier(.333333,0,.666667,1) var(--delay,0ms) infinite paused}</style>';
                    const nodes = Array.from({ length: count }, (_, i) => {
                        const el = document.createElement('div');
                        el.style.cssText =
                            'position:absolute;width:144px;height:80px;background:#195570;color:white;font:24px sans-serif;left:' +
                            (i % 8) * 230 +
                            'px;top:' +
                            Math.floor(i / 8) * 128 +
                            'px';
                        el.innerHTML = '<b>Wall layer</b> ' + i;
                        el.className = mode;
                        document.body.append(el);
                        return el;
                    });
                    const start = Number(document.timeline.currentTime);
                    if (mode === 'timeline')
                        for (const el of nodes) {
                            const first = {
                                transform: 'translate3d(0px,0,0) rotate(0deg)',
                                opacity: 1
                            };
                            const animation = el.animate(
                                [
                                    first,
                                    {
                                        transform: 'translate3d(60px,0,0) rotate(20deg)',
                                        opacity: 0.4
                                    },
                                    first
                                ].map((f) => ({
                                    ...f,
                                    easing: 'cubic-bezier(.333333,0,.666667,1)'
                                })),
                                { duration: 2000, iterations: Infinity }
                            );
                            animation.startTime = start;
                        }
                    const samples: number[] = [];
                    Object.assign(window, { samples });
                    function draw(time: number) {
                        const ms = time - start;
                        if (mode === 'variable')
                            document.body.style.setProperty('--delay', -ms + 'ms');
                        if (mode === 'inline')
                            for (const el of nodes) {
                                const t = 1 - Math.abs((ms % 2000) - 1000) / 1000,
                                    k = t * t * (3 - 2 * t);
                                el.style.transform =
                                    'translate3d(' + 60 * k + 'px,0,0) rotate(' + 20 * k + 'deg)';
                                el.style.opacity = String(1 - 0.6 * k);
                            }
                        samples.push(time);
                        requestAnimationFrame(draw);
                    }
                    requestAnimationFrame(draw);
                },
                { count, mode }
            );
            await page.waitForFunction(
                () => (window as unknown as { samples: number[] }).samples.length >= 40
            );
            const before = await metrics();
            const stats = await page.evaluate(async () => {
                const times = (window as unknown as { samples: number[] }).samples;
                times.length = 0;
                const x = () =>
                    new DOMMatrix(getComputedStyle(document.body.firstElementChild!).transform).m41;
                const positions = [x()];
                for (let i = 0; i < 6; i++) {
                    await new Promise((r) => setTimeout(r, 400));
                    positions.push(x());
                }
                const gaps = times
                    .slice(1)
                    .map((time, i) => time - times[i])
                    .sort((x, y) => x - y);
                return {
                    frames: times.length,
                    p95: gaps[Math.floor(gaps.length * 0.95)],
                    change: Math.max(...positions) - Math.min(...positions)
                };
            });
            const after = await metrics();
            // Count distinct compositor images while rAF cannot run. Keep capture
            // outside the cost measurement and discard the images after this page.
            const captures: { at: number; image: string }[] = [];
            cdp.on('Page.screencastFrame', ({ sessionId, data, metadata }) => {
                if (metadata.timestamp)
                    captures.push({ at: 1000 * metadata.timestamp, image: data });
                void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
            });
            await cdp.send('Page.startScreencast', {
                format: 'jpeg',
                quality: 55,
                maxWidth: 480,
                maxHeight: 270
            });
            await page.waitForTimeout(350);
            const stall = await page.evaluate(() => {
                const from = Date.now();
                const deadline = performance.now() + 500;
                while (performance.now() < deadline) {
                    /* Deliberate main-thread stall on this fixture only. */
                }
                return { from, to: Date.now() };
            });
            await page.waitForTimeout(200);
            await cdp.send('Page.stopScreencast');
            const changes = (from: number, to: number) =>
                new Set(captures.filter((c) => c.at > from && c.at < to).map((c) => c.image)).size;
            if (!stats.frames || stats.change < 1)
                throw Error('Animation failed to advance: ' + mode);
            const cost = (key: string) =>
                +(((after[key] - before[key]) * 1000) / stats.frames).toFixed(3);
            console.log(
                JSON.stringify({
                    count,
                    mode,
                    frames: stats.frames,
                    p95: +stats.p95.toFixed(1),
                    scriptMs: cost('ScriptDuration'),
                    styleMs: cost('RecalcStyleDuration'),
                    taskMs: cost('TaskDuration'),
                    movingImagesDuringStall:
                        changes(stall.from - 300, stall.from) > 1
                            ? changes(stall.from + 50, stall.to - 50)
                            : null
                })
            );
            await page.close();
        }
} finally {
    await browser.close();
}

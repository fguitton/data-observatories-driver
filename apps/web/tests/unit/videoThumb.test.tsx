import { expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { VideoThumb, videoDuration } from '../../src/components/media/VideoThumb';

// Flow review 30: a video with no prepared still shows its first frame and its length.
test('a video card shows the first frame and a duration badge, not a checkerboard', () => {
    const html = renderToStaticMarkup(<VideoThumb url="wave.webm" duration={12.4} />);
    expect(html).toContain('<video');
    expect(html).toContain('src="/api/assets/wave.webm#t=0.1"');
    expect(html).toContain('preload="metadata"');
    expect(html).toContain('>0:12<');
    expect(renderToStaticMarkup(<VideoThumb url="a.mp4" previewUrl="a.jpg" />)).not.toContain(
        '<video'
    );
    expect(videoDuration(3725)).toBe('1:02:05');
});

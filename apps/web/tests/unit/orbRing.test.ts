import { expect, test } from 'bun:test';

import { orbRingText } from '@repo/ui/components/morphing-dialog';

// Flow review 22: the ring says Resume and the title in whole copies, never a cut word.
test('the orb ring holds whole copies of Resume and the title', () => {
    expect(orbRingText('Screen')).toBe('RESUME SCREEN • RESUME SCREEN • ');
    expect(orbRingText('Wall Calibration')).toBe('RESUME WALL CALIBRATION • ');
});

test('a long title is shortened to one copy that fits', () => {
    const ring = orbRingText('Atlantic tides and the coast of Brittany, 1900–2020');
    expect(ring).toBe('RESUME ATLANTIC TIDES AND THE CO… • ');
    expect(ring.length).toBeLessThanOrEqual(36);
});

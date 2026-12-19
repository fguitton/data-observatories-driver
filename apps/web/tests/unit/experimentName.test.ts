import { describe, expect, test } from 'bun:test';

import { suggestExperimentName } from '../../src/lib/experimentName';

describe('suggestExperimentName (flow review 24)', () => {
    test('suggests the person and an idea, in words Git accepts', () => {
        expect(suggestExperimentName({ name: 'Demo Éditor', email: 'e@x.org' }, [])).toBe(
            'demo-editor/idea'
        );
    });
    test('numbers past experiments that already have the name', () => {
        expect(
            suggestExperimentName({ name: 'Demo editor', email: 'e@x.org' }, [
                'demo-editor/idea',
                'Demo-editor/idea-2'
            ])
        ).toBe('demo-editor/idea-3');
    });
    test('uses the email when there is no name', () => {
        expect(suggestExperimentName({ name: ' ', email: 'ana.b@x.org' }, [])).toBe('ana-b/idea');
    });
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// On short screens (a foldable iPhone, a phone held sideways) the card editor's
// footer was clipped: the body had its own 60vh cap, and header + body + footer
// added up to more than the modal's max-height.
const css = readFileSync(resolve(import.meta.dirname, '..', 'shared.css'), 'utf-8')
    .replace(/\/\*[\s\S]*?\*\//g, '');

const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp('(?:^|\\n)' + escaped + '\\s*\\{([^}]*)\\}'))[1];
};

describe('card editor on short screens', () => {
    it('lets only the body shrink, so the footer stays inside the modal', () => {
        expect(rule('.card-editor-modal')).toContain('flex-direction: column');
        expect(rule('.card-editor-modal')).toContain('max-height: 90dvh');
        expect(rule('.card-editor-body')).toContain('min-height: 0');
        expect(rule('.card-editor-body')).not.toContain('max-height');
        expect(rule('.card-editor-header')).toContain('flex-shrink: 0');
        expect(rule('.card-editor-footer')).toContain('flex-shrink: 0');
    });

    it('puts the image beside the fields on wide, short touch screens', () => {
        expect(css).toContain('@media (min-width: 660px) and (max-height: 750px) and (pointer: coarse)');
    });
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// The dropdowns hide the native arrow and draw their own as a background image.
// A `background` shorthand that outranks it erases the image and leaves no arrow
// at all. Comments are stripped because they name these same declarations.
const css = readFileSync(resolve(import.meta.dirname, '..', 'shared.css'), 'utf-8')
    .replace(/\/\*[\s\S]*?\*\//g, '');

const rulesFor = (selector) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selectors]) => selectors.split(',').some(s => s.trim() === selector))
    .map(([, , body]) => body);

describe('custom select arrows', () => {
    // Scoped selectors: #dynamic-theme sets `background` on a bare `select`.
    it.each(['.filters select', '.card-editor-modal .card-editor-select'])('%s draws its own arrow', (selector) => {
        const drawn = rulesFor(selector).filter(b => /(^|[\s;])appearance:\s*none/.test(b));
        expect(drawn).toHaveLength(1);
        expect(drawn[0]).toMatch(/background-image:\s*url\(/);
        expect(drawn[0]).toMatch(/padding-right:/);
    });

    it('no card editor select rule uses the background shorthand', () => {
        const rules = [
            ...rulesFor('.card-editor-modal .card-editor-select'),
            ...rulesFor('.card-editor-modal .card-editor-select:focus'),
        ];
        const colored = rules.filter(b => /background-color:/.test(b));
        expect(colored).toHaveLength(2);
        rules.forEach(b => expect(b).not.toMatch(/(^|[\s;])background:/));
    });
});

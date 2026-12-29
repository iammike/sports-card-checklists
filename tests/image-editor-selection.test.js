import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

describe('mobile image editor text selection', () => {
    it('disables selection in the editor while keeping the rotation input selectable', () => {
        const css = readFileSync(resolve(import.meta.dirname, '..', 'shared.css'), 'utf-8')
            .replace(/\/\*[\s\S]*?\*\//g, '');
        const media = css.match(/@media \(max-width: 600px\), \(pointer: coarse\), \(any-pointer: coarse\)\s*\{((?:[^{}]*\{[^{}]*\}\s*)+)\}/);
        expect(media).not.toBeNull();
        const modal = media[1].match(/\.image-editor-backdrop\s+\.image-editor-modal\s*\{([^}]*)\}/);
        const input = media[1].match(/\.image-editor-rotation-input\s*\{([^}]*)\}/);
        expect(modal).not.toBeNull();
        expect(input).not.toBeNull();
        for (const prefix of ['', '-webkit-']) {
            expect(modal[1]).toMatch(new RegExp(`(?:^|[;\\s])${prefix}user-select:\\s*none\\s*;`));
            expect(input[1]).toMatch(new RegExp(`(?:^|[;\\s])${prefix}user-select:\\s*text\\s*;`));
        }
    });
});

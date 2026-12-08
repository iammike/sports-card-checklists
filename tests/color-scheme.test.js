import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// A browser that matches the system dark mode darkened some owned cards and
// not others on a light checklist: the page never declared a colour scheme, so
// the browser's auto-dark pass guessed element by element. "only light" opts
// the page out; a bare "light" leaves it eligible, so the keyword is pinned.

const read = (file) => readFileSync(resolve(import.meta.dirname, '..', file), 'utf-8');
const stripComments = (text) => text.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '');

describe('pages declare a colour scheme', () => {
    it.each(['index.html', 'checklist.html'])('%s ships an "only light" color-scheme meta', (file) => {
        const metas = [...stripComments(read(file)).matchAll(/<meta\s+name="color-scheme"\s+content="([^"]*)"/g)];
        expect(metas).toHaveLength(1);
        expect(metas[0][1]).toBe('only light');
    });

    it('shared.css declares only light on :root', () => {
        const css = stripComments(read('shared.css'));
        const firstRoot = css.match(/:root\s*\{([^}]*)\}/);
        expect(firstRoot).not.toBeNull();
        expect(firstRoot[1]).toMatch(/(^|[;{\s])color-scheme:\s*only\s+light\s*;/);
    });
});

describe('dark checklist themes keep the light declaration', () => {
    // Undeclared, browsers drew dark themes with light UA defaults; declaring
    // "dark" would flip default text and control colours under styles that
    // hardcode light backgrounds. So the theme must not override it.
    it('_applyTheme emits no color-scheme for a dark theme', () => {
        document.body.innerHTML = '<style id="dynamic-theme"></style>';
        const engine = Object.create(globalThis.ChecklistEngine.prototype);
        engine.config = { theme: { darkTheme: true } };
        engine._applyTheme();
        const css = document.getElementById('dynamic-theme').textContent;
        expect(css.length).toBeGreaterThan(0);
        expect(stripComments(css)).not.toMatch(/color-scheme/);
        document.body.innerHTML = '';
    });
});

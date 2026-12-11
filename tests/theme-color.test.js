import { describe, it, expect, beforeEach } from 'vitest';

const ChecklistEngine = globalThis.ChecklistEngine;

// Safari tints its own toolbars - the side bar on a phone held sideways - from
// <meta name="theme-color">. Without one it drew a white bar beside a dark
// checklist, since a dark theme's background is a gradient it cannot sample.

function applyTheme(theme) {
    if (!document.getElementById('dynamic-theme')) {
        const style = document.createElement('style');
        style.id = 'dynamic-theme';
        document.head.appendChild(style);
    }
    const engine = Object.create(ChecklistEngine.prototype);
    engine.config = { theme };
    engine._applyTheme();
    const metas = document.querySelectorAll('meta[name="theme-color"]');
    expect(metas.length).toBe(1);
    return metas[0].content;
}

describe('the browser toolbar colour', () => {
    beforeEach(() => document.querySelectorAll('meta[name="theme-color"]').forEach(m => m.remove()));

    it('is the middle of a dark theme gradient', () => {
        // Washington: #5a1414 into #1a1a1a
        expect(applyTheme({ darkTheme: true, darkColor: '#5a1414' })).toBe('#3a1717');
    });

    it('matches the light page background on a light theme', () => {
        expect(applyTheme({ primaryColor: '#667eea', darkColor: '#764ba2' })).toBe('#f5f5f5');
    });

    // Safari 26 ignores theme-color and samples the page background instead
    it('gives the page root the same solid colour', () => {
        applyTheme({ darkTheme: true, darkColor: '#5a1414' });
        const css = document.getElementById('dynamic-theme').textContent;
        expect(css).toMatch(/html \{ background-color: #3a1717; \}/);
    });

    it('falls back to near-black for a dark theme without a usable colour', () => {
        expect(applyTheme({ darkTheme: true, darkColor: 'maroon' })).toBe('#1a1a1a');
    });

    it('updates the one tag when the theme changes, rather than adding another', () => {
        applyTheme({ darkTheme: true, darkColor: '#5a1414' });
        expect(applyTheme({ primaryColor: '#667eea' })).toBe('#f5f5f5');
    });
});

describe('the index page toolbar colour', async () => {
    const { readFileSync } = await import('fs');
    const { resolve } = await import('path');
    const html = readFileSync(resolve(import.meta.dirname, '..', 'index.html'), 'utf-8');
    const noComments = html.replace(/\/\*[\s\S]*?\*\//g, '');

    // Its body is a fixed gradient, #1a1a2e into #16213e; this is the midpoint.
    it('sets the same solid colour on the root and in theme-color', () => {
        expect(noComments.match(/html\s*\{\s*background-color:\s*(#[0-9a-f]{6});/i)?.[1]).toBe('#181e36');
        const metas = [...html.matchAll(/<meta name="theme-color" content="([^"]+)">/g)];
        expect(metas.length).toBe(1);
        expect(metas[0][1]).toBe('#181e36');
    });
});

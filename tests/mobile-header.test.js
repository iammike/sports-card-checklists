import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// On a phone the nav bar was a 24px logo glyph and a 20px hamburger, and a
// checklist's title shrank to 1.8em - smaller than its own stat numbers. jsdom
// computes no layout, so these pin the source; the change was checked at 390px
// in real Chrome.

// Comments stripped: the rationale comments name the very declarations asserted.
const css = readFileSync(resolve(import.meta.dirname, '..', 'shared.css'), 'utf-8')
    .replace(/\/\*[\s\S]*?\*\//g, '');

// Every @media block with this exact condition, concatenated - the sheet has
// several (max-width: 600px) blocks. Braces are balanced by hand, since each
// block holds nested rules.
function mediaBlock(condition) {
    const head = `@media ${condition} {`;
    const blocks = [];
    for (let start = css.indexOf(head); start > -1; start = css.indexOf(head, start + 1)) {
        let depth = 0;
        for (let i = css.indexOf('{', start); i < css.length; i++) {
            if (css[i] === '{') depth++;
            else if (css[i] === '}' && --depth === 0) { blocks.push(css.slice(start + head.length, i)); break; }
        }
    }
    expect(blocks.length, `no @media ${condition}`).toBeGreaterThan(0);
    return blocks.join('\n');
}

// Declarations of the rules in `block` whose selector is exactly `selector`
function rule(block, selector) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matches = [...block.matchAll(new RegExp(`(?:^|[\\n{}])\\s*${escaped}\\s*\\{([^}]*)\\}`, 'g'))];
    expect(matches.length, `no rule for ${selector}`).toBeGreaterThan(0);
    return matches.map(m => m[1]).join(';');
}

const px = (decls, prop) => {
    const m = decls.match(new RegExp(`(?<![\\w-])${prop}:\\s*(\\d+)px`));
    return m ? Number(m[1]) : null;
};

describe('the phone nav bar', () => {
    // A phone held sideways is wider than 768px, so the enlarged compact bar
    // also applies to any touch screen. The wordmark-hiding rule stays
    // width-only: it is a narrow-screen space saving, not a touch one.
    const phone = () => mediaBlock('(max-width: 768px), (pointer: coarse)');
    const narrow = () => mediaBlock('(max-width: 768px)');

    it('shows the wordmark once the links have collapsed', () => {
        expect(rule(phone(), '.nav-bar.nav-compact .nav-brand-text')).toMatch(/display:\s*inline/);
    });

    // nav.js measures overflow with nav-compact removed. If the wordmark showed
    // outside compact mode it would widen the row being measured.
    it('keeps it hidden outside compact mode, where nav.js measures', () => {
        expect(rule(narrow(), '.nav-brand-text')).toMatch(/display:\s*none/);
    });

    it('applies to a phone held sideways, not just narrow screens', () => {
        expect(css).toContain('@media (max-width: 768px), (pointer: coarse) {');
        expect(narrow()).not.toContain('.nav-bar.nav-compact');
    });

    it('gives the hamburger a 44px tap target', () => {
        const decls = rule(phone(), '.nav-bar.nav-compact .nav-hamburger');
        expect(px(decls, 'min-width')).toBeGreaterThanOrEqual(44);
        expect(px(decls, 'min-height')).toBeGreaterThanOrEqual(44);
    });

    it('gives the logo link a 44px tap target and a larger glyph', () => {
        expect(px(rule(phone(), '.nav-bar.nav-compact .nav-brand'), 'min-height')).toBeGreaterThanOrEqual(44);
        expect(px(rule(phone(), '.nav-bar.nav-compact .nav-brand svg'), 'width')).toBeGreaterThan(24);
    });
});

describe('a checklist title on a phone', () => {
    it('is no smaller than 2.2em', () => {
        const m = rule(mediaBlock('(max-width: 600px)'), 'h1').match(/font-size:\s*([\d.]+)em/);
        expect(m).not.toBeNull();
        expect(Number(m[1])).toBeGreaterThanOrEqual(2.2);
    });
});

import { describe, it, expect, beforeEach, vi } from 'vitest';

const DynamicNav = globalThis.DynamicNav;

// Saving checklist settings calls DynamicNav.init() a second time. The
// hamburger and link list persist across that, so a second round of listeners
// made one tap toggle the menu open and then straight back shut - on a phone
// the menu could no longer be opened at all.

function mountNav() {
    document.body.innerHTML = `
        <nav class="nav-bar nav-compact">
            <button id="nav-hamburger" aria-expanded="false"><span></span></button>
            <div class="nav-links"><a class="nav-link" href="/">Home</a></div>
        </nav>`;
    return {
        hamburger: document.getElementById('nav-hamburger'),
        links: document.querySelector('.nav-links'),
    };
}

describe('the hamburger after the nav is initialised again', () => {
    beforeEach(() => {
        vi.spyOn(DynamicNav, 'loadRegistry').mockResolvedValue(null);
    });

    it('still opens on one tap after a second init', async () => {
        const { hamburger, links } = mountNav();
        await DynamicNav.init();
        await DynamicNav.init();

        hamburger.click();
        expect(hamburger.classList.contains('open')).toBe(true);
        expect(links.classList.contains('open')).toBe(true);
        expect(hamburger.getAttribute('aria-expanded')).toBe('true');

        hamburger.click();
        expect(hamburger.classList.contains('open')).toBe(false);
        expect(links.classList.contains('open')).toBe(false);
    });

    it('binds a freshly rendered hamburger', async () => {
        await DynamicNav.init();
        const { hamburger } = mountNav();
        await DynamicNav.init();

        hamburger.click();
        expect(hamburger.classList.contains('open')).toBe(true);
    });
});

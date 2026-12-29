import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

function pointer(type, pointerId, clientX, clientY) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { pointerId, clientX, clientY });
    return event;
}

describe('perspective touch editing', () => {
    afterEach(() => {
        document.querySelector('.image-editor-backdrop')?.remove();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('provides a larger touch target and prevents scrolling only in the perspective work area', () => {
        const css = readFileSync(resolve(import.meta.dirname, '..', 'shared.css'), 'utf-8');
        expect(css).toMatch(/\.image-editor-canvas\.perspective-editing\s*\{[^}]*touch-action:\s*none/);
        const media = css.match(/@media \(max-width: 600px\), \(pointer: coarse\), \(any-pointer: coarse\)\s*\{([\s\S]*?)\n\}/);
        expect(media).not.toBeNull();
        expect(media[1]).toMatch(/\.perspective-handle\s*\{[^}]*width:\s*24px;[^}]*height:\s*24px/);
        expect(media[1]).toMatch(/\.perspective-handle::after\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px/);
    });

    it('offsets touch handles farther from corners without crossing the center on small images', () => {
        const editor = new globalThis.ImageEditorModal();
        editor.cornerPositions = [
            { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 },
        ];
        let size = 400;
        editor.perspectiveCanvas = { getBoundingClientRect: () => ({ width: size, height: size }) };
        const matchMedia = vi.fn().mockReturnValue({ matches: true });
        vi.stubGlobal('matchMedia', matchMedia);

        for (let i = 0; i < 4; i++) {
            const offset = editor.getHandleOffset(i);
            expect(Math.hypot(offset.x - editor.cornerPositions[i].x, offset.y - editor.cornerPositions[i].y) * size)
                .toBeCloseTo(64);
        }
        expect(matchMedia).toHaveBeenCalledWith('(max-width: 600px), (pointer: coarse), (any-pointer: coarse)');

        size = 100;
        expect(editor.getHandleOffset(0).x).toBeCloseTo(0.2);
        expect(editor.getHandleOffset(0).y).toBeCloseTo(0.2);
        matchMedia.mockReturnValue({ matches: false });
        const offset = editor.getHandleOffset(0);
        expect(Math.hypot(offset.x, offset.y) * size).toBeCloseTo(30);
    });

    it('keeps the corner anchored to an off-center touch and ignores other pointers', () => {
        const editor = new globalThis.ImageEditorModal();
        editor.perspectiveCanvas = { getBoundingClientRect: () => ({ left: 10, top: 20, width: 200, height: 100 }) };
        editor.cornerPositions = [{ x: 0.25, y: 0.25 }];
        editor.updateHandlePositions = vi.fn();
        editor.drawGuideLines = vi.fn();
        const handle = document.createElement('div');
        handle.setPointerCapture = vi.fn();
        editor.makeHandleDraggable(handle, 0);

        handle.dispatchEvent(pointer('pointerdown', 1, 100, 60));
        handle.dispatchEvent(pointer('pointermove', 1, 100, 60));
        expect(editor.cornerPositions[0].x).toBeCloseTo(0.25);
        expect(editor.cornerPositions[0].y).toBeCloseTo(0.25);
        handle.dispatchEvent(pointer('pointermove', 2, 200, 100));
        expect(editor.cornerPositions[0].x).toBeCloseTo(0.25);
        handle.dispatchEvent(pointer('pointermove', 1, 120, 70));
        expect(editor.cornerPositions[0].x).toBeCloseTo(0.35);
        expect(editor.cornerPositions[0].y).toBeCloseTo(0.35);

        handle.dispatchEvent(pointer('pointercancel', 1, 120, 70));
        expect(handle.classList.contains('dragging')).toBe(false);
        handle.dispatchEvent(pointer('pointermove', 1, 140, 80));
        expect(editor.cornerPositions[0].x).toBeCloseTo(0.35);
        handle.dispatchEvent(pointer('pointerdown', 3, 120, 70));
        handle.dispatchEvent(pointer('lostpointercapture', 3, 120, 70));
        expect(handle.classList.contains('dragging')).toBe(false);
    });

    it('enables and removes perspective-only touch behavior with the canvas', () => {
        const editor = new globalThis.ImageEditorModal();
        editor.init();
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() });
        vi.stubGlobal('requestAnimationFrame', vi.fn());
        vi.stubGlobal('ResizeObserver', class {
            observe() {}
            disconnect() {}
        });
        const container = editor.backdrop.querySelector('.image-editor-canvas');

        editor.setupPerspectiveCanvas({ naturalWidth: 200, naturalHeight: 300 });
        expect(container.classList.contains('perspective-editing')).toBe(true);
        editor.cleanupPerspective();
        expect(container.classList.contains('perspective-editing')).toBe(false);
    });
});

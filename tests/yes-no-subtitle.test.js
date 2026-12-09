import { describe, it, expect, afterEach } from 'vitest';

const ChecklistCreatorModal = globalThis.ChecklistCreatorModal;
const ChecklistEngine = globalThis.ChecklistEngine;
const CardEditorModal = globalThis.CardEditorModal;

// Ring of Fame (washington-legends) and Eagles HOF (eagles-legends) were text
// subtitle pills whose every filled-in value was the field's own label: 53 and
// 46 cards respectively, nothing else ever typed. A yes/no subtitle field is a
// checkbox on the card editor that shows its label as the line when ticked.
//
// Field configs below are washington-legends' own, with ring-of-fame switched.

const LEGENDS_FIELDS = {
    player: { label: 'Player Name', type: 'text', fullWidth: false },
    position: { label: 'Position', type: 'text', narrow: true },
    years: { label: 'Years', type: 'text', position: 'bottom', color: '#ffb612' },
    accomplishments: { label: 'Accomplishments', type: 'text', position: 'bottom' },
    'ring-of-fame': { label: 'Ring of Fame', type: 'checkbox', position: 'bottom', color: '#ffb613', pill: true },
};

afterEach(() => {
    document.querySelectorAll('.checklist-creator-backdrop, .card-editor-backdrop').forEach(el => el.remove());
    document.body.innerHTML = '';
});

// A card as the real editor saves it under LEGENDS_FIELDS
function savedCard({ player = 'Art Monk', ringOfFame }) {
    const editor = new CardEditorModal({ customFields: LEGENDS_FIELDS, cardTypes: [], onOwnedChange: () => {} });
    editor.init();
    editor.openNew();
    const q = (sel) => editor.backdrop.querySelector(sel);
    q('#editor-player').value = player;
    q('#editor-set').value = '1981 Topps';
    q('#editor-years').value = '1980-1993';
    q('#editor-ring-of-fame').checked = ringOfFame;
    return editor.getFormData();
}

function engineWith(customFields) {
    const engine = Object.create(ChecklistEngine.prototype);
    engine.config = { dataShape: 'categories', customFields, cardDisplay: {} };
    return engine;
}

function subtitleLines(engine, card) {
    document.body.innerHTML = `<div>${engine._subtitleLinesHtml(card)}</div>`;
    return [...document.querySelectorAll('.card-subtitle-line')];
}

describe('a yes/no subtitle field on a card', () => {
    it('is saved as true when ticked and left out when not', () => {
        expect(savedCard({ ringOfFame: true })['ring-of-fame']).toBe(true);
        expect('ring-of-fame' in savedCard({ ringOfFame: false })).toBe(false);
    });

    it('shows its label as a pill when ticked', () => {
        const lines = subtitleLines(engineWith(LEGENDS_FIELDS), savedCard({ ringOfFame: true }));

        expect(lines).toHaveLength(2);
        expect(lines[1].textContent).toBe('Ring of Fame');
        expect(lines[1].classList.contains('pill')).toBe(true);
    });

    it('shows nothing when not ticked', () => {
        const lines = subtitleLines(engineWith(LEGENDS_FIELDS), savedCard({ ringOfFame: false }));

        expect(lines.map(l => l.textContent)).toEqual(['1980-1993']);
    });

    // The 53 cards still storing the text from before the switch
    it('reads the old typed value as ticked, showing the label', () => {
        const editor = new CardEditorModal({ customFields: LEGENDS_FIELDS, cardTypes: [], onOwnedChange: () => {} });
        editor.init();
        editor.open('id', { player: 'Art Monk', set: '1981 Topps', 'ring-of-fame': 'Ring of Fame' });
        expect(editor.backdrop.querySelector('#editor-ring-of-fame').checked).toBe(true);

        const lines = subtitleLines(engineWith(LEGENDS_FIELDS), { player: 'Art Monk', 'ring-of-fame': 'Ring of Fame' });
        expect(lines).toHaveLength(1);
        expect(lines[0].textContent).toBe('Ring of Fame');
    });

    it('shows the label, not "true", if the field is switched back to text', () => {
        const asText = { ...LEGENDS_FIELDS, 'ring-of-fame': { ...LEGENDS_FIELDS['ring-of-fame'], type: 'text' } };
        const lines = subtitleLines(engineWith(asText), savedCard({ ringOfFame: true }));

        expect(lines).toHaveLength(2);
        expect(lines[1].textContent).toBe('Ring of Fame');
    });
});

describe('sorting by a yes/no subtitle field', () => {
    const cards = () => [
        savedCard({ player: 'A', ringOfFame: false }),
        savedCard({ player: 'B', ringOfFame: true }),
        savedCard({ player: 'C', ringOfFame: false }),
        savedCard({ player: 'D', ringOfFame: true }),
    ];

    it('puts ticked cards first and keeps list order within each', () => {
        const sorted = engineWith(LEGENDS_FIELDS).sortCards(cards(), 'field:ring-of-fame');
        expect(sorted.map(c => c.player)).toEqual(['B', 'D', 'A', 'C']);
    });

    it('does not throw on a stored true once switched back to text', () => {
        const asText = { ...LEGENDS_FIELDS, 'ring-of-fame': { ...LEGENDS_FIELDS['ring-of-fame'], type: 'text' } };
        expect(() => engineWith(asText).sortCards(cards(), 'field:ring-of-fame')).not.toThrow();
    });
});

describe('the settings modal keeps a yes/no subtitle line', () => {
    function openEditing(customFields) {
        const creator = new ChecklistCreatorModal({});
        creator.openEdit({ title: 'Washington Legends', navLabel: 'DC LEGENDS', dataShape: 'categories', customFields });
        return creator;
    }

    const rows = (creator) => [...creator.backdrop.querySelectorAll('#creator-subtitle-lines-list .creator-row')];

    // _buildConfig rebuilds customFields from the rows alone, so a yes/no field
    // the load skipped would be deleted by the next save of unrelated settings.
    it('survives a save untouched', () => {
        const cf = openEditing(LEGENDS_FIELDS)._buildConfig().customFields;

        expect(cf['ring-of-fame']).toMatchObject({ label: 'Ring of Fame', type: 'checkbox', position: 'bottom', pill: true });
        expect(cf.years.type).toBe('text');
        expect(cf.accomplishments.type).toBe('text');
    });

    it('shows the yes/no toggle on only that row', () => {
        const creator = openEditing(LEGENDS_FIELDS);
        const states = rows(creator).map(r => r.querySelector('.creator-yesno-toggle').classList.contains('active'));

        expect(states).toEqual([false, false, true]);
    });

    it('switches a text line to yes/no and back from the toggle', () => {
        const asText = { ...LEGENDS_FIELDS, 'ring-of-fame': { ...LEGENDS_FIELDS['ring-of-fame'], type: 'text' } };
        const creator = openEditing(asText);
        const toggle = rows(creator)[2].querySelector('.creator-yesno-toggle');

        toggle.click();
        expect(creator._buildConfig().customFields['ring-of-fame'].type).toBe('checkbox');
        toggle.click();
        expect(creator._buildConfig().customFields['ring-of-fame'].type).toBe('text');
    });

    // The pill and yes/no buttons share a class for styling; each must still
    // read and toggle only itself.
    it('keeps the pill toggle independent of the yes/no toggle', () => {
        const creator = openEditing(LEGENDS_FIELDS);
        const row = rows(creator)[2];

        row.querySelector('.creator-pill-toggle:not(.creator-yesno-toggle)').click();
        const cf = creator._buildConfig().customFields;

        expect(cf['ring-of-fame'].pill).toBeUndefined();
        expect(cf['ring-of-fame'].type).toBe('checkbox');
    });

    it('offers it as a sort option', () => {
        const creator = openEditing(LEGENDS_FIELDS);
        const values = [...creator.backdrop.querySelectorAll('#creator-default-sort option')].map(o => o.value);

        expect(values).toContain('field:ring-of-fame');
    });
});

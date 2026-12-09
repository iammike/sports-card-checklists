import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const CardEditorModal = globalThis.CardEditorModal;
const ChecklistEngine = globalThis.ChecklistEngine;
const ChecklistManager = globalThis.ChecklistManager;

// A collection link card's tile shows a stack of images that belong to the
// checklist it points at rather than to the card itself. They were typed by hand.
// These tests cover the editor offering them from the linked checklist, and the
// engine side that answers the question.
//
// Nothing here touches the network: the editor is handed a suggestion callback,
// and the engine is handed a stubbed githubSync. Every card fixture below - both
// the card being edited and the cards of the checklist it links to - is whatever
// CardEditorModal.getFormData() really produced from filled-in DOM inputs.

const CUSTOM_FIELDS = {
  player: { label: 'Player Name', type: 'text', fullWidth: true },
};

const TARGETS = [
  { value: 'checklist.html?id=jayden-daniels', label: 'Jayden Daniels' },
  { value: 'checklist.html?id=jmu-pro-players', label: 'JMU Pro Players' },
];
const LINK = TARGETS[0].value;
const OTHER_LINK = TARGETS[1].value;

// Real R2 URLs, the shape the production cards store
const R2 = 'https://cards-oauth.iammikec.workers.dev/images';
const IMG_A = `${R2}/jayden-daniels/card_00.webp`;
const IMG_B = `${R2}/jayden-daniels/card_03.webp`;
const IMG_C = `${R2}/jayden-daniels/card_07.webp`;
const IMG_D = `${R2}/jayden-daniels/card_11.webp`;

const SUGGEST_LABEL = 'Suggest from checklist';

function makeEditor(options = {}) {
  return new CardEditorModal({
    customFields: CUSTOM_FIELDS,
    cardTypes: [],
    getLinkTargets: () => TARGETS,
    onOwnedChange: () => {},
    ...options,
  });
}

const field = (editor, selector) => editor.backdrop.querySelector(selector);
const valueOf = (editor, selector) => field(editor, selector).value;

function chooseLink(editor, value) {
  const select = field(editor, '#editor-collection-link');
  select.value = value;
  select.dispatchEvent(new window.Event('change'));
}

function typeInto(editor, selector, value) {
  field(editor, selector).value = value;
}

function pressSuggest(editor) {
  return field(editor, '#editor-suggest-stack').click();
}

// The suggestion fetch is deliberately not awaited by the button handler, so let
// its microtasks drain before asserting.
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// An editor whose linked checklist always answers with the same suggestion
function editorAnswering(suggestion, options = {}) {
  const getLinkSuggestions = vi.fn(async () => suggestion);
  return { editor: makeEditor({ getLinkSuggestions, ...options }), getLinkSuggestions };
}

// A collection link card as the editor really produces one, for reopening
function savedLinkCard({ stackImages } = {}) {
  const editor = makeEditor();
  editor.openNew();
  typeInto(editor, '#editor-player', 'Jayden Daniels');
  chooseLink(editor, LINK);
  if (stackImages) typeInto(editor, '#editor-stack-images', stackImages.join('\n'));
  return editor.getFormData();
}

describe('suggesting stack images', () => {
  it('fills the box from the linked checklist when the button is pressed', async () => {
    const { editor } = editorAnswering({ stackImages: [IMG_A, IMG_B, IMG_C] });
    editor.openNew();
    chooseLink(editor, LINK);
    await flush();
    expect(valueOf(editor, '#editor-stack-images')).toBe('');

    pressSuggest(editor);
    await flush();

    expect(valueOf(editor, '#editor-stack-images')).toBe([IMG_A, IMG_B, IMG_C].join('\n'));
    expect(editor.getFormData().stackImages).toEqual([IMG_A, IMG_B, IMG_C]);
  });

  it('marks the form dirty, so a suggestion the user asked for gets saved', async () => {
    const { editor } = editorAnswering({ stackImages: [IMG_A] });
    const stored = savedLinkCard();
    editor.open(stored.id, stored);
    await flush();
    expect(editor.isDirty).toBe(false);

    pressSuggest(editor);
    await flush();

    expect(editor.isDirty).toBe(true);
  });

  it('leaves a hand-picked stack alone until the button is pressed', async () => {
    // Three chosen images are a curation, not a derived value: nothing replaces
    // them but the button - not opening the card, and not pointing it at a
    // different checklist, neither of which asks the linked checklist anything
    const stored = savedLinkCard({ stackImages: [IMG_A, IMG_B] });
    const { editor, getLinkSuggestions } = editorAnswering({ stackImages: [IMG_C, IMG_D] });

    editor.open(stored.id, stored);
    chooseLink(editor, OTHER_LINK);
    await flush();

    expect(getLinkSuggestions).not.toHaveBeenCalled();
    expect(editor.getFormData().stackImages).toEqual([IMG_A, IMG_B]);
  });

  it('replaces a hand-picked stack once the button is pressed', async () => {
    const stored = savedLinkCard({ stackImages: [IMG_A, IMG_B] });
    const { editor } = editorAnswering({ stackImages: [IMG_C, IMG_D] });

    editor.open(stored.id, stored);
    pressSuggest(editor);
    await flush();

    expect(editor.getFormData().stackImages).toEqual([IMG_C, IMG_D]);
  });

  it('says so when the linked checklist has no images to offer', async () => {
    const { editor } = editorAnswering({ stackImages: [] });
    editor.openNew();
    chooseLink(editor, LINK);
    await flush();

    pressSuggest(editor);
    await flush();

    expect(field(editor, '#editor-suggest-stack').textContent).toBe('No images found');
    expect(valueOf(editor, '#editor-stack-images')).toBe('');
    expect(editor.isDirty).toBe(true); // from choosing the link, not from the press
  });

  it('says so when the linked checklist cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stored = savedLinkCard({ stackImages: [IMG_A] });
    const editor = makeEditor({
      getLinkSuggestions: async () => { throw new Error('gist unreachable'); },
    });

    editor.open(stored.id, stored);
    pressSuggest(editor);
    await flush();

    expect(field(editor, '#editor-suggest-stack').textContent).toBe('Could not load');
    expect(editor.getFormData().stackImages).toEqual([IMG_A]);
    warn.mockRestore();
  });

  it('re-enables the button whatever the answer was', async () => {
    const { editor } = editorAnswering({ stackImages: [IMG_A] });
    editor.openNew();
    chooseLink(editor, LINK);
    await flush();

    pressSuggest(editor);
    expect(field(editor, '#editor-suggest-stack').disabled).toBe(true);
    await flush();

    expect(field(editor, '#editor-suggest-stack').disabled).toBe(false);
    expect(field(editor, '#editor-suggest-stack').textContent).toBe(SUGGEST_LABEL);
  });

  it('drops images that arrive after the card is pointed somewhere else', async () => {
    const pending = deferred();
    const editor = makeEditor({ getLinkSuggestions: () => pending.promise });

    editor.openNew();
    chooseLink(editor, LINK);
    pressSuggest(editor);
    // The user changes their mind while the images are still on their way
    chooseLink(editor, OTHER_LINK);
    pending.resolve({ stackImages: [IMG_A, IMG_B] });
    await flush();

    expect(valueOf(editor, '#editor-stack-images')).toBe('');
    // Someone else's request now, so the button says nothing about its outcome
    expect(field(editor, '#editor-suggest-stack').disabled).toBe(false);
    expect(field(editor, '#editor-suggest-stack').textContent).toBe(SUGGEST_LABEL);
  });

  it('drops images meant for a card the editor has since moved off', async () => {
    // Both cards happen to store the same stack, so the box looks untouched -
    // only knowing which card the answer was for keeps it off the second one
    const first = savedLinkCard({ stackImages: [IMG_A] });
    const second = savedLinkCard({ stackImages: [IMG_A] });
    const pending = deferred();
    const editor = makeEditor({ getLinkSuggestions: () => pending.promise });

    editor.open(first.id, first);
    pressSuggest(editor);
    // Reopening rebuilds the modal - the answer in flight is about the old form
    editor.open(second.id, second);
    pending.resolve({ stackImages: [IMG_C, IMG_D] });
    await flush();

    expect(editor.getFormData().stackImages).toEqual([IMG_A]);
  });

  it('asks nothing at all when the card links nowhere', async () => {
    const { editor, getLinkSuggestions } = editorAnswering({ stackImages: [IMG_A] });
    editor.openNew();

    pressSuggest(editor);
    await flush();

    expect(getLinkSuggestions).not.toHaveBeenCalled();
    expect(valueOf(editor, '#editor-stack-images')).toBe('');
    // Nothing was attempted, so the button reports neither success nor failure.
    // It said "Could not load" before, which was a lie about a fetch that never
    // happened - only ever visible to a test, since the UI hides the field.
    expect(field(editor, '#editor-suggest-stack').textContent).toBe(SUGGEST_LABEL);
    expect(field(editor, '#editor-suggest-stack').disabled).toBe(false);
  });
});

// What the checklist page answers with when the editor asks. The images come out
// of the gist, so githubSync is stubbed - no test here reaches the network. The
// stats readers are stubbed too, purely so the tests below can assert nothing
// consults them: the answer is drawn from the linked checklist's cards alone.
describe('what the linked checklist reports about itself', () => {
  let engine;
  let sync;

  // Cards of the linked checklist, as its own editor really produced them
  function linkedCard({ set, img = '', noCard = false, link = null, price = '' }) {
    const editor = makeEditor();
    editor.openNew();
    typeInto(editor, '#editor-player', set);
    typeInto(editor, '#editor-set', set);
    typeInto(editor, '#editor-img', img);
    typeInto(editor, '#editor-price', price);
    if (noCard) {
      const box = field(editor, '#editor-no-card');
      box.checked = true;
      box.dispatchEvent(new window.Event('change'));
    }
    if (link) chooseLink(editor, link);
    return editor.getFormData();
  }

  beforeEach(() => {
    engine = Object.create(ChecklistEngine.prototype);
    sync = {
      isLoggedIn: () => true,
      loadAllStats: vi.fn(async () => ({ 'jayden-daniels': { owned: 12, total: 43 } })),
      loadPublicStats: vi.fn(async () => ({ 'jayden-daniels': { owned: 9, total: 40 } })),
      loadCardData: vi.fn(async () => ({ cards: [] })),
      loadPublicCardData: vi.fn(async () => ({ cards: [] })),
      // The rest of what _readLinkedChecklist reads: answering null is "not
      // there", so the pick ranks by price unless a test says otherwise
      loadChecklistConfig: vi.fn(async () => null),
      loadPublicChecklistConfig: vi.fn(async () => null),
      loadOwnedCards: vi.fn(async () => null),
      loadPublicOwnedCards: vi.fn(async () => null),
    };
    window.githubSync = sync;
  });

  afterEach(() => {
    delete window.githubSync;
    document.body.innerHTML = '';
  });

  it('offers images and nothing else', async () => {
    sync.loadCardData = vi.fn(async () => ({ cards: [linkedCard({ set: 'One', img: IMG_A })] }));

    const suggestion = await engine._loadLinkSuggestions(LINK);

    expect(suggestion).toEqual({ stackImages: [IMG_A] });
    // No count is offered, so the saved stats are never read for one
    expect(sync.loadAllStats).not.toHaveBeenCalled();
    expect(sync.loadPublicStats).not.toHaveBeenCalled();
  });

  it('reports nothing at all for a link with no checklist id in it', async () => {
    expect(await engine._loadLinkSuggestions('index.html')).toBeNull();
    expect(sync.loadCardData).not.toHaveBeenCalled();
    expect(sync.loadPublicCardData).not.toHaveBeenCalled();
  });

  it('reports nothing at all when the sync module was never loaded', async () => {
    // Not hypothetical: every githubSync call in _loadLinkSuggestions is a bare
    // reference, so without a guard this is a ReferenceError rather than a quiet
    // undefined. setup.js does load github-sync.js (#719), so the delete below is
    // what makes the module genuinely absent - the assertion after it is the proof,
    // and nothing here is stubbed to merely look absent.
    delete window.githubSync;
    expect(typeof globalThis.githubSync).toBe('undefined');

    expect(await engine._loadLinkSuggestions(LINK)).toBeNull();
  });

  it('offers the first three cards that have an image when none are priced', async () => {
    const cards = [
      linkedCard({ set: 'One', img: IMG_A }),
      linkedCard({ set: 'Two', img: IMG_B }),
      linkedCard({ set: 'Three', img: IMG_C }),
      linkedCard({ set: 'Four', img: IMG_D }),
    ];
    sync.loadCardData = vi.fn(async () => ({ cards }));

    const suggestion = await engine._loadLinkSuggestions(LINK);

    // Three, because that is how many the card stack lays out
    expect(suggestion.stackImages).toHaveLength(3);
    expect(suggestion.stackImages).toEqual([IMG_A, IMG_B, IMG_C]);
  });

  it('reads a categorized checklist as readily as a flat one', async () => {
    sync.loadCardData = vi.fn(async () => ({
      categories: {
        rookies: [linkedCard({ set: 'One', img: IMG_A })],
        autos: [linkedCard({ set: 'Two', img: IMG_B })],
      },
    }));

    const suggestion = await engine._loadLinkSuggestions(LINK);

    expect(suggestion.stackImages).toEqual([IMG_A, IMG_B]);
  });

  it("skips cards with no image, no-card entries and the target's own link cards", async () => {
    // The two entries that are skipped for what they are, rather than for having
    // no image, are given images so the filter has something to reject
    const cards = [
      linkedCard({ set: 'No image at all' }),
      linkedCard({ set: 'Nonexistent', img: IMG_B, noCard: true }),
      linkedCard({ set: 'Stands in for another checklist', img: IMG_D, link: OTHER_LINK }),
      linkedCard({ set: 'A real card', img: IMG_A }),
    ];
    sync.loadCardData = vi.fn(async () => ({ cards }));
    expect(cards.filter(c => c.img).map(c => c.img)).toEqual([IMG_B, IMG_D, IMG_A]);

    const suggestion = await engine._loadLinkSuggestions(LINK);

    expect(suggestion.stackImages).toEqual([IMG_A]);
  });

  // The two halves of one distinction, kept adjacent because the difference
  // between them is the whole point: an empty answer and no answer at all reach
  // the editor as different messages ("No images found" vs "Could not load").

  it('offers no images when the linked checklist has none', async () => {
    sync.loadCardData = vi.fn(async () => ({ cards: [linkedCard({ set: 'One' })] }));

    const suggestion = await engine._loadLinkSuggestions(LINK);

    // An answer, and an empty one - not the absence of an answer
    expect(suggestion).toEqual({ stackImages: [] });
  });

  it('reports nothing at all when the linked checklist cannot be read', async () => {
    // A deleted checklist, or a gist the reads could not reach. Both card reads
    // answer null only for a file that is missing or unreachable - a checklist
    // that exists but holds nothing still answers with an object, as above.
    sync.loadCardData = vi.fn(async () => null);
    sync.loadPublicCardData = vi.fn(async () => null);

    expect(await engine._loadLinkSuggestions(LINK)).toBeNull();
  });

  it('offers no images for a checklist created but never filled in', async () => {
    // What createChecklist writes up front. Present, so it is not a failure
    sync.loadCardData = vi.fn(async () => ({ cards: [] }));

    expect(await engine._loadLinkSuggestions(LINK)).toEqual({ stackImages: [] });
  });

  it('falls back to the public copy when the private read comes back empty', async () => {
    sync.loadCardData = vi.fn(async () => null);
    sync.loadPublicCardData = vi.fn(async () => ({
      cards: [linkedCard({ set: 'One', img: IMG_B })],
    }));

    const suggestion = await engine._loadLinkSuggestions(LINK);

    expect(sync.loadCardData).toHaveBeenCalledWith('jayden-daniels');
    expect(suggestion.stackImages).toEqual([IMG_B]);
  });

  it('reads only the public gist when nobody is logged in', async () => {
    sync.isLoggedIn = () => false;
    sync.loadPublicCardData = vi.fn(async () => ({
      cards: [linkedCard({ set: 'One', img: IMG_C })],
    }));

    const suggestion = await engine._loadLinkSuggestions(LINK);

    expect(sync.loadCardData).not.toHaveBeenCalled();
    expect(suggestion).toEqual({ stackImages: [IMG_C] });
  });
  it('offers the most valuable cards first, keeping list order on ties', async () => {
    const cards = [
      linkedCard({ set: 'Base', img: IMG_A }),
      linkedCard({ set: 'Silver', img: IMG_B, price: '5' }),
      linkedCard({ set: 'Auto', img: IMG_C, price: '105' }),
      linkedCard({ set: 'Refractor', img: IMG_D, price: '5' }),
    ];
    sync.loadCardData = vi.fn(async () => ({ cards }));
    // Price really survives the editor - otherwise this would test list order
    expect(cards.map(c => c.price)).toEqual([undefined, 5, 105, 5]);

    const suggestion = await engine._loadLinkSuggestions(LINK);

    expect(suggestion.stackImages).toEqual([IMG_C, IMG_B, IMG_D]);
  });

  it('counts an image shared by two cards once', async () => {
    sync.loadCardData = vi.fn(async () => ({ cards: [
      linkedCard({ set: 'One', img: IMG_A, price: '9' }),
      linkedCard({ set: 'Two', img: IMG_A, price: '8' }),
      linkedCard({ set: 'Three', img: IMG_B }),
    ] }));

    expect((await engine._loadLinkSuggestions(LINK)).stackImages).toEqual([IMG_A, IMG_B]);
  });
  // Owned ids exactly as the linked checklist's own page stores them: its
  // engine's getCardId under its config, which is what toggleOwned records.
  function ownedIdsOf(cards, config) {
    const page = Object.create(ChecklistEngine.prototype);
    page.config = config;
    page.checklistManager = new ChecklistManager({ checklistId: 'jayden-daniels' });
    return cards.map(card => page.getCardId(card));
  }

  it('offers owned cards before more valuable unowned ones', async () => {
    const cards = [
      linkedCard({ set: 'Flawless Patch', img: IMG_A, price: '7000' }),
      linkedCard({ set: 'Select Silver', img: IMG_B, price: '5' }),
      linkedCard({ set: 'Kaboom', img: IMG_C, price: '6000' }),
      linkedCard({ set: 'Prizm Silver', img: IMG_D, price: '105' }),
    ];
    const config = { dataShape: 'flat', cardDisplay: {} };
    sync.loadCardData = vi.fn(async () => ({ cards }));
    sync.loadChecklistConfig = vi.fn(async () => config);
    sync.loadOwnedCards = vi.fn(async () => ownedIdsOf([cards[1], cards[3]], config));

    const suggestion = await engine._loadLinkSuggestions(LINK);

    expect(sync.loadOwnedCards).toHaveBeenCalledWith('jayden-daniels');
    // Owned by price, then the best unowned to fill the third slot
    expect(suggestion.stackImages).toEqual([IMG_D, IMG_B, IMG_A]);
  });

  it('matches owned ids for a checklist that puts the player in its card ids', async () => {
    const cards = [
      linkedCard({ set: 'Chase', img: IMG_A, price: '900' }),
      linkedCard({ set: 'Owned', img: IMG_B, price: '3' }),
    ];
    const config = { dataShape: 'flat', cardDisplay: { includePlayerInCardId: true } };
    const ids = ownedIdsOf([cards[1]], config);
    // The two schemes really differ, so this is not passing by accident
    expect(ids[0]).not.toBe(ownedIdsOf([cards[1]], { cardDisplay: {} })[0]);
    sync.loadCardData = vi.fn(async () => ({ cards }));
    sync.loadChecklistConfig = vi.fn(async () => config);
    sync.loadOwnedCards = vi.fn(async () => ids);

    expect((await engine._loadLinkSuggestions(LINK)).stackImages).toEqual([IMG_B, IMG_A]);
  });

  it('reads the public owned list and config when nobody is logged in', async () => {
    sync.isLoggedIn = () => false;
    const cards = [
      linkedCard({ set: 'Chase', img: IMG_A, price: '900' }),
      linkedCard({ set: 'Owned', img: IMG_B, price: '3' }),
    ];
    const config = { dataShape: 'flat', cardDisplay: {} };
    sync.loadPublicCardData = vi.fn(async () => ({ cards }));
    sync.loadPublicChecklistConfig = vi.fn(async () => config);
    sync.loadPublicOwnedCards = vi.fn(async () => ownedIdsOf([cards[1]], config));

    expect((await engine._loadLinkSuggestions(LINK)).stackImages).toEqual([IMG_B, IMG_A]);
    expect(sync.loadOwnedCards).not.toHaveBeenCalled();
  });

  it('ranks by price alone when the owned list cannot be read', async () => {
    sync.loadCardData = vi.fn(async () => ({ cards: [
      linkedCard({ set: 'Cheap', img: IMG_A, price: '2' }),
      linkedCard({ set: 'Chase', img: IMG_B, price: '900' }),
    ] }));
    sync.loadOwnedCards = vi.fn(async () => { throw new Error('rate limited'); });
    sync.loadPublicOwnedCards = vi.fn(async () => { throw new Error('rate limited'); });

    expect((await engine._loadLinkSuggestions(LINK)).stackImages).toEqual([IMG_B, IMG_A]);
  });
});

// The saved stack is a list of image URLs, and those go stale: the Jayden
// Daniels tile on Washington QBs showed an image no card used any more, a
// Kayshon Boutte card stored under an old key, and a 404 from a card whose
// image had been re-edited under a new name. The render now checks the saved
// stack against what the linked checklist's cards actually use.
describe('a collection link stack repairs itself from the linked checklist', () => {
  let engine;
  let sync;
  const STALE = `${R2}/jayden-daniels/resurgence_196.webp`;
  const WRONG_PLAYER = `${R2}/jayden-daniels/card_99_reused.webp`;

  function linkedCard({ set, img, price = '' }) {
    const editor = makeEditor();
    editor.openNew();
    typeInto(editor, '#editor-player', set);
    typeInto(editor, '#editor-set', set);
    typeInto(editor, '#editor-img', img);
    typeInto(editor, '#editor-price', price);
    return editor.getFormData();
  }

  // The link card as the editor saves it, with a hand-written stack
  function linkCard(stack) {
    const editor = makeEditor();
    editor.openNew();
    typeInto(editor, '#editor-player', 'Jayden Daniels');
    chooseLink(editor, LINK);
    typeInto(editor, '#editor-stack-images', stack.join('\n'));
    return editor.getFormData();
  }

  async function loadWith(linkedCards, card) {
    sync.loadCardData = vi.fn(async (id) => (id === 'jayden-daniels' && linkedCards ? { cards: linkedCards } : null));
    engine.cards = [card];
    await engine._loadLinkedStats();
    return engine._stackSources(card);
  }

  beforeEach(() => {
    engine = Object.create(ChecklistEngine.prototype);
    engine.id = 'washington-qbs';
    engine.config = { dataShape: 'flat', customFields: CUSTOM_FIELDS, cardDisplay: {} };
    sync = {
      isLoggedIn: () => true,
      loadAllStats: vi.fn(async () => ({ 'jayden-daniels': { owned: 12, total: 43 } })),
      loadPublicStats: vi.fn(async () => ({})),
      loadCardData: vi.fn(async () => null),
      loadPublicCardData: vi.fn(async () => null),
      loadChecklistConfig: vi.fn(async () => null),
      loadPublicChecklistConfig: vi.fn(async () => null),
      loadOwnedCards: vi.fn(async () => null),
      loadPublicOwnedCards: vi.fn(async () => null),
    };
    window.githubSync = sync;
  });

  afterEach(() => {
    delete window.githubSync;
    document.body.innerHTML = '';
  });

  it('saves the stack the way the fixtures assume', () => {
    expect(linkCard([IMG_A, STALE]).stackImages).toEqual([IMG_A, STALE]);
  });

  it('replaces images no linked card uses with its most valuable ones', async () => {
    const linked = [
      linkedCard({ set: 'Base', img: IMG_A, price: '1' }),
      linkedCard({ set: 'Prizm', img: IMG_B, price: '105' }),
      linkedCard({ set: 'Select', img: IMG_C, price: '5' }),
      linkedCard({ set: 'Donruss', img: IMG_D, price: '2' }),
    ];

    const stack = await loadWith(linked, linkCard([WRONG_PLAYER, STALE, `${R2}/jayden-daniels/gone.webp`]));

    expect(stack).toEqual([IMG_B, IMG_C, IMG_D]);
  });

  it('keeps hand-picked images that are still in use, in their order, and fills behind them', async () => {
    const linked = [
      linkedCard({ set: 'Base', img: IMG_A, price: '1' }),
      linkedCard({ set: 'Prizm', img: IMG_B, price: '105' }),
      linkedCard({ set: 'Select', img: IMG_C, price: '5' }),
    ];

    const stack = await loadWith(linked, linkCard([IMG_A, STALE, IMG_C]));

    expect(stack).toEqual([IMG_A, IMG_C, IMG_B]);
  });

  it('leaves a fully valid stack exactly as saved', async () => {
    const linked = [
      linkedCard({ set: 'Base', img: IMG_A, price: '1' }),
      linkedCard({ set: 'Prizm', img: IMG_B, price: '105' }),
      linkedCard({ set: 'Select', img: IMG_C, price: '5' }),
      linkedCard({ set: 'Donruss', img: IMG_D, price: '50' }),
    ];

    expect(await loadWith(linked, linkCard([IMG_C, IMG_A, IMG_D]))).toEqual([IMG_C, IMG_A, IMG_D]);
  });

  it('fills from owned cards before more valuable unowned ones', async () => {
    const linked = [
      linkedCard({ set: 'Flawless Patch', img: IMG_A, price: '7000' }),
      linkedCard({ set: 'Prizm Silver', img: IMG_B, price: '105' }),
      linkedCard({ set: 'Select Silver', img: IMG_C, price: '5' }),
    ];
    const page = Object.create(ChecklistEngine.prototype);
    page.config = { dataShape: 'flat', cardDisplay: {} };
    page.checklistManager = new ChecklistManager({ checklistId: 'jayden-daniels' });
    sync.loadChecklistConfig = vi.fn(async () => page.config);
    sync.loadOwnedCards = vi.fn(async () => [page.getCardId(linked[1]), page.getCardId(linked[2])]);

    expect(await loadWith(linked, linkCard([STALE]))).toEqual([IMG_B, IMG_C, IMG_A]);
  });

  it('repairs the stack for a signed-out visitor from the public gist', async () => {
    sync.isLoggedIn = () => false;
    sync.loadPublicStats = vi.fn(async () => ({ 'jayden-daniels': { owned: 2, total: 3 } }));
    const linked = [
      linkedCard({ set: 'Flawless Patch', img: IMG_A, price: '7000' }),
      linkedCard({ set: 'Prizm Silver', img: IMG_B, price: '105' }),
    ];
    const page = Object.create(ChecklistEngine.prototype);
    page.config = { dataShape: 'flat', cardDisplay: {} };
    page.checklistManager = new ChecklistManager({ checklistId: 'jayden-daniels' });
    sync.loadPublicCardData = vi.fn(async () => ({ cards: linked }));
    sync.loadPublicChecklistConfig = vi.fn(async () => page.config);
    sync.loadPublicOwnedCards = vi.fn(async () => [page.getCardId(linked[1])]);
    const card = linkCard([STALE]);
    engine.cards = [card];

    await engine._loadLinkedStats();

    expect(sync.loadCardData).not.toHaveBeenCalled();
    expect(sync.loadOwnedCards).not.toHaveBeenCalled();
    expect(engine._stackSources(card)).toEqual([IMG_B, IMG_A]);
  });

  it('renders the stack as saved when the linked checklist cannot be read', async () => {
    const stack = await loadWith(null, linkCard([IMG_A, STALE]));

    expect(sync.loadPublicCardData).toHaveBeenCalledWith('jayden-daniels');
    expect(stack).toEqual([IMG_A, STALE]);
  });

  it('renders the stack as saved when reading the linked checklist throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sync.loadCardData = vi.fn(async () => { throw new Error('rate limited'); });
    const card = linkCard([IMG_A, STALE]);
    engine.cards = [card];

    await engine._loadLinkedStats();

    expect(engine._linkedStats).toEqual({ 'jayden-daniels': { owned: 12, total: 43 } });
    expect(engine._stackSources(card)).toEqual([IMG_A, STALE]);
    console.warn.mockRestore();
  });

  it('does not invent a stack for a link card that never had one', async () => {
    const editor = makeEditor();
    editor.openNew();
    typeInto(editor, '#editor-player', 'Jayden Daniels');
    chooseLink(editor, LINK);
    const card = editor.getFormData();
    expect(card.stackImages).toBeUndefined();

    expect(await loadWith([linkedCard({ set: 'Prizm', img: IMG_B, price: '105' })], card)).toEqual([]);
  });

  it('puts the repaired images in the rendered tile', async () => {
    const linked = [
      linkedCard({ set: 'Prizm', img: IMG_B, price: '105' }),
      linkedCard({ set: 'Select', img: IMG_C, price: '5' }),
    ];
    const card = linkCard([STALE, WRONG_PLAYER]);
    await loadWith(linked, card);

    document.body.innerHTML = engine._renderCollectionLinkCard(card, 0, 'link-1');
    const srcs = [...document.querySelectorAll('.card-stack img')].map(img => img.getAttribute('src'));

    expect(srcs).toHaveLength(2);
    expect(srcs).toEqual([IMG_B, IMG_C]);
  });
});

// _loadLinkSuggestions was not the only place in this file reading githubSync
// through an optional-chained check and then dereferencing it bare. Two others had
// the same shape, both pre-existing, and both are covered here so the class stays
// fixed rather than the one instance.
//
// No page can currently reach either: init() calls _loadConfig first, which returns
// null with no module and makes init throw before anything below runs. These drive
// the methods directly, which is what makes the guards testable at all.
describe('the engine with no sync module loaded at all', () => {
  let engine;

  beforeEach(() => {
    delete window.githubSync;
    engine = Object.create(ChecklistEngine.prototype);
    engine.id = 'washington-qbs';
    engine.config = { dataShape: 'flat', customFields: CUSTOM_FIELDS, cardDisplay: {} };
  });

  afterEach(() => {
    delete window.githubSync;
    document.body.innerHTML = '';
  });

  it('reports no linked stats rather than throwing', async () => {
    // A collection link card, so the linkedIds.length === 0 early return cannot be
    // what makes this pass - the method has to reach the stats read to be tested
    const editor = makeEditor();
    editor.openNew();
    typeInto(editor, '#editor-player', 'Jayden Daniels');
    chooseLink(editor, LINK);
    engine.cards = [editor.getFormData()];
    expect(engine.cards[0].collectionLink).toBe(LINK);

    await engine._loadLinkedStats();

    expect(engine._linkedStats).toEqual({});
  });

  it('fails to load card data with the error that already means that', async () => {
    // The optional-chained isLoggedIn check guards only its own branch; the public
    // read after it is bare, so this reached it and threw a ReferenceError
    await expect(engine._loadCardData()).rejects.toThrow('Failed to load card data');
  });
});

// The stack fans three upright cards over each other; a landscape card sprawls
// across the other two. Orientation is not in the card data, so the engine reads
// it from each image as it loads and swaps a wide (or broken) one for the linked
// checklist's next best. jsdom never decodes images, so these set the natural
// size and fire the event a decode would.
describe('a collection link stack only shows upright cards', () => {
  let engine;
  let container;
  const WIDE = `${R2}/jayden-daniels/flawless_patch.webp`;

  function linkedCard({ set, img, price = '' }) {
    const editor = makeEditor();
    editor.openNew();
    typeInto(editor, '#editor-player', set);
    typeInto(editor, '#editor-set', set);
    typeInto(editor, '#editor-img', img);
    typeInto(editor, '#editor-price', price);
    return editor.getFormData();
  }

  function linkCard(stack) {
    const editor = makeEditor();
    editor.openNew();
    typeInto(editor, '#editor-player', 'Jayden Daniels');
    chooseLink(editor, LINK);
    typeInto(editor, '#editor-stack-images', stack.join('\n'));
    return editor.getFormData();
  }

  async function renderTile(linkedCards, card) {
    window.githubSync = {
      isLoggedIn: () => true,
      loadAllStats: vi.fn(async () => ({})),
      loadPublicStats: vi.fn(async () => ({})),
      loadCardData: vi.fn(async () => ({ cards: linkedCards })),
      loadPublicCardData: vi.fn(async () => null),
      loadChecklistConfig: vi.fn(async () => null),
      loadPublicChecklistConfig: vi.fn(async () => null),
      loadOwnedCards: vi.fn(async () => null),
      loadPublicOwnedCards: vi.fn(async () => null),
    };
    engine.cards = [card];
    await engine._loadLinkedStats();
    container.innerHTML = engine._renderCollectionLinkCard(card, 0, 'link-1');
  }

  const stackImgs = () => [...container.querySelectorAll('.card-stack img')];
  const srcs = () => stackImgs().map(img => img.getAttribute('src'));

  function load(img, width, height) {
    Object.defineProperty(img, 'naturalWidth', { value: width, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: height, configurable: true });
    img.dispatchEvent(new Event('load'));
  }
  const imgFor = (src) => stackImgs().find(img => img.getAttribute('src') === src);

  beforeEach(() => {
    document.body.innerHTML = '<div id="sections-container"></div>';
    container = document.getElementById('sections-container');
    engine = Object.create(ChecklistEngine.prototype);
    engine.id = 'washington-qbs';
    engine.config = { dataShape: 'flat', customFields: CUSTOM_FIELDS, cardDisplay: {} };
    engine._initStackImageCheck();
  });

  afterEach(() => {
    delete window.githubSync;
    document.body.innerHTML = '';
  });

  it('shows an upright card once it has loaded', async () => {
    await renderTile([linkedCard({ set: 'Prizm', img: IMG_A, price: '5' })], linkCard([IMG_A]));
    expect(stackImgs()).toHaveLength(1);
    expect(imgFor(IMG_A).classList.contains('stack-ok')).toBe(false);

    load(imgFor(IMG_A), 400, 560);

    expect(imgFor(IMG_A).classList.contains('stack-ok')).toBe(true);
  });

  it('swaps a landscape card for the next best upright one', async () => {
    const linked = [
      linkedCard({ set: 'Flawless', img: WIDE, price: '180' }),
      linkedCard({ set: 'Optic', img: IMG_A, price: '300' }),
      linkedCard({ set: 'Select', img: IMG_B, price: '110' }),
      linkedCard({ set: 'Donruss', img: IMG_C, price: '20' }),
    ];
    await renderTile(linked, linkCard([IMG_A, WIDE, IMG_B]));
    expect(srcs()).toEqual([IMG_A, WIDE, IMG_B]);

    const wide = imgFor(WIDE);
    load(wide, 560, 400);

    expect(wide.getAttribute('src')).toBe(IMG_C);
    expect(wide.classList.contains('stack-ok')).toBe(false);
    load(wide, 400, 560);
    expect(wide.classList.contains('stack-ok')).toBe(true);
    expect(srcs()).toEqual([IMG_A, IMG_C, IMG_B]);
  });

  it('swaps a broken image too', async () => {
    const linked = [
      linkedCard({ set: 'Optic', img: IMG_A, price: '300' }),
      linkedCard({ set: 'Select', img: IMG_B, price: '110' }),
      linkedCard({ set: 'Prizm', img: IMG_C, price: '50' }),
      linkedCard({ set: 'Donruss', img: IMG_D, price: '20' }),
    ];
    await renderTile(linked, linkCard([IMG_A, IMG_B, IMG_C]));

    imgFor(IMG_B).dispatchEvent(new Event('error'));

    expect(srcs()).toEqual([IMG_A, IMG_D, IMG_C]);
  });

  it('remembers what it rejected, so a re-render starts from the corrected stack', async () => {
    const linked = [
      linkedCard({ set: 'Flawless', img: WIDE, price: '500' }),
      linkedCard({ set: 'Optic', img: IMG_A, price: '300' }),
      linkedCard({ set: 'Select', img: IMG_B, price: '110' }),
      linkedCard({ set: 'Donruss', img: IMG_C, price: '20' }),
    ];
    const card = linkCard([WIDE, IMG_A, IMG_B]);
    await renderTile(linked, card);
    load(imgFor(WIDE), 560, 400);

    container.innerHTML = engine._renderCollectionLinkCard(card, 0, 'link-1');

    expect(srcs()).toEqual([IMG_A, IMG_B, IMG_C]);
  });

  it('keeps a landscape card when there is nothing upright left to use', async () => {
    await renderTile([linkedCard({ set: 'Flawless', img: WIDE, price: '500' })], linkCard([WIDE]));

    load(imgFor(WIDE), 560, 400);

    expect(srcs()).toEqual([WIDE]);
    expect(imgFor(WIDE).classList.contains('stack-ok')).toBe(true);
  });

  it('drops a broken image with no replacement rather than showing the broken icon', async () => {
    await renderTile([linkedCard({ set: 'Optic', img: IMG_A, price: '300' })], linkCard([IMG_A]));

    stackImgs()[0].dispatchEvent(new Event('error'));

    expect(stackImgs()).toHaveLength(0);
  });

  it('leaves ordinary card images alone', async () => {
    container.innerHTML = '<div class="card"><img class="card-image" src="x.webp"></div>';
    const img = container.querySelector('img');

    load(img, 560, 400);

    expect(img.getAttribute('src')).toBe('x.webp');
    expect(img.classList.contains('stack-ok')).toBe(false);
  });

  it('keeps stack images hidden until they pass', () => {
    const css = readFileSync(resolve(import.meta.dirname, '..', 'shared.css'), 'utf-8')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toMatch(/\.card\.collection-link \.card-stack img:not\(\.stack-ok\)\s*\{\s*visibility:\s*hidden;?\s*\}/);
  });
});

// A collection tile used to show only the player's name, dropping the position,
// years, accomplishments and Ring of Fame pill the editor had saved on it - so on
// washington-legends the Jayden Daniels tile was the one player with no details.
describe('a collection tile shows the same player details as a card', () => {
  // washington-legends' own customFields, trimmed to the ones a tile shows
  const LEGENDS_FIELDS = {
    player: { label: 'Player Name', type: 'text', fullWidth: false },
    position: { label: 'Position', type: 'text', narrow: true },
    years: { label: 'Years', type: 'text', position: 'bottom', color: '#ffb612' },
    accomplishments: { label: 'Accomplishments', type: 'text', position: 'bottom' },
    'ring-of-fame': { label: 'Ring of Fame', type: 'text', position: 'bottom', color: '#ffb613', pill: true },
  };

  function legendsLinkCard({ accomplishments = '1x PB, OROY' } = {}) {
    const editor = makeEditor({ customFields: LEGENDS_FIELDS });
    editor.openNew();
    typeInto(editor, '#editor-player', 'Jayden Daniels');
    typeInto(editor, '#editor-position', 'QB');
    typeInto(editor, '#editor-years', '2024-present');
    typeInto(editor, '#editor-accomplishments', accomplishments);
    typeInto(editor, '#editor-ring-of-fame', 'Ring of Fame');
    chooseLink(editor, LINK);
    return editor.getFormData();
  }

  function render(card) {
    const engine = Object.create(ChecklistEngine.prototype);
    engine.config = { dataShape: 'categories', customFields: LEGENDS_FIELDS, cardDisplay: { showPosition: true } };
    document.body.innerHTML = engine._renderCollectionLinkCard(card, 0, 'link-1');
    return document.querySelector('.card.collection-link');
  }

  afterEach(() => { document.body.innerHTML = ''; });

  it('saves the details the way the fixture assumes', () => {
    const card = legendsLinkCard();
    expect(card.collectionLink).toBe(LINK);
    expect(card.position).toBe('QB');
    expect(card['ring-of-fame']).toBe('Ring of Fame');
  });

  it('shows the position beside the name', () => {
    const tile = render(legendsLinkCard());
    expect(tile.querySelector('.player-name .player-position').textContent).toBe('QB');
  });

  it('shows every subtitle field, in config order, with the pill styled as one', () => {
    const tile = render(legendsLinkCard());
    const lines = [...tile.querySelectorAll('.card-subtitle-line')];

    expect(lines).toHaveLength(3);
    expect(lines.map(l => l.textContent)).toEqual(['2024-present', '1x PB, OROY', 'Ring of Fame']);
    expect(lines[2].classList.contains('pill')).toBe(true);
  });

  it('escapes them like a card does', () => {
    const tile = render(legendsLinkCard({ accomplishments: '<img src=x onerror=alert(1)>' }));
    expect(tile.querySelectorAll('img[onerror]')).toHaveLength(0);
    expect(tile.querySelectorAll('.card-subtitle-line')[1].textContent).toBe('<img src=x onerror=alert(1)>');
  });

  it('keeps the details above the call to action', () => {
    const tile = render(legendsLinkCard());
    const order = [...tile.children].map(el => el.className);
    expect(order.indexOf('player-name')).toBeLessThan(order.indexOf('collection-cta'));
    expect(order.lastIndexOf('card-subtitle-line pill')).toBeLessThan(order.indexOf('collection-cta'));
  });
});

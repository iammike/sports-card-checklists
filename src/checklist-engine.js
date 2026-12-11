/**
 * ChecklistEngine - Config-driven checklist renderer
 *
 * Reads ?id= from URL, loads config + card data from gist,
 * and renders a fully functional checklist page.
 */

// Fields whose absence from a submission really does mean the user cleared them.
// The first four because the card editor always renders them, so an empty one is
// a deliberate blank. The collection link pair is not always rendered, but earns
// the same treatment for a different reason: getFormData omits both together
// whenever no link is selected, which is exactly when they should be gone. Every
// other clearable field is a custom field and is only trusted when this
// checklist's config declares it - see _clearEmptyFields.
const ENGINE_BUILTIN_CLEARABLE = new Set([
    'price', 'img', 'search', 'priceSearch',
    'collectionLink', 'stackImages',
]);

// How many images a collection link card's stack lays out
// (.card-stack img:nth-child, in shared.css).
const STACK_SIZE = 3;

// How much breathing room to leave under an open filter panel, and the height
// below which capping it does more harm than good - at that point the panel is
// scrolling in a sliver, and letting it run past the fold reads better.
const FILTER_PANEL_VIEWPORT_MARGIN = 12;
const FILTER_PANEL_MIN_HEIGHT = 220;

// _mergeWithFreshGistData() forces a GET before every save so a save can't clobber
// changes made elsewhere (#560) - but that doubles request volume, and a burst of
// saves in one editing session was enough to trip GitHub's gist secondary rate
// limit (#733). Skipping the re-fetch when the last one is still this fresh keeps
// the protection for the case it exists for (another device/tab writing in
// parallel) while not re-checking on every single save of a solo editing streak.
const FRESH_MERGE_WINDOW_MS = 30000;

// Card prices on a typical checklist are heavily right-skewed - most cards
// cluster in single or low double digits while a handful of rare
// parallels/autos run into the thousands (the live data: 943 priced cards,
// median $4, ceiling $7000). That is why the price filter's bands are derived
// from each checklist's own ceiling rather than fixed: a $12 checklist would
// otherwise be offered a dead "$100+" chip, and a $7000 one would stop at a
// band holding 95% of its cards.
//
// It is also why a dual-handle slider was the wrong control here (#772). It
// solved the skew by mapping drag position onto price *percentile*, which gave
// real resolution where the cards were - but dragging halfway then landed on $4
// rather than $3500, and nothing on the control said so.
const PRICE_BAND_EDGES = [5, 25, 100, 500];

class ChecklistEngine {
    constructor() {
        this.id = new URLSearchParams(window.location.search).get('id');
        this.config = null;
        this.cardData = null;     // Raw card data from gist
        this.cards = null;        // categories object or flat cards array
        this.checklistManager = null;
        this.cardEditor = null;
        this.cardContextMenu = null;
        this.addCardButton = null;
        this._renderedSortBy = null;  // Sort used for current DOM
        this._renderedCards = [];     // Card data in DOM render order
        this._reorderMode = false;
        this._sortableInstances = [];
        this._lastFreshMergeAt = 0;   // Date.now() of the last real merge fetch (#733)

        // The freshness window (#733) assumes nothing else wrote to the gist since
        // our last fetch - true for a solo editing streak, not for a second tab
        // regaining focus after editing there. Force the next save back onto the
        // full fetch+merge path in that case, matching github-sync.js's own
        // visibilitychange cache clear for the same reason.
        document.addEventListener('visibilitychange', () => this._onBecameVisible());
    }

    // Broken out from the listener above so it's callable directly in tests
    // without going through the constructor + a real visibilitychange event.
    _onBecameVisible() {
        if (document.visibilityState === 'visible') this._lastFreshMergeAt = 0;
    }

    // ========================================
    // Initialization
    // ========================================

    async init() {
        if (!this.id) {
            throw new Error('No checklist ID specified. Use ?id=your-checklist');
        }

        // Initialize auth UI early so the dropdown exists even if loading fails
        if (window.githubSync) {
            await githubSync.handleCallback();
            AuthUI.update();
        }

        // Dynamic nav (non-blocking)
        DynamicNav.init();

        // Set up delete button early so it's available even if loading fails
        this._initDeleteButton();

        // Load config
        this.config = await this._loadConfig();
        if (!this.config) {
            throw new Error(`Checklist config not found for "${this.id}"`);
        }

        // Apply theme and page metadata
        this._applyTheme();
        this._setPageMeta();

        // Load card data
        await this._loadCardData();
        this._backfillSyntheticIds();

        // Load stats for any linked checklists (e.g., collection link cards)
        await this._loadLinkedStats();

        // Set up ChecklistManager (re-renders auth UI with add/clear buttons)
        this.checklistManager = new ChecklistManager(this._managerOptions());
        await this.checklistManager.init();

        // Re-add delete and settings buttons (ChecklistManager.init re-renders the dropdown)
        this._initDeleteButton();
        this._initSettingsButton();

        // Set up CardContextMenu
        this.cardContextMenu = new CardContextMenu(this.checklistManager);

        // Set up CardEditorModal
        this._initCardEditor();

        // Wire up context menu
        this.cardContextMenu.onEdit = (cardId, cardElement) => {
            const found = this._findCardWithLocation(cardId);
            if (found) {
                this.cardEditor.open(cardId, found.editData);
            }
        };
        this.cardContextMenu.onDelete = async (cardId) => {
            this._removeCard(cardId);
            this.renderCards();
            this.checklistManager.setSyncStatus('syncing', 'Saving...');
            await this._saveCardData();
        };
        this.cardContextMenu.onAddCard = () => {
            const defaultCat = this._getDefaultCategory();
            this.cardEditor.openNew(defaultCat);
        };

        this._initOwnedToggle();
        this._initCollectionLinkNav();
        this._initImageFallback();
        this._initStackImageCheck();

        // Render
        this._renderFilters();
        this.cardContextMenu.init();
        this.cardEditor.init();
        this.renderCards();

        // Deep-link: scroll to card if URL has #card-{id} hash
        this._scrollToHashCard();

        // Refresh saved stats if stale (e.g. linked checklist progress changed)
        this._refreshStatsIfStale();
    }

    // The ChecklistManager options, factored out so tests can wire a manager the
    // way init() really does. A test that hand-mirrors this object cannot catch a
    // change to it. renderCards() ends in _applyFilters(), which calls
    // updateStats(), so this callback must NOT call updateStats itself.
    _managerOptions() {
        return {
            checklistId: this.id,
            ownerUsername: OWNER_USERNAME,
            localStorageKey: `${this.id}-owned`,
            onOwnedChange: () => this.renderCards(),
            getStats: () => this.computeStats(),
        };
    }

    // ========================================
    // Settings
    // ========================================

    // Delete button - available even if checklist fails to load
    _initDeleteButton() {
        if (!window.githubSync || !githubSync.isLoggedIn()) return;
        const user = githubSync.getUser();
        if (!user || user.login !== OWNER_USERNAME) return;

        const dropdown = document.querySelector('.nav-dropdown');
        if (!dropdown) return;
        const logoutBtn = document.getElementById('auth-logout-btn');
        if (!logoutBtn) return;

        const divider = document.createElement('div');
        divider.className = 'nav-dropdown-divider';
        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'nav-dropdown-item danger';
        deleteBtn.id = 'checklist-delete-btn';
        deleteBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg> Delete Checklist';
        deleteBtn.onclick = async () => {
            dropdown.classList.remove('open');
            const title = this.config?.title || this.id;
            if (!confirm(`Delete "${title}"? This will permanently remove the checklist, all its cards, and stats. This cannot be undone.`)) return;
            const success = await githubSync.deleteChecklist(this.id);
            // Always clear nav cache so phantom entries disappear
            DynamicNav.clearCache();
            if (success) {
                window.location.href = 'index.html';
            } else {
                alert('Failed to delete checklist. Please try again.');
            }
        };
        dropdown.insertBefore(divider, logoutBtn);
        dropdown.insertBefore(deleteBtn, logoutBtn);
    }

    _initSettingsButton() {
        if (!this.checklistManager.isOwner()) return;

        const creator = new ChecklistCreatorModal({
            onCreated: async (updatedConfig) => {
                const shapeMigrated = this._migrateDataShape(updatedConfig);
                this.config = updatedConfig;
                this._applyTheme();
                this._setPageMeta();
                this._renderFilters();
                this._initCardEditor();
                this.renderCards();
                DynamicNav.clearCache();
                DynamicNav.init();
                if (shapeMigrated) {
                    this.checklistManager.setSyncStatus('syncing', 'Migrating cards...');
                    // That write bundles stats into the same PATCH and records
                    // them, so the refresh below finds nothing to do. Bail on
                    // failure rather than following it with another write: it
                    // has its own no-retry rule for a dead session or a rate
                    // limit, and on any failure the gist would otherwise get
                    // stats describing a card shape that was never persisted.
                    if (!await this._saveCardData()) return;
                }
                // Saving the config does not save stats, and featuring a section
                // needs both: the registry gains the pill, but the index gates it
                // on stats[`${cat.id}Total`], which is only written by a path
                // that carries stats. Until one ran - toggling a card owned, or
                // simply revisiting this page - the pill silently did not appear
                // (#783). Computed after renderCards above, so it reflects the
                // config just applied rather than the one it replaced.
                await this._refreshStatsIfStale();
            }
        });

        const dropdown = document.querySelector('.nav-dropdown');
        if (!dropdown) return;
        // Insert before the delete button's divider
        const deleteBtn = document.getElementById('checklist-delete-btn');
        const insertBefore = deleteBtn?.previousElementSibling || document.getElementById('auth-logout-btn');
        if (!insertBefore) return;

        const settingsBtn = document.createElement('button');
        settingsBtn.className = 'nav-dropdown-item';
        settingsBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 00.12-.61l-1.92-3.32a.49.49 0 00-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.48.48 0 00-.48-.41h-3.84a.48.48 0 00-.48.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 00-.59.22L2.74 8.87a.48.48 0 00.12.61l2.03 1.58c-.05.3-.07.62-.07.94s.02.64.07.94l-2.03 1.58a.49.49 0 00-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.26.41.48.41h3.84c.24 0 .44-.17.48-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6A3.6 3.6 0 1115.6 12 3.6 3.6 0 0112 15.6z"/></svg> Checklist Settings';
        settingsBtn.onclick = () => {
            dropdown.classList.remove('open');
            creator.openEdit(this.config);
        };
        dropdown.insertBefore(settingsBtn, insertBefore);
    }

    // ========================================
    // Config & Data Loading
    // ========================================

    async _loadConfig() {
        if (typeof githubSync === 'undefined') return null;

        // Try authenticated gist first, fall back to public gist
        const config = await githubSync.loadChecklistConfig(this.id);
        if (config) { config.id = this.id; return config; }

        const publicConfig = await githubSync.loadPublicChecklistConfig(this.id);
        if (publicConfig) publicConfig.id = this.id;
        return publicConfig;
    }

    async _loadCardData() {
        // The optional chaining below guards only its own branch: with no module at
        // all the condition is false and the bare public read after the block still
        // runs. Failing to load is what that read failing already means here, so it
        // takes the existing exit rather than a ReferenceError.
        if (typeof githubSync === 'undefined') throw new Error('Failed to load card data');

        if (githubSync.isLoggedIn()) {
            const data = await githubSync.loadCardData(this.id);
            if (data) {
                this.cardData = data;
                this.cards = this._isFlat() ? (data.cards || []) : (data.categories || {});
                return;
            }
        }

        const publicData = await githubSync.loadPublicCardData(this.id);
        if (publicData) {
            this.cardData = publicData;
            this.cards = this._isFlat() ? (publicData.cards || []) : (publicData.categories || {});
            return;
        }

        throw new Error('Failed to load card data');
    }

    // A no-card entry has nothing to hash - no set, num or variant - so it needs
    // an explicit id. A collection link card has nothing to hash either. The editor
    // assigns one on save, but entries created by hand-editing the gist have none,
    // and every one of them would hash to the same empty string, so edit and delete
    // would act on the first match rather than the row the user picked. Backfill at
    // load; persisted on the next save.
    _backfillSyntheticIds() {
        const arrays = this._isFlat() ? [this.cards] : Object.values(this.cards || {});
        const cards = arrays.filter(Array.isArray).flat().filter(Boolean);

        const taken = new Set(cards.map(c => c.id).filter(Boolean));
        cards.forEach(card => {
            // An unsafe id is ignored by getCardId, which would leave this entry
            // hashing to the empty string, so treat it as missing and replace it
            if (isSafeCardId(card.id)) return;
            // noCard wins over collectionLink, matching every other noCard check
            const build = card.noCard ? buildNoCardId : (card.collectionLink ? buildCollectionLinkId : null);
            if (!build) return;
            card.id = build(this._syntheticIdSource(card), taken);
            taken.add(card.id);
        });
    }

    // Name to derive a synthetic id from: the first top-position custom field
    // (usually player), matching what the editor uses, then set as a fallback, and
    // for a collection link card the id of the checklist it stands in for.
    _syntheticIdSource(card) {
        const topField = Object.entries(this.config.customFields || {})
            .find(([_, c]) => (c.position || 'top') === 'top');
        const named = (topField && card[topField[0]]) || card.player || card.set || '';
        return named || collectionLinkTargetId(card.collectionLink) || '';
    }

    async _loadLinkedStats() {
        // Same guard as _loadConfig: the stats reads below are bare references,
        // which throw rather than reading as undefined when the module was never
        // loaded. No stats to show is the same answer as no linked cards at all,
        // so it takes the same exit.
        if (typeof githubSync === 'undefined') {
            this._linkedStats = {};
            return;
        }

        // Find collection link cards that reference other checklists
        const allCards = this._isFlat() ? this.cards : this._getAllCardsFlat();
        const linkedIds = allCards
            .filter(c => c.collectionLink)
            .map(c => collectionLinkTargetId(c.collectionLink))
            .filter(Boolean);

        // Two reasons to load, and either is enough. Links need the other
        // checklists' stats; the owner needs this checklist's, because
        // _savedStatsSnapshot is what _refreshStatsIfStale compares against and
        // it used to be assigned only past the early return - so a checklist
        // with no collection-link cards never had one and the owner re-wrote
        // stats on every page load.
        //
        // A visitor with no links needs neither: _linkedStats stays empty and
        // _refreshStatsIfStale returns before touching the snapshot, so fetching
        // here would be a request nothing reads.
        this._linkedStats = {};
        const isOwner = this.checklistManager?.isOwner?.() ?? false;
        if (linkedIds.length === 0 && !isOwner) return;

        const allStats = githubSync.isLoggedIn()
            ? await githubSync.loadAllStats()
            : await githubSync.loadPublicStats();
        this._savedStatsSnapshot = allStats[this.id] || null;
        if (linkedIds.length === 0) return;
        linkedIds.forEach(id => {
            if (allStats[id]) this._linkedStats[id] = allStats[id];
        });

        await this._loadLinkedImages([...new Set(linkedIds)]);
    }

    // What each linked checklist's cards show right now, for _stackSources. A
    // stack is saved as a list of image URLs, and those go stale: re-editing a
    // card's image saves it under a new key, and an old key can end up holding
    // another card entirely - the Jayden Daniels tile once showed a Kayshon
    // Boutte card and a 404. Knowing the current images lets the render drop
    // those and fill the gap. The reads come out of the gist githubSync already
    // holds for the stats above, so this costs a parse, not a request.
    //
    // A checklist that cannot be read gets no entry, and its stacks render as
    // saved - exactly what they did before any of this existed.
    async _loadLinkedImages(ids) {
        this._linkedImages = {};
        await Promise.all(ids.map(async (id) => {
            try {
                const linked = await this._readLinkedChecklist(id);
                if (!linked) return;
                const ranked = this._pickStackImages(linked.cardData, Infinity, linked)
                    .map(src => sanitizeLinkUrl(src))
                    .filter(Boolean);
                this._linkedImages[id] = { valid: new Set(ranked), ranked };
            } catch (e) {
                console.warn(`Could not read linked checklist "${id}" for its card stack:`, e);
            }
        }));
    }

    // Everything a stack pick needs from a linked checklist: its cards, its
    // config (for how its card ids are built) and its owned ids. Each is the
    // owner's private copy when logged in, else - or when that comes back
    // empty - the public one. Null when the cards cannot be read; config and
    // owned are best-effort, and without them the pick just ranks by price.
    // Callers guard githubSync being undefined.
    async _readLinkedChecklist(linkedId) {
        const loggedIn = !!githubSync.isLoggedIn();
        const read = async (priv, pub) => (loggedIn ? await priv(linkedId) : null) || await pub(linkedId);
        const [cardData, config, owned] = await Promise.all([
            read(id => githubSync.loadCardData(id), id => githubSync.loadPublicCardData(id)),
            read(id => githubSync.loadChecklistConfig(id), id => githubSync.loadPublicChecklistConfig(id))
                .catch(() => null),
            read(id => githubSync.loadOwnedCards(id), id => githubSync.loadPublicOwnedCards(id))
                .catch(() => null),
        ]);
        if (!cardData) return null;
        return { cardData, config, owned };
    }

    // A card's id as the checklist described by `config` computes it. Mirrors
    // getCardId, which can only answer for this page's own checklist; the
    // stack needs another checklist's ids to look them up in its owned list.
    static _cardIdUnder(card, config) {
        if (isSafeCardId(card.id)) return card.id;
        if (config?.cardDisplay?.includePlayerInCardId) {
            return btoa(((card.player || '') + (card.set || '') + (card.num || '') + (card.variant || '')).replace(/[^\x00-\xFF]/g, '_')).replace(/[^a-zA-Z0-9]/g, '');
        }
        return ChecklistManager.prototype.getCardId.call(null, card);
    }

    // What a collection link card's target can offer it, filled in from the linked
    // checklist itself. See the editor's _suggestStackImages for how it is used.
    //
    // No cache of its own: githubSync keeps the whole fetched gist in memory and
    // every file below comes out of it, so a repeat call is a JSON parse rather
    // than a round trip - and the page has already paid for that fetch loading its
    // own cards.
    async _loadLinkSuggestions(link) {
        // Same guard, and for the same reason, as _loadConfig: every githubSync
        // call below is a bare reference, which throws rather than reading as
        // undefined when the module was never loaded. Guarding once up here is why
        // they can stay bare.
        if (typeof githubSync === 'undefined') return null;

        const linkedId = collectionLinkTargetId(link);
        if (!linkedId) return null;

        const linked = await this._readLinkedChecklist(linkedId);
        const cardData = linked?.cardData;
        // No cards file means the read failed or the checklist is gone - not that
        // it holds no images. The two are worth telling apart because the editor
        // shows a different message for each, and they are reliably distinct: both
        // reads answer null only for a file that is missing or unreachable, while a
        // checklist that exists but holds nothing still answers with an object,
        // since createChecklist writes {cards: []} or {categories: {}} up front.
        if (!cardData) return null;

        return { stackImages: this._pickStackImages(cardData, STACK_SIZE, linked) };
    }

    // A starting point for the card stack: the linked checklist's own collection
    // at its best - owned cards before unowned, most valuable first within each.
    // Owned first, because by price alone the tile showed $7,000 chase cards
    // nobody owns; by price within that, because the first few in list order are
    // often base cards. Unpriced cards come last and ties keep list order.
    // Without an owned list (`owned` null or absent) it ranks by price alone, and
    // without `config` the ids are built as a checklist without
    // includePlayerInCardId builds them. Three by default, because that is how
    // many the stack lays out. Duplicate images count once.
    //
    // The data shape is worked out from the file rather than the config, which
    // may not have been readable: a flat checklist stores `cards`, a categorized
    // one stores `categories`. Its own link cards are skipped - a stack of
    // collection tiles is not what this is for - as are noCard entries, which
    // have nothing to show.
    _pickStackImages(cardData, limit = STACK_SIZE, { config = null, owned = null } = {}) {
        if (!cardData) return [];
        const lists = Array.isArray(cardData.cards)
            ? [cardData.cards]
            : Object.values(cardData.categories || {});

        // Unpriced reads as 0, so those cards come last
        const price = (card) => CardRenderer.normalizePrice(card.price);
        const ownedIds = new Set(Array.isArray(owned) ? owned : []);
        // Ownership and price worked out once per card, not per comparison: the
        // id is a btoa, and a ~450-card checklist sorts before first render.
        const entries = lists
            .filter(Array.isArray)
            .flat()
            .filter(card => card && !card.noCard && !card.collectionLink
                && typeof card.img === 'string' && card.img.trim() !== '')
            .map(card => ({
                img: card.img.trim(),
                owned: ownedIds.size > 0 && ownedIds.has(ChecklistEngine._cardIdUnder(card, config)) ? 1 : 0,
                price: price(card),
            }));
        // Array.prototype.sort is stable, so equal ranks keep list order
        entries.sort((a, b) => (b.owned - a.owned) || (b.price - a.price));
        return [...new Set(entries.map(e => e.img))].slice(0, limit);
    }

    // The images a collection link card's stack shows. The saved ones, filtered
    // for scheme like every URL in the render path, and - when the linked
    // checklist could be read - only those its cards still use, topped back up to
    // a full stack from its current best. A card with no saved stack keeps its
    // single image; this repairs stacks, it does not invent them.
    _stackSources(card) {
        const saved = (Array.isArray(card.stackImages) ? card.stackImages : [])
            .map(src => sanitizeLinkUrl(src))
            .filter(Boolean);
        const linked = (this._linkedImages || {})[collectionLinkTargetId(card.collectionLink)];
        if (!linked || saved.length === 0) return saved;

        // Images the page has already found to be landscape or broken
        // (_checkStackImage) are skipped up front, so a re-render does not show
        // them again only to swap them out a second time.
        const rejected = this._stackRejected || new Set();
        const kept = [...new Set(saved.filter(src => linked.valid.has(src) && !rejected.has(src)))];
        for (const src of linked.ranked) {
            if (kept.length >= STACK_SIZE) break;
            if (!kept.includes(src) && !rejected.has(src)) kept.push(src);
        }
        return kept;
    }

    // Refresh saved stats if they're stale vs. computed (e.g. linked checklist progress changed).
    // Owner-only; safe to fire-and-forget.
    async _refreshStatsIfStale() {
        if (!window.githubSync?.isLoggedIn()) return;
        const user = githubSync.getUser();
        if (!user || user.login !== OWNER_USERNAME) return;

        try {
            const current = this.computeStats();
            const saved = this._savedStatsSnapshot;
            if (this._statsEqual(saved, current)) return;

            // Gated on the result, not merely on not throwing.
            // saveChecklistStats answers false for every failure the gist layer
            // expects - a dead session, a rate limit, a non-2xx PATCH, a network
            // error - and essentially never rejects, so the catch below is the
            // path production almost never takes. Advancing the snapshot anyway
            // told the engine the gist held stats it had never received, which
            // is the #783 symptom again and sticky for the rest of the page
            // rather than self-healing on the next save.
            const ok = await githubSync.saveChecklistStats(this.id, current);
            if (ok) this._markStatsSaved(current);
        } catch (e) {
            console.warn('Failed to refresh stale stats:', e);
        }
    }

    // What the gist last got from us. Every path that writes stats has to say
    // so, or the next comparison is against a value the gist never saw - either
    // re-writing what is already there, or skipping a write that is needed.
    _markStatsSaved(stats) {
        this._savedStatsSnapshot = stats;
    }

    _statsEqual(a, b) {
        if (!a || !b) return false;
        const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
        for (const k of keys) {
            if (a[k] !== b[k]) return false;
        }
        return true;
    }

    async _saveCardData() {
        // githubSync is a page-loaded global, not an import, so guard it the way
        // _loadConfig() does. Callers have already set the "Saving..." status, so
        // report this through the same path as any other failed save rather than
        // returning bare and leaving the status hanging.
        if (typeof githubSync === 'undefined') {
            return this._applySaveResult({ ok: false, reason: 'unavailable' });
        }

        // Merge with latest gist data to prevent overwriting external changes (#560)
        await this._mergeWithFreshGistData();

        // Copy into the write payload rather than handing over this.cards itself:
        // img/noCard sentinels have to be resolved into real deletions somewhere
        // before the gist sees them, but resolving them by mutating the live cards
        // would consume the marker whether or not this write actually lands (#733).
        // A merge in _mergeWithFreshGistData above can also update this.cards, but
        // _stripLocalOnlyMarkers keeps every local-only marker (img/noCard
        // sentinels and _clearedKeys alike) intact on the merged result rather
        // than consuming them - so this.cards always still carries whatever a
        // failed write needs to retry, whether or not a merge ran this time
        // (#735).
        //
        // Capturing markerReleases here, before the write goes out, and only
        // running them below if the write actually lands, is what makes that
        // safe: a marker surviving a failed write is only half the fix. Without
        // release-on-success, it would survive forever - every future merge
        // would keep stripping this field from the fresh gist copy even after
        // this write successfully persisted the deletion, clobbering a value
        // added by another client after this write landed. _captureMarkerReleases
        // snapshots exactly which markers this specific payload resolves and
        // gates every release on the card's _markerVersion being unchanged, so
        // an edit that lands on the same card while this write is still in
        // flight is left alone rather than released early - including a re-clear
        // of the very same field, which a value-only check (still '', still in
        // the array) can't tell apart from the clear this payload confirmed.
        let markerReleases = [];
        if (this._isFlat()) {
            markerReleases = this._captureMarkerReleases(this.cards);
            this.cardData.cards = this._sentinelStrippedPayload(this.cards);
        } else {
            this.cardData.categories = {};
            for (const catId of Object.keys(this.cards)) {
                markerReleases.push(...this._captureMarkerReleases(this.cards[catId]));
                this.cardData.categories[catId] = this._sentinelStrippedPayload(this.cards[catId]);
            }
        }

        // Save card data and stats together in one PATCH (one request, not two).
        const stats = this.computeStats();

        // Try save with one automatic retry. Don't retry auth or rate-limit
        // failures - retrying those just burns more requests against the limit.
        const noRetry = reason => reason === 'auth_expired' || reason === 'rate_limited';
        let result = await githubSync.saveCardData(this.id, this.cardData, stats);
        if (!result.ok && !noRetry(result.reason)) {
            // Brief pause then retry once for transient failures
            await new Promise(r => setTimeout(r, 1500));
            result = await githubSync.saveCardData(this.id, this.cardData, stats);
        }

        if (result.ok) {
            markerReleases.forEach(release => release());
            // statsSaved, not ok: saveCardData drops the stats half whenever the
            // collection read failed for anything but a dead session or a rate
            // limit, and still writes the cards. Recording on ok alone would
            // claim the gist has stats it never got - and suppress the refresh
            // that exists to carry them.
            if (result.statsSaved) this._markStatsSaved(stats);
        }

        return this._applySaveResult(result);
    }

    // Snapshots which local-only markers a card currently carries, as a list of
    // no-arg functions that clear exactly that captured state - not whatever
    // state the card has by the time the caller runs them. Call this right
    // before building the write payload from the same card array, and run the
    // returned functions only once that specific write has confirmed landed
    // (#735 follow-up: releasing on success is what keeps a resolved marker
    // from suppressing a field forever, the same way keeping it alive on a
    // failed write is what stops the field from silently reverting).
    //
    // Every release is gated on card._markerVersion still matching what it was
    // at capture time. A value check alone (still '', still in the array) is
    // not enough: img cleared, then restored, then cleared *again* while the
    // first write is still in flight looks identical to the original clear by
    // value, but the second clear was never part of the payload this write is
    // about to confirm, and releasing it early would silently lose it the
    // moment a later save for it fails - exactly the failure mode #735 exists
    // to close. _clearEmptyFields bumps the version on every edit to the card,
    // so any edit at all since capture - not just one touching this specific
    // field - blocks the release; that only costs a delayed release (the next
    // successful, uninterrupted save re-captures and releases normally), never
    // an incorrect one.
    _captureMarkerReleases(cardArray) {
        if (!Array.isArray(cardArray)) return [];
        const releases = [];
        for (const card of cardArray) {
            const capturedVersion = card._markerVersion;
            const unchanged = () => card._markerVersion === capturedVersion;

            if (card.img === '') {
                releases.push(() => { if (unchanged() && card.img === '') delete card.img; });
            }
            if (card.noCard === false) {
                releases.push(() => { if (unchanged() && card.noCard === false) delete card.noCard; });
            }
            // Snapshot the array contents now, not a reference to the array - a
            // key cleared by a later, still-unwritten edit while this write is in
            // flight appends to the live array (see _recordClearedKeys's carry
            // forward). The version gate above already blocks this release
            // entirely once that happens; the content diff in
            // _releaseClearedKeys is a second, independent safety net specific
            // to _clearedKeys being a list rather than a single value.
            if (Array.isArray(card._clearedKeys) && card._clearedKeys.length > 0) {
                const captured = [...card._clearedKeys];
                releases.push(() => { if (unchanged()) this._releaseClearedKeys(card, captured); });
            }
        }
        return releases;
    }

    // Drops exactly `capturedKeys` from card._clearedKeys, keeping any key a
    // later edit added after those were captured (see _captureMarkerReleases).
    // Sets the array directly rather than going through _recordClearedKeys:
    // that method's carry-forward logic re-adds anything still missing from
    // the card that the new list doesn't name, which is exactly backwards
    // here - `remaining` is already the full correct answer, not a fresh
    // clear that needs the old marker merged into it.
    _releaseClearedKeys(card, capturedKeys) {
        if (!Array.isArray(card._clearedKeys)) return;
        const remaining = card._clearedKeys.filter(key => !capturedKeys.includes(key));
        if (remaining.length === card._clearedKeys.length) return; // nothing captured is still there
        if (remaining.length === 0) {
            delete card._clearedKeys;
        } else {
            Object.defineProperty(card, '_clearedKeys', {
                value: remaining, enumerable: false, writable: true, configurable: true,
            });
        }
    }

    // Reflect a { ok, reason } save result in the sync status and error banner.
    // Returns whether the save succeeded, which is _saveCardData's return value.
    _applySaveResult(result) {
        if (result.ok) {
            this.checklistManager.setSyncStatus('synced', 'Saved');
        } else if (result.reason === 'auth_expired') {
            this.checklistManager.setSyncStatus('error', 'Session expired');
            this._showSaveError('Your session has expired.', 'Sign Out', () => {
                githubSync.logout();
                window.location.reload();
            });
        } else if (result.reason === 'rate_limited') {
            this.checklistManager.setSyncStatus('error', 'Rate limited');
            this._showSaveError('GitHub is temporarily rate-limiting writes. Your changes are saved in memory - wait a minute, then edit again to retry.');
        } else {
            this.checklistManager.setSyncStatus('error', 'Save failed');
            this._showSaveError('Save failed. Your changes are still in memory - try refreshing and editing again.');
        }
        return result.ok;
    }

    // Merge local cards with fresh gist data so external field additions aren't lost
    async _mergeWithFreshGistData() {
        // Guard outside the try: the catch below only warns and lets the save
        // proceed with local data, so a ReferenceError here would silently defeat
        // the overwrite protection this function exists to provide (#560).
        if (typeof githubSync === 'undefined') return;

        // Within the freshness window, trust the merge we already did rather than
        // spending another GET - see FRESH_MERGE_WINDOW_MS above. this.cards is
        // left exactly as-is on every exit below that isn't a completed merge:
        // local-only markers only get resolved into the write payload in
        // _saveCardData on these fallback exits, never by mutating the live
        // cards here, so an unconfirmed write can't cost a marker its only
        // chance to be tried again on the next save (#733). A merge that *does*
        // complete below also keeps every marker intact on the merged result
        // (see _stripLocalOnlyMarkers) for the same reason (#735) - see the
        // comment in _saveCardData above where the write payload is built.
        if (Date.now() - this._lastFreshMergeAt < FRESH_MERGE_WINDOW_MS) return;

        try {
            // Clear cache to get truly fresh data
            githubSync.clearGistCache();

            const freshData = await githubSync.loadCardData(this.id)
                || await githubSync.loadPublicCardData(this.id);
            if (!freshData) return;

            const freshCards = this._isFlat() ? freshData.cards : freshData.categories;
            if (!freshCards) return;

            if (this._isFlat()) {
                this.cards = this._mergeCardArrays(this.cards, freshCards);
            } else {
                for (const catId of Object.keys(this.cards)) {
                    if (freshCards[catId]) {
                        this.cards[catId] = this._mergeCardArrays(this.cards[catId], freshCards[catId]);
                    }
                }
            }
            this._lastFreshMergeAt = Date.now();
        } catch (e) {
            // Non-fatal: proceed with save using local data if merge fails
            console.warn('Failed to merge with fresh gist data:', e);
        }
    }

    // Resolve the img/noCard local-only sentinels into real deletions for the
    // write payload, without mutating the cards they came from - see the comment
    // in _saveCardData for why a copy, not a strip-in-place, is required here.
    // Always copies, even when there's nothing to strip: _saveCardData retries with
    // this same payload on a transient failure, so a card object it still holds a
    // reference to must never be the same one a concurrent edit can go on mutating.
    // Guards against a non-array category too - this.cards comes straight from
    // parsed gist JSON, and a hand-edited gist is something the rest of this file
    // already treats as reachable (see _backfillSyntheticIds).
    _sentinelStrippedPayload(cardArray) {
        if (!Array.isArray(cardArray)) return cardArray;
        return cardArray.map(c => {
            const copy = { ...c };
            if (copy.img === '') delete copy.img;
            if (copy.noCard === false) delete copy.noCard;
            // Ours are always set non-enumerably, so the spread above never
            // copies them from a card this engine produced - but a hand-edited
            // gist can hold either as plain enumerable JSON, and without this
            // it would round-trip straight back into the write.
            delete copy._clearedKeys;
            delete copy._markerVersion;
            return copy;
        });
    }

    // Merge two card arrays: fresh fields as base, local fields overlay
    _mergeCardArrays(localCards, freshCards) {
        const freshMap = new Map();
        freshCards.forEach(c => freshMap.set(this.getCardId(c), c));

        return localCards.map(localCard => {
            const id = this.getCardId(localCard);
            const freshCard = freshMap.get(id);
            // An edit to set/num/variant changes the id, so the local card may not
            // have a fresh counterpart at all - it still needs the same marker
            // cleanup a merged card gets, just with nothing to merge against.
            if (!freshCard) return this._stripLocalOnlyMarkers({ ...localCard }, localCard);
            // Fresh as base preserves externally-added fields,
            // local overlay preserves user's in-session edits
            const merged = { ...freshCard, ...localCard };
            return this._stripLocalOnlyMarkers(merged, localCard);
        });
    }

    // Honor the deletion markers _updateCard leaves on the local card by
    // resolving them against `merged` (the fresh-plus-local result that becomes
    // the new this.cards entry) - but keep the markers alive on `merged` itself
    // rather than consuming them here. A completed merge is not the same as a
    // landed write: if this save's PATCH fails afterward, `this.cards` (already
    // updated by the merge) needs to still carry the markers so the next save's
    // merge can repeat the same deletions against a possibly-still-stale fresh
    // copy (#735). A marker set this way is only cleared for good once a write
    // that actually captured it lands - see _captureMarkerReleases, called from
    // _saveCardData right before the payload _sentinelStrippedPayload builds.
    // Mutates and returns `merged` for convenience.
    _stripLocalOnlyMarkers(merged, localCard) {
        // A hand-edited gist card could carry an enumerable _clearedKeys (or
        // _markerVersion) of its own (spread in from freshCard or localCard);
        // drop both before recording ours so neither can be mistaken for a
        // legitimate marker. _markerVersion isn't restored afterward - a merge
        // produces a new object, and a version capture taken against it simply
        // starts from undefined, which _captureMarkerReleases already handles.
        delete merged._clearedKeys;
        delete merged._markerVersion;
        // Keys the edit cleared: the gist copy is the merge base, so its old
        // value has to be deleted explicitly from `merged` (#686). Array-checked
        // because a hand-edited gist card could carry a _clearedKeys of any
        // shape, and throwing here would skip the merge for the whole checklist.
        // Filtered by _isManagedField for the same reason recording is: a marker
        // read back from gist data must not be able to name an arbitrary field
        // for deletion.
        const cleared = Array.isArray(localCard._clearedKeys)
            ? localCard._clearedKeys.filter(key => this._isManagedField(key))
            : [];
        cleared.forEach(key => delete merged[key]);
        // Re-record on `merged` rather than leaving it deleted, so a future
        // merge still knows to repeat this deletion if today's write never
        // lands (#735). Skipped when there's nothing to record: `merged` never
        // has a _clearedKeys of its own at this point (just deleted above), so
        // an empty `cleared` would only stamp every merged card with a
        // meaningless _clearedKeys: [].
        if (cleared.length > 0) this._recordClearedKeys(merged, cleared);

        // img: '' and noCard: false are enumerable on localCard, so the
        // {...freshCard, ...localCard} spread that built `merged` already
        // carries them through unchanged - nothing to do here. This function
        // used to delete them at this point, which is exactly what let the
        // gist's stale value come back on a later merge if this save's write
        // then failed (#735): the sentinel needs to survive on this.cards until
        // a write actually lands, not just until a merge completes.
        return merged;
    }

    _showSaveError(message, actionLabel, actionFn) {
        // Show a dismissible error banner at the top of the page
        const existing = document.querySelector('.save-error-banner');
        if (existing) existing.remove();
        const banner = document.createElement('div');
        banner.className = 'save-error-banner';

        const span = document.createElement('span');
        span.textContent = message;
        banner.appendChild(span);

        if (actionLabel && actionFn) {
            const actionBtn = document.createElement('button');
            actionBtn.className = 'save-error-action';
            actionBtn.textContent = actionLabel;
            actionBtn.addEventListener('click', actionFn);
            banner.appendChild(actionBtn);
        }

        const closeBtn = document.createElement('button');
        closeBtn.textContent = '\u00d7';
        closeBtn.addEventListener('click', () => banner.remove());
        banner.appendChild(closeBtn);

        document.body.prepend(banner);
    }

    // ========================================
    // Theme & Page Setup
    // ========================================

    _applyTheme() {
        const theme = this.config.theme || {};
        const primary = theme.primaryColor || '#667eea';
        const dark = theme.darkColor || '#764ba2';
        const accent = theme.accentColor || primary;
        const isDark = theme.darkTheme || false;

        // Derive text colors with sufficient contrast against the effective card background
        const cardBg = isDark ? '#1a1a1a' : '#ffffff';
        this._cardBg = cardBg;
        const linkColor = this._ensureContrast(primary, cardBg, 4.5);
        const accentText = this._ensureContrast(accent, cardBg, 3);
        const textColor = this._ensureContrast(isDark ? '#cccccc' : '#333333', cardBg, 7);
        const textMuted = this._ensureContrast(isDark ? '#999999' : '#666666', cardBg, 4.5);
        const textLight = this._ensureContrast(isDark ? '#777777' : '#999999', cardBg, 3);
        // Header text: ensure contrast against the primary/dark gradient used for section headers
        const headerText = this._ensureContrast('#ffffff', primary, 3);

        let css = `:root {
            --color-primary: ${primary};
            --color-primary-dark: ${dark};
            --color-accent: ${accent};
            --color-link: ${linkColor};
            --color-accent-text: ${accentText};
            --color-text: ${textColor};
            --color-text-muted: ${textMuted};
            --color-text-light: ${textLight};
            --color-header-text: ${headerText};
        }\n`;

        if (isDark) {
            css += `
            :root {
                --color-background: linear-gradient(135deg, ${dark} 0%, #1a1a1a 100%);
                --color-surface: rgba(255,255,255,0.05);
                /* Opaque, unlike --color-surface: anything floating over the
                   card grid shows it straight through a 5% wash. */
                --color-surface-overlay: #262626;
                /* Never defined before, so every var(--color-border, #ddd) in
                   the filter UI drew a near-white line on a dark page. */
                --color-border: rgba(255,255,255,0.15);
                --auth-bg: rgba(0,0,0,0.2);
                --stat-bg: rgba(255,255,255,0.1);
                --stat-value-color: ${accent};
                --stat-label-color: ${textMuted};
                --card-border: transparent;
                --card-hover-color: rgba(255,255,255,0.2);
                --card-owned-bg: rgba(255,255,255,0.1);
                --card-owned-border: ${accent};
                --nav-bg: linear-gradient(180deg, ${dark} 0%, #1a1a1a 100%);
            }
            body {
                background: linear-gradient(135deg, ${dark} 0%, #1a1a1a 100%);
                min-height: 100vh;
                color: ${textColor};
            }
            .page-header {
                background: rgba(0,0,0,0.3);
                padding: 20px 20px 24px;
                margin-bottom: 24px;
                position: relative;
            }
            .page-header::after {
                content: '';
                position: absolute;
                bottom: 0; left: 0; right: 0;
                height: 3px;
                background: linear-gradient(90deg, transparent, ${accent}, transparent);
            }
            h1 {
                background: linear-gradient(180deg, #d0d0d0 0%, ${accent} 100%);
                -webkit-background-clip: text;
                -webkit-text-fill-color: transparent;
                background-clip: text;
            }
            .subtitle { color: ${textLight}; }
            .stat {
                background: rgba(0,0,0,0.3);
                border: 1px solid rgba(255,255,255,0.08);
            }
            .stat-value { color: ${textMuted}; }
            .stat-value.highlight { color: ${accent}; }
            .group-header {
                background: linear-gradient(135deg, ${dark} 0%, #1a1a1a 100%);
                border-bottom-color: ${accent};
            }
            .section-group {
                background: rgba(255,255,255,0.03);
            }
            select, input[type="text"] {
                border: 1px solid rgba(255,255,255,0.2);
                background: rgba(0,0,0,0.3);
                color: ${textColor};
            }
            .filters {
                background: rgba(255,255,255,0.03);
                box-shadow: none;
                border: 1px solid rgba(255,255,255,0.05);
            }
            .card {
                background: rgba(255,255,255,0.05);
                border: 2px solid transparent;
            }
            .card:hover {
                border-color: rgba(255,255,255,0.2);
                box-shadow: 0 10px 30px rgba(0,0,0,0.3);
            }
            .card.owned {
                border-color: ${accent};
                background: rgba(255,255,255,0.1);
            }
            .player-name { color: ${textColor}; }
            .card-image-wrapper {
                border-radius: 8px;
            }
            .card-image.placeholder {
                border-color: rgba(255,255,255,0.15);
                color: rgba(255,255,255,0.4);
            }
            `;
        } else {
            // Light theme overrides - keep it clean, let colors come through in accents
            css += `
            .page-header::after {
                content: '';
                position: absolute;
                bottom: 0; left: 0; right: 0;
                height: 3px;
                background: linear-gradient(90deg, transparent, ${accent}, transparent);
            }
            h1 {
                background: linear-gradient(180deg, #e0e0e0 0%, ${accent} 100%);
                -webkit-background-clip: text;
                -webkit-text-fill-color: transparent;
                background-clip: text;
            }
            .stat-value.highlight { color: ${accent}; }
            .card.owned {
                border-color: ${accent};
            }
            .player-name { color: ${linkColor}; font-size: 14px; font-weight: bold; margin-bottom: 4px; }
            .group-header {
                border-bottom-color: ${accent};
            }
            `;
        }

        // Position abbreviation (both themes)
        css += `
            .player-position { font-size: 10px; font-weight: 400; opacity: 0.3; margin-left: -3px; letter-spacing: 0.5px; }
            .player-position::before { content: '\\00B7'; margin: 0 1px; opacity: 0.5; }
        `;

        // Category-specific header colors (including subcategories)
        if (this.config.categories) {
            const headerTextColor = (gradient) => {
                const colors = gradient.match(/#[0-9a-fA-F]{6}/g) || [];
                if (colors.length === 0) return '';
                // Use the first gradient color (where text sits) for contrast check
                const hex = colors[0];
                const r = parseInt(hex.slice(1, 3), 16) / 255;
                const g = parseInt(hex.slice(3, 5), 16) / 255;
                const b = parseInt(hex.slice(5, 7), 16) / 255;
                const toLinear = (c) => c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
                const lum = 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
                return lum > 0.4 ? ' color: #1a1a1a;' : ' color: #ffffff;';
            };
            this.config.categories.forEach(cat => {
                if (cat.gradient) {
                    const selector = cat.children ? `.group-header.cat-${cat.id}` : `.section-header.cat-${cat.id}`;
                    css += `${selector} { background: ${cat.gradient};${headerTextColor(cat.gradient)} }\n`;
                }
                if (cat.children) {
                    cat.children.forEach(child => {
                        if (child.gradient) {
                            css += `.section-header.cat-${child.id} { background: ${child.gradient};${headerTextColor(child.gradient)} }\n`;
                        }
                    });
                }
            });
        }

        // A solid root colour, under the body's gradient. Safari since iOS 26
        // ignores theme-color and tints its toolbars by sampling the page
        // background, and a gradient gives it nothing to sample, so it drew
        // them white. This also fills the overscroll area above the nav.
        const pageColor = ChecklistEngine._pageColor(isDark, dark);
        css += `\nhtml { background-color: ${pageColor}; }\n`;

        // Page-specific custom CSS
        if (this.config.customCss) {
            css += this.config.customCss;
        }

        document.getElementById('dynamic-theme').textContent = css;
        ChecklistEngine._setThemeColor(pageColor);
    }

    // One solid colour standing in for the page background, for browsers to
    // paint their own toolbars with: the root background (Safari 26+) and
    // <meta name="theme-color"> (older Safari). For a dark theme this is the
    // gradient's midpoint, dark colour into #1a1a1a.
    static _pageColor(isDark, darkColor) {
        if (!isDark) return '#f5f5f5';
        if (!/^#[0-9a-f]{6}$/i.test(darkColor || '')) return '#1a1a1a';
        const mid = (i) => Math.round((parseInt(darkColor.slice(i, i + 2), 16) + 0x1a) / 2)
            .toString(16).padStart(2, '0');
        return `#${mid(1)}${mid(3)}${mid(5)}`;
    }

    static _setThemeColor(color) {
        let meta = document.querySelector('meta[name="theme-color"]');
        if (!meta) {
            meta = document.createElement('meta');
            meta.name = 'theme-color';
            document.head.appendChild(meta);
        }
        meta.content = color;
    }

    // Adjusts a color (darken or lighten) until it meets the target contrast ratio against bg
    _ensureContrast(fgHex, bgHex, targetRatio) {
        const parse = (hex) => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
        const toHex = (r, g, b) => `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
        const luminance = ([r, g, b]) => {
            const toLinear = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
            return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
        };
        const contrast = (l1, l2) => (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        const bgL = luminance(parse(bgHex));
        let [r, g, b] = parse(fgHex);
        // Lighten for dark backgrounds, darken for light backgrounds
        const lighten = bgL < 0.5;
        const factor = lighten ? 1.18 : 0.85;
        for (let i = 0; i < 25; i++) {
            if (contrast(luminance([r, g, b]), bgL) >= targetRatio) return toHex(r, g, b);
            if (lighten) {
                r = Math.min(255, Math.round(r * factor + (255 - r) * 0.1));
                g = Math.min(255, Math.round(g * factor + (255 - g) * 0.1));
                b = Math.min(255, Math.round(b * factor + (255 - b) * 0.1));
            } else {
                r = Math.round(r * factor);
                g = Math.round(g * factor);
                b = Math.round(b * factor);
            }
        }
        return toHex(r, g, b);
    }

    _setPageMeta() {
        document.title = this.config.title || 'Checklist';
        document.getElementById('page-title').textContent = this.config.title || '';
        const subtitle = document.getElementById('page-subtitle');
        if (this.config.subtitle) {
            subtitle.textContent = this.config.subtitle;
            subtitle.style.display = '';
        } else {
            subtitle.textContent = '';
            subtitle.style.display = 'none';
        }

        // Intro text
        const introEl = document.getElementById('page-intro');
        if (this.config.introHtml) {
            introEl.innerHTML = `<div class="intro-text">${this.config.introHtml}</div>`;
        }

        // Total label
        // Always assigned, never only-when-set: the settings modal can now
        // clear this field, and a config that no longer carries a label has to
        // put the default back rather than leave the old text on screen (#773).
        const totalLabel = document.getElementById('total-label');
        if (totalLabel) {
            totalLabel.textContent = this.config.totalLabel || DEFAULT_COUNT_LABEL;
        }

        // Est. Value counts every owned card, including the extra categories the
        // count beside it deliberately leaves out - so under a heading reading
        // "Main Cards" it looks like it covers only those (#773). Qualified only
        // where the two actually differ: with no extras, or with no main
        // categories at all (computeStats then counts everything), the two
        // scopes are identical and the qualifier would be noise.
        const valueLabel = document.getElementById('value-label');
        if (valueLabel) {
            valueLabel.textContent = this._countExcludesExtras()
                ? 'Est. Value (all cards)'
                : 'Est. Value';
        }
    }

    // Delegates to the shared rule so the header and the index card cannot
    // disagree about which checklists exclude cards from their own count (#775).
    _countExcludesExtras() {
        return countExcludesExtras(this.config);
    }

    // "$X to complete" is accumulated in the counted-categories loop only, so it
    // shares the count's scope, not the value's. Directly under a heading
    // reading "Est. Value (all cards)" that is the very conflation #773 is
    // about, one line lower - so where the scopes differ it names its own.
    _neededValueSuffix() {
        return ` to complete${completionScopeSuffix(this.config, this.config.totalLabel)}`;
    }

    // ========================================
    // Data Shape Helpers
    // ========================================

    _isFlat() {
        return this.config.dataShape === 'flat';
    }

    _getDefaultCategory() {
        if (this._isFlat()) return null;
        const cats = this.config.categories || [];
        const main = cats.find(c => c.isMain !== false) || cats[0];
        if (!main) return null;
        // If the category has children, default to first child
        if (main.children && main.children.length > 0) return main.children[0].id;
        return main.id;
    }

    // Migrate card data when dataShape changes. Must be called BEFORE updating this.config.
    _migrateDataShape(newConfig) {
        const oldShape = this.config.dataShape || 'categories';
        const newShape = newConfig.dataShape || 'categories';
        if (oldShape === newShape) return false;

        if (newShape === 'flat') {
            // Categories → Flat: flatten all category arrays into a single array
            const allCards = [];
            const categories = this.config.categories || [];
            categories.forEach(cat => {
                if (cat.children && cat.children.length > 0) {
                    cat.children.forEach(child => {
                        (this.cards[child.id] || []).forEach(c => allCards.push(c));
                    });
                } else {
                    (this.cards[cat.id] || []).forEach(c => allCards.push(c));
                }
            });
            this.cards = allCards;
            this.cardData = { cards: allCards };
        } else {
            // Flat → Categories: put all cards into the first category
            const catMap = {};
            (newConfig.categories || []).forEach(cat => {
                if (cat.children && cat.children.length > 0) {
                    cat.children.forEach(child => { catMap[child.id] = []; });
                } else {
                    catMap[cat.id] = [];
                }
            });
            const cats = newConfig.categories || [];
            const main = cats.find(c => c.isMain !== false) || cats[0];
            const defaultCat = main?.children?.[0]?.id || main?.id;
            if (defaultCat && this.cards.length > 0) {
                catMap[defaultCat] = [...this.cards];
            }
            this.cards = catMap;
            this.cardData = { categories: catMap };
        }
        return true;
    }

    // ========================================
    // Card ID
    // ========================================

    getCardId(card) {
        // An explicit id wins - no-card entries have no set/num/variant to hash -
        // but only if it's a safe id (see isSafeCardId in shared.js)
        if (isSafeCardId(card.id)) return card.id;
        if (this.config.cardDisplay?.includePlayerInCardId) {
            // btoa throws on non-Latin-1 input, so replace those characters the
            // same way index.html and shopping-list.js do - all three must agree
            return btoa(((card.player || '') + (card.set || '') + (card.num || '') + (card.variant || '')).replace(/[^\x00-\xFF]/g, '_')).replace(/[^a-zA-Z0-9]/g, '');
        }
        return this.checklistManager.getCardId(card);
    }

    isOwned(cardId) {
        return this.checklistManager.isOwned(cardId);
    }

    // ========================================
    // Ownership
    // ========================================

    // One delegated change listener for every owned checkbox. renderCards() only
    // rewrites #sections-container's innerHTML and never replaces the element, so
    // this survives re-renders - attaching it per render would stack duplicates.
    _initOwnedToggle() {
        if (this._ownedToggleBound) return;
        const container = document.getElementById('sections-container');
        if (!container) return;
        this._ownedToggleBound = true;
        container.addEventListener('change', (e) => {
            const checkbox = e.target.closest?.('input[type="checkbox"][data-card-id]');
            if (!checkbox) return;
            this.setOwned(checkbox.dataset.cardId, checkbox.checked);
        });
    }

    // One delegated click listener for collection-link cards, replacing an inline
    // onclick that built a JS string from the link. Same re-render reasoning as
    // _initOwnedToggle.
    _initCollectionLinkNav() {
        if (this._collectionLinkNavBound) return;
        const container = document.getElementById('sections-container');
        if (!container) return;
        this._collectionLinkNavBound = true;
        container.addEventListener('click', (e) => {
            // The card holds real links (the "View Full Collection" anchor, and the
            // image's wrapping anchor); let the browser follow those rather than
            // navigating on top of them.
            if (e.target.closest?.('a')) return;
            const card = e.target.closest?.('.card.collection-link[data-collection-link]');
            if (!card) return;
            const link = card.dataset.collectionLink;
            if (link) window.location.href = link;
        });
    }

    // Restores what the card image's inline onerror used to do. Image error events
    // do not bubble, so unlike the other two delegated listeners this one has to
    // listen in the capture phase to see them from an ancestor.
    _initImageFallback() {
        if (this._imageFallbackBound) return;
        const container = document.getElementById('sections-container');
        if (!container) return;
        this._imageFallbackBound = true;
        container.addEventListener('error', (e) => {
            const img = e.target;
            if (img?.tagName !== 'IMG' || !img.classList.contains('card-image')) return;
            CardRenderer.replaceBrokenImage(img);
        }, true);
    }

    // A collection tile's stack is laid out for upright cards: three portraits
    // fanned over each other. A landscape card - a Flawless patch, a horizontal
    // insert - is twice as wide at the same width setting and sprawls across the
    // others. Nothing in the card data says which way a card is turned, so this
    // finds out the only way it can, from the image once it has loaded, and swaps
    // a landscape one (or one that fails to load) for the linked checklist's next
    // best image. Each stack image stays hidden until it has passed (see
    // .card-stack img in shared.css), so the swap is never seen.
    //
    // Rejections are remembered for the page's life, and _stackSources skips
    // them, so the re-render every owned toggle triggers starts from the
    // corrected stack instead of repeating the swap. Load and error events do not
    // bubble, hence the capture phase, as in _initImageFallback.
    _initStackImageCheck() {
        if (this._stackImageCheckBound) return;
        const container = document.getElementById('sections-container');
        if (!container) return;
        this._stackImageCheckBound = true;
        container.addEventListener('load', (e) => this._checkStackImage(e.target, false), true);
        container.addEventListener('error', (e) => this._checkStackImage(e.target, true), true);
    }

    _checkStackImage(img, failed) {
        if (img?.tagName !== 'IMG' || !img.parentElement?.classList.contains('card-stack')) return;
        const src = img.getAttribute('src');
        const landscape = !failed && img.naturalWidth > img.naturalHeight;
        if (!failed && !landscape) {
            img.classList.add('stack-ok');
            return;
        }

        this._stackRejected ||= new Set();
        this._stackRejected.add(src);
        const stack = img.parentElement;
        const tile = stack.closest('.card.collection-link');
        const linked = (this._linkedImages || {})[collectionLinkTargetId(tile?.dataset.collectionLink)];
        const inStack = new Set([...stack.querySelectorAll('img')].map(el => el.getAttribute('src')));
        const spare = (linked?.ranked || []).find(s => !inStack.has(s) && !this._stackRejected.has(s));

        if (spare) {
            img.classList.remove('stack-ok');
            img.setAttribute('src', spare);
        } else if (failed) {
            // Nothing left to try. A gap reads better than a broken-image icon.
            img.remove();
        } else {
            // A landscape card beats an empty slot
            img.classList.add('stack-ok');
        }
    }

    // toggleOwned synchronously calls onOwnedChange, which re-renders the cards
    // (re-applying the owned class from stored state) and updates the stats. So
    // there is deliberately nothing to do here beyond delegating - touching the
    // clicked checkbox afterwards would be operating on a detached node.
    setOwned(cardId, nowOwned) {
        this.checklistManager.toggleOwned(cardId, nowOwned);
    }

    // ========================================
    // Price
    // ========================================

    // The single whole-dollar rule (#761), not the bare field. It coerces, so a
    // hand-edited gist storing price as a string ("25") still adds and subtracts
    // like a number rather than concatenating, and a garbage string still lands
    // on 0 - both of which this used to do with Number(...) || 0.
    //
    // It also *normalizes*, which is what keeps the filter, the sorts, the stats
    // and the price slider agreeing with the badge. Applying the floor only at
    // display would mean a card whose badge reads $1 gets filtered out by a $1
    // minimum, and ten 40c cards showing ten $1 badges over a $4 total.
    getPrice(card) {
        return CardRenderer.normalizePrice(card.price);
    }

    getPriceThresholds() {
        return this.config.cardDisplay?.priceThresholds || { mid: 3, high: 10 };
    }

    // ========================================
    // Card Rendering
    // ========================================

    _playerNameHtml(card) {
        const posHtml = card.position
            ? ` <span class="player-position">${sanitizeText(card.position)}</span>`
            : '';
        return `<div class="player-name">${sanitizeText(card.player)}${posHtml}</div>`;
    }

    // What a subtitle line says. A yes/no field (type 'checkbox') stores true
    // and shows its own label - "Ring of Fame" - rather than the word "true".
    // The same holds for a text field holding true, which is what a field
    // switched from yes/no back to text still has stored until it is retyped.
    // A yes/no field still holding the text it had before the switch (every
    // Ring of Fame card did) shows the label too, so the switch needs no data
    // migration and cannot leave two spellings of the same pill.
    static _subtitleText(value, config) {
        return config.type === 'checkbox' || value === true ? config.label : value;
    }

    _subtitleLinesHtml(card) {
        const customFields = this.config.customFields || {};
        const subtitleFields = Object.entries(customFields)
            .filter(([key, c]) => c.position === 'bottom' && card[key]);
        if (subtitleFields.length === 0) return '';
        let html = '';
        subtitleFields.forEach(([key, config]) => {
            // Validate before _ensureContrast rather than trusting it to launder
            // the value: it parses six-digit hex, so anything else comes back as
            // '#04NaNNaN' and the subtitle loses its colour entirely. Its
            // returning only toHex() output is also what keeps this style
            // attribute injection-free today, and an early-out returning fgHex
            // unchanged would quietly undo that. See isSafeColor in shared.js.
            const fg = isSafeColor(config.color) ? config.color : '#888888';
            const color = this._ensureContrast(fg, this._cardBg || '#ffffff', 4.5);
            const r = parseInt(color.slice(1, 3), 16), g = parseInt(color.slice(3, 5), 16), b = parseInt(color.slice(5, 7), 16);
            const pillStyle = config.pill ? `;background:rgba(${r},${g},${b},0.12)` : '';
            const pillClass = config.pill ? ' pill' : '';
            html += `<div class="card-subtitle-line${pillClass}" style="color:${color}${pillStyle}">${sanitizeText(ChecklistEngine._subtitleText(card[key], config))}</div>`;
        });
        return html;
    }

    createCardElement(card) {
        // Track rendered card for filter-only updates
        const cardIdx = this._renderedCards.length;
        this._renderedCards.push(card);

        // noCard wins over collectionLink, matching every other noCard check
        const isCollectionLink = card.collectionLink && !card.noCard;
        // A collection link card gets an id too, so the context menu can tell one
        // from another; its ownership is still derived, never stored.
        const cardId = this.getCardId(card);
        const owned = !isCollectionLink && cardId ? this.isOwned(cardId) : false;
        const price = this.getPrice(card);
        const showPlayer = this.config.cardDisplay?.showPlayerName !== false && card.player;
        const searchPrefix = card.player ? card.player :
            (this.config.cardDisplay?.showPlayerName === false && (this.config.searchPrefix || this.config.title) ? (this.config.searchPrefix || this.config.title) : '');
        const defaultSearch = encodeURIComponent(CardRenderer.buildDefaultSearch(card, searchPrefix));
        const searchUrl = CardRenderer.getEbayUrl(card.search || defaultSearch);
        const priceSearchTerm = card.priceSearch || defaultSearch;
        const scpUrl = CardRenderer.getScpUrl(priceSearchTerm);
        const thresholds = this.getPriceThresholds();

        // Clean up type display
        const displayType = (card.type || '').replace(/\s*RC\b/gi, '').replace(/\bBase\b/gi, '').trim();
        const displayVariant = card.variant || '';

        // No-card entries: person is on the list but no card exists
        if (card.noCard) {
            const safeId = sanitizeAttr(cardId);
            let noCardHtml = `<div class="card no-card" id="card-${safeId}" data-card-id="${safeId}" data-card-idx="${cardIdx}">`;
            noCardHtml += `<div class="card-image-wrapper">`;
            noCardHtml += CardRenderer.renderNoCardBadge(this.config.noCardLabel);
            noCardHtml += `</div>`;
            if (showPlayer) {
                noCardHtml += this._playerNameHtml(card);
            } else {
                // Without a player name there is no image to identify the tile by,
                // so fall back to the first field that names the entry
                const label = card.set || card.player || card.num || '';
                if (label) noCardHtml += `<div class="card-title">${sanitizeText(label)}</div>`;
            }
            noCardHtml += this._subtitleLinesHtml(card);
            // No owned control and no search links: there is no card to own, and
            // an eBay or price lookup for one that was never printed is always empty.
            noCardHtml += `</div>`;
            return noCardHtml;
        }

        // Collection link cards (special type)
        if (isCollectionLink) {
            return this._renderCollectionLinkCard(card, cardIdx, cardId);
        }

        const cardClass = `card ${owned ? 'owned' : ''}`.trim();

        let html = `<div class="${cardClass}" id="card-${sanitizeAttr(cardId)}" data-card-idx="${cardIdx}" data-price="${sanitizeAttr(price)}"${card.sport ? ` data-sport="${sanitizeAttr(card.sport)}"` : ''}${card.era ? ` data-era="${sanitizeAttr(card.era)}"` : ''} data-type="${sanitizeAttr(card.type || '')}">`;
        html += `<div class="card-image-wrapper">`;
        html += CardRenderer.renderAttributeBadges(card, this.config.customFields);
        html += CardRenderer.renderPriceBadge(price, thresholds);
        html += CardRenderer.renderCardImage(card.img, card.set, searchUrl);
        html += `</div>`;

        // Player name (JMU, Washington QBs) with optional position
        if (showPlayer) html += this._playerNameHtml(card);

        // Custom subtitle lines (config-driven)
        html += this._subtitleLinesHtml(card);

        // Card info (set, number, variant)
        if (card.set) {
            let titleHtml = sanitizeText(card.set);
            if (card.num) {
                const num = card.num.startsWith('#') ? card.num : '#' + card.num;
                titleHtml += ` <span class="card-number">${sanitizeText(num)}</span>`;
            }
            html += `<div class="card-title">${titleHtml}</div>`;
        }
        if (displayVariant) html += `<div class="card-variant">${sanitizeText(displayVariant)}</div>`;
        if (displayType) {
            html += `<div class="card-type">${sanitizeText(displayType)}</div>`;
        }

        // Card actions
        const isReadOnly = this.checklistManager.isReadOnly;
        html += `<div class="card-actions${isReadOnly && !owned ? ' links-only' : ''}">`;
        html += CardRenderer.renderOwnedControl(cardId, owned, isReadOnly);
        html += CardRenderer.renderSearchLinks(searchUrl, scpUrl);
        html += `</div>`;

        html += `</div>`;
        return html;
    }

    _renderCollectionLinkCard(card, cardIdx, cardId) {
        // Scheme-checked so a 'javascript:' link cannot execute from the href or
        // from the delegated navigation, then attribute-escaped so a quote in it
        // cannot close the attribute.
        const link = sanitizeLinkUrl(card.collectionLink);
        const safeLink = sanitizeAttr(link);
        // Omitted rather than emitted empty when the card has yet to be backfilled:
        // two id-less cards would otherwise share one document id.
        const safeId = sanitizeAttr(cardId);
        const idAttrs = cardId ? ` id="card-${safeId}" data-card-id="${safeId}"` : '';

        // Badge: the linked checklist's live stats, or nothing. Both counts come
        // out of the gist's stats file and land in a text node, so both are
        // escaped. No stored fallback: every checklist gets a stats entry when it
        // is created and rewrites it on every save, so a missing entry means the
        // target is gone, and a count for a checklist that no longer exists is
        // worse than no badge at all.
        let badgeHtml = '';
        const linkedId = collectionLinkTargetId(card.collectionLink);
        const linkedStats = linkedId ? (this._linkedStats || {})[linkedId] : null;
        if (linkedStats && typeof linkedStats.owned === 'number') {
            badgeHtml = `<span class="collection-badge">${sanitizeText(linkedStats.owned)} / ${sanitizeText(linkedStats.total)} CARDS</span>`;
        }

        // Image: card stack, or a single image when there is no usable stack.
        //
        // Each stack entry becomes a fetch target, so it gets the same scheme
        // check every other URL in the render path gets. This field is editable
        // from the card editor's Stack Images box, so the values are no longer
        // only ever hand-written gist JSON. An entry that fails the check is
        // dropped rather than emitted as src="", which renders a broken-image
        // icon; a stack left empty by that filter falls through to the
        // single-image path, exactly as a card with no stack at all does.
        // Array-checked because a hand-edited gist could hold a bare string,
        // which has a length but no map.
        const stackSrcs = this._stackSources(card);

        let imageHtml;
        if (stackSrcs.length > 0) {
            const imgs = stackSrcs.map(src =>
                `<img src="${sanitizeAttr(src)}" alt="" loading="lazy">`
            ).join('');
            imageHtml = `<div class="card-stack">${imgs}</div>`;
        } else {
            // renderCardImage escapes its own arguments, so pass the unescaped link
            imageHtml = CardRenderer.renderCardImage(card.img, card.player, link);
        }

        // The name line and the subtitle lines under it are the same helpers a
        // regular card uses, so a tile carries whatever this checklist shows for a
        // player - position, years, accomplishments, a Ring of Fame pill - rather
        // than the bare name. The editor already saves those fields on a link card.
        //
        // The whole card navigates, but via one delegated click listener
        // (_initCollectionLinkNav) reading data-collection-link. There is no inline
        // handler, so a quote in the link has no JS string to break out of.
        // data-card-id is what the context menu reads to know which card was
        // right-clicked; without it, Edit resolves to the empty id and finds
        // nothing, which is why these cards were previously gist-only to edit.
        return `<div class="card collection-link"${idAttrs} data-card-idx="${cardIdx}" data-collection-link="${safeLink}">
            <div class="card-image-wrapper">
                ${badgeHtml}
                ${imageHtml}
            </div>
            ${this._playerNameHtml(card)}
            ${this._subtitleLinesHtml(card)}
            <a href="${safeLink}" class="collection-cta">View Full Collection</a>
        </div>`;
    }

    // ========================================
    // Filters
    // ========================================

    _renderFilters() {
        const container = document.getElementById('filters-container');
        // Dropped up front so a re-render for a checklist with no priced cards
        // cannot leave the previous one's bands behind for _matchingPriceBand.
        this._priceBands = [];
        let sorts = this.config.sortOptions || ['default', 'year', 'set', 'price-low', 'price-high', 'owned', 'needed'];
        const defaultSort = this.config.defaultSortMode;
        // Remove the defaultSortMode from the list since "Default" already applies it
        if (defaultSort) {
            sorts = sorts.filter(s => s !== defaultSort);
        }
        const customFilters = this.config.customFilters || [];

        // The row holds what is reached for constantly; `panel` holds everything
        // that narrows, behind one disclosure (#785). The row had grown to 13
        // controls with no hierarchy and no responsive rules at all.
        //
        // Every control keeps the id it had. _applyFilters reads them by id from
        // `document`, not by position, so this is a layout change and the
        // filtering logic is untouched.
        let html = '';
        let panel = '';

        // Sort dropdown - ordering, not narrowing, so it stays in the row.
        if (sorts.length > 1) {
            html += `<select id="sort-filter">`;
            sorts.forEach(s => {
                const label = this._getSortLabel(s);
                html += `<option value="${sanitizeAttr(s)}">${sanitizeText(label)}</option>`;
            });
            html += `</select>`;
        }

        // Status filter
        panel += `<div class="filter-row"><span class="filter-row-label" id="status-filter-label">Status</span>
            <select id="status-filter" aria-labelledby="status-filter-label">
                <option value="all">All Cards</option>
                <option value="owned">Owned Only</option>
                <option value="need">Needed Only</option>
            </select></div>`;

        // Custom filter dropdowns (sport, era, etc.)
        customFilters.forEach(f => {
            const labelId = `${sanitizeAttr(f.id)}-filter-label`;
            panel += `<div class="filter-row"><span class="filter-row-label" id="${labelId}">${sanitizeText(ChecklistEngine._customFilterHeading(f))}</span>`;
            // aria-labelledby, not just a neighbouring span: the Price and Type
            // rows name their groups that way and these selects had no
            // accessible name at all.
            panel += `<select id="${sanitizeAttr(f.id)}-filter" aria-labelledby="${labelId}">`;
            panel += `<option value="all">${sanitizeText(f.allLabel || 'All')}</option>`;
            f.options.forEach(opt => {
                panel += `<option value="${sanitizeAttr(opt.value)}">${sanitizeText(opt.label)}</option>`;
            });
            panel += `</select></div>`;
        });

        // Attribute toggle filters (Auto / Patch / Numbered / Rookie). Unlike the
        // dropdowns above, these are checkboxes: any combination can be active at
        // once and they AND together with every other filter in _filterCard.
        // The helpers below take the flattened card list so it's only built once.
        const allCards = this._getAllCardsFlat();
        const quickDefs = this._quickFilterDefs(allCards);
        if (quickDefs.length > 0) {
            const toggles = quickDefs.map(d => `<button type="button" class="filter-btn quick-filter-btn" data-quick-filter="${sanitizeAttr(d.key)}" aria-pressed="false">${sanitizeText(d.label)}</button>`).join('');
            panel += `<div class="filter-row"><span class="filter-row-label" id="quick-filter-label">Type</span>
                <div class="filter-row-group" role="group" aria-labelledby="quick-filter-label">${toggles}</div></div>`;
        }

        // Price bands, plus exact fields. Omitted entirely when nothing on this
        // checklist has a price, so it never shows up as a dead control.
        //
        // Replaced a dual-handle slider (#772). That slider mapped its position
        // through this checklist's own sorted prices, because a linear track
        // would have put half this collection inside the first fraction of its
        // width - a real problem, solved in a way nobody could read off the
        // control. Bands keep the same property (they come from the same
        // distribution) while being something you can aim at, and the exact
        // fields cover what no band happens to express.
        // Computed once and handed to _initPriceFilter below: the chips' data-band
        // indices and the array they index have to be the same array.
        const priceBands = this._getPriceBands(allCards);
        // Whether anything here is priced at all, which is what decides between
        // rendering the price controls and omitting them. A linear scan rather
        // than _getPriceBounds: that sorts every price to find a ceiling this
        // caller never reads, and _getPriceBands above has already paid for one
        // sort of the same list.
        const hasPricedCards = allCards.some(c => this.getPrice(c) > 0);
        // Nit 11 from review: bands can come back empty while cards are still
        // priced (everything under the first edge, or above the last). The
        // exact fields are the only way to filter on price at all then - and
        // the only way to hide unpriced cards - so they render regardless.
        if (hasPricedCards) {
            const chips = priceBands.map((b, i) => `<button type="button" class="filter-btn price-band-btn" data-band="${i}" aria-pressed="false">${sanitizeText(b.label)}</button>`).join('');
            const bandGroup = chips
                ? `<div class="filter-row-group" role="group" aria-labelledby="price-filter-label">${chips}</div>`
                : '';
            panel += `<div class="filter-row" id="price-filter">
                <span class="filter-row-label" id="price-filter-label">Price</span>
                <div class="price-filter-controls">
                ${bandGroup}
                <div class="price-exact">
                    <input type="text" id="price-min-filter" inputmode="decimal" placeholder="Min" aria-label="Minimum price in dollars">
                    <span class="price-exact-sep" aria-hidden="true">to</span>
                    <input type="text" id="price-max-filter" inputmode="decimal" placeholder="Max" aria-label="Maximum price in dollars">
                </div>
                </div>
            </div>`;
        }

        // Search first: it is the control reached for most, and the only one
        // that grows to fill what the others leave.
        html = `<span class="search-wrapper"><input type="text" id="search" placeholder="Search cards..." aria-label="Search cards"><button class="search-clear" type="button" aria-label="Clear search">&times;</button></span>` + html;

        if (panel) {
            html += `<div class="filter-disclosure">
                <button type="button" class="filter-btn filter-toggle" id="filters-toggle" aria-expanded="false" aria-controls="filters-panel" aria-label="Filters">Filters<span class="filter-count" id="filter-count" aria-hidden="true" hidden></span></button>
                <div class="filter-panel" id="filters-panel" role="group" aria-labelledby="filters-toggle" hidden><div class="filter-panel-body">${panel}</div><div class="filter-panel-footer"><button type="button" class="filter-btn panel-clear" id="panel-clear-filters" disabled>Clear filters</button></div></div>
            </div>`;
        }

        // Reorder button (visible when sort=Manual and user is owner)
        html += `<button id="reorder-btn" class="filter-btn" style="display:none">Reorder</button>`;

        // Logged out there is no nav dropdown at all (AuthUI.update() renders
        // nothing without a token), so this is the only place the export can live.
        // It needs no auth: the dialog exports the cards already in memory.
        if (!window.githubSync?.isLoggedIn() && window.ChecklistExport) {
            html += `<button id="checklist-export-btn" class="filter-btn">Export</button>`;
        }

        // The active-filter chips live outside the bar so hiding the controls
        // never hides the state - the part that makes a disclosure safe.
        container.innerHTML = `<div class="filter-bar">${html}</div><div class="active-filters" id="active-filters"></div>`;

        // Bind events
        container.querySelectorAll('select').forEach(sel => {
            sel.addEventListener('change', () => this._onFilterChange());
        });
        container.querySelector('#search')?.addEventListener('input', () => this._onFilterChange());
        container.querySelector('.search-clear')?.addEventListener('click', () => {
            const input = container.querySelector('#search');
            if (input) { input.value = ''; input.focus(); this._onFilterChange(); }
        });
        container.querySelector('#reorder-btn')?.addEventListener('click', () => this._toggleReorderMode());
        container.querySelector('#checklist-export-btn')?.addEventListener('click', () => ChecklistExport.open({
            id: this.id,
            title: this.config?.title,
            config: this.config,
            cards: this.cards,
            // The checklist's own default order - deliberately not the visitor's
            // current #sort-filter choice, which also collapses the page into one
            // flat section. An export should be the checklist, not a snapshot of
            // one person's view of it.
            sort: (list) => (this.config?.defaultSortMode
                ? this.sortCards([...list], this.config.defaultSortMode)
                : list),
            // What the filters currently show, so the dialog can offer it as a
            // scope (#745), in the shape collectRows expects for this checklist.
            // Functions rather than values only so the export reads one source
            // for both the label's count and the file's rows.
            filters: {
                labels: () => this._activeFilters().map(f => f.label),
                visible: () => this._visibleCardsInConfigShape(),
            },
        }));
        container.querySelectorAll('.quick-filter-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const active = btn.classList.toggle('active');
                btn.setAttribute('aria-pressed', active ? 'true' : 'false');
                this._onFilterChange();
            });
        });
        this._initPriceFilter(container, priceBands);
        this._initFilterDisclosure(container);

        // Show reorder button if applicable
        this._updateReorderButton();
    }

    // Which attribute toggles apply to this checklist. Auto/Patch/Numbered mirror
    // the exact gate CardRenderer.renderAttributeBadges uses - "no customFields
    // config at all" means every badge is on, not off, so an absent customFields
    // key must show the toggle rather than hide it. Rookie predates the editor
    // and has no customFields entry at all (see _isManagedField), so it's gated
    // on data presence instead - shown only when some card actually carries it.
    _quickFilterDefs(allCards = this._getAllCardsFlat()) {
        const customFields = this.config.customFields;
        // Fixed wording, like the badges. These were named from
        // customFields[field].label while the settings modal could set one
        // (#787); with that input gone the stored label was unreachable, so a
        // checklist whose Patch had been relabelled "Relic" showed two chips
        // both called Relic and no way to fix either.
        const defs = [
            { key: 'auto', label: 'Auto', field: 'auto' },
            { key: 'patch', label: 'Patch', field: 'patch' },
            { key: 'relic', label: 'Relic', field: 'relic' },
            // "Numbered", not serial's own label: that names the text box you
            // type 99 into (the creator writes 'Run'), while this chip is the
            // boolean "has any serial" filter.
            { key: 'numbered', label: 'Numbered', field: 'serial' },
        ].filter(d => !customFields || customFields[d.field]);

        if (allCards.some(c => c.rc)) {
            defs.push({ key: 'rookie', label: 'Rookie', field: 'rc' });
        }
        return defs;
    }

    // Round thresholds, kept only while they fall below what this checklist
    // actually charges - so JMU (top price $12) offers "Under $5" and "$5+",
    // while Jayden Daniels ($1-$7000) gets the full ladder. Fixed bands would be
    // dead on the first and useless on the second.
    //
    // Round numbers rather than quantiles of this checklist's own prices: a
    // filter is something you form an intent about ("under $25") before you look
    // at it, and "$0-$3.80" is not an intent anyone has. The distribution still
    // decides how many bands there are, just not where they fall.
    _getPriceBands(allCards = this._getAllCardsFlat()) {
        const sortedPrices = this._getSortedPrices(allCards);
        const bounds = this._getPriceBounds(allCards, sortedPrices);
        if (!bounds) return [];

        // Pruned from both ends. Dropping edges at or above the ceiling was the
        // obvious half; dropping those at or below the *floor* matters just as
        // much, or a checklist whose cheapest card is $600 offers four chips
        // that match nothing and land the user on "No cards match these
        // filters". The floor is the cheapest priced card, which is the only
        // thing _getSortedPrices' full sort is for.
        const floor = sortedPrices[0];
        const edges = PRICE_BAND_EDGES.filter(e => e < bounds.max && e > floor);

        const bands = [];
        let from = 0;
        for (const edge of edges) {
            bands.push({
                min: from,
                max: edge,
                label: from === 0 ? `Under $${edge}` : `$${from}-${edge}`,
            });
            from = edge;
        }
        // One band is the whole range restated, which filters nothing.
        if (bands.length === 0) return [];
        // The last band runs open-ended rather than to the exact top price: a
        // ceiling that moves whenever the priciest card is edited is a filter
        // that quietly means something different each time.
        bands.push({ min: from, max: null, label: `$${from}+` });
        return bands;
    }

    _getSortedPrices(allCards = this._getAllCardsFlat()) {
        return allCards
            .map(c => this.getPrice(c))
            .filter(p => p > 0)
            .sort((a, b) => a - b);
    }

    // The price ceiling, from actual priced cards; null when nothing on this
    // checklist has a price, in which case there are no bands to build. Takes
    // an already-sorted list when the caller has one (_getPriceBands, which
    // needs the floor from the same sort) to avoid sorting twice.
    //
    // Not the guard for whether the price controls render - _renderFilters
    // scans for a priced card instead (#784), since it only ever read this as a
    // boolean and the ceiling cost a second sort of the same list.
    _getPriceBounds(allCards = this._getAllCardsFlat(), sortedPrices = this._getSortedPrices(allCards)) {
        if (sortedPrices.length === 0) return null;
        return { min: 0, max: Math.max(1, Math.ceil(sortedPrices[sortedPrices.length - 1])) };
    }

    // The Filters button and its panel. Mirrors the nav dropdown's mechanics
    // (button with aria-expanded, click-outside and Escape to close) rather than
    // introducing a second popover pattern.
    // The panel is absolutely positioned, so the room beneath it depends on how
    // far the bar has scrolled - which CSS cannot see, hence a measured cap
    // rather than a vh value. Without it a checklist with several custom
    // filters renders a 636px panel: on a 375x553 phone the Clear filters
    // button lands 223px below the fold. It stays reachable, since an absolute
    // element extends the page's scroll range, but reaching it means scrolling
    // the page out from under the trigger that opened it (#792).
    _sizeFilterPanel(panel) {
        if (!panel || panel.hidden) return;
        // Anchored by `top`, so this does not depend on the height being set.
        const top = panel.getBoundingClientRect().top;
        const room = window.innerHeight - top - FILTER_PANEL_VIEWPORT_MARGIN;
        panel.style.maxHeight = `${Math.max(room, FILTER_PANEL_MIN_HEIGHT)}px`;
    }

    _initFilterDisclosure(container) {
        const toggle = container.querySelector('#filters-toggle');
        const panel = container.querySelector('#filters-panel');
        if (!toggle || !panel) return;

        const setOpen = (open) => {
            toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
            panel.hidden = !open;
            toggle.classList.toggle('open', open);
            if (open) this._sizeFilterPanel(panel);
        };

        toggle.addEventListener('click', () => {
            setOpen(toggle.getAttribute('aria-expanded') !== 'true');
        });

        // Deliberately no stopPropagation, on either the toggle or the panel.
        // The nav dropdown (nav.js) and the card context menu both close on a
        // bubbling document click, so swallowing it here left them floating on
        // the page whenever the filter panel was touched. Containment is what
        // keeps this panel open instead - the panel is a working surface, not a
        // menu that dismisses on its first selection.
        if (!this._filterDisclosureBound) {
            this._filterDisclosureBound = true;
            // Turning a phone sideways halves the room under the panel. Cheap
            // enough to recompute, and only while something is open.
            //
            // Landscape is also where the floor starts to bind: measured at
            // 667x375 and 844x390 the room is 193px and 208px, so the cap is
            // the floor rather than the fit, and at 667x375 that leaves the
            // footer 1px under the fold. A lower floor would recover that pixel
            // at the cost of a panel too short to read.
            window.addEventListener('resize', () => {
                const p = document.getElementById('filters-panel');
                if (p && !p.hidden) this._sizeFilterPanel(p);
            });
            document.addEventListener('click', (e) => {
                const t = document.getElementById('filters-toggle');
                const p = document.getElementById('filters-panel');
                if (!t || !p || t.getAttribute('aria-expanded') !== 'true') return;
                if (t.contains(e.target) || p.contains(e.target)) return;
                t.setAttribute('aria-expanded', 'false');
                t.classList.remove('open');
                p.hidden = true;
            });
            document.addEventListener('keydown', (e) => {
                if (e.key !== 'Escape') return;
                const t = document.getElementById('filters-toggle');
                const p = document.getElementById('filters-panel');
                if (t && p && t.getAttribute('aria-expanded') === 'true') {
                    t.setAttribute('aria-expanded', 'false');
                    t.classList.remove('open');
                    p.hidden = true;
                    // Focus follows the panel it closed, or it lands on nothing.
                    t.focus();
                }
            });
        }

        container.querySelector('#panel-clear-filters')?.addEventListener('click', () => {
            this._clearFilters();
            // Focus would land on the button it just disabled - and the toggle
            // is the right target, since _renderActiveFilters has already reset
            // its label to plain "Filters" by the time focus arrives.
            container.querySelector('#filters-toggle')?.focus();
        });
    }

    // Every filter currently narrowing the view, as {label, clear}. Read from the
    // same controls _applyFilters reads, so the chips cannot claim a filter that
    // is not applied or miss one that is (#785).
    _activeFilters() {
        const active = [];
        const push = (label, clear) => active.push({ label, clear });

        const status = document.getElementById('status-filter');
        if (status && status.value !== 'all') {
            const chosen = status.options[status.selectedIndex];
            push(chosen ? chosen.textContent : status.value, () => { status.value = 'all'; });
        }

        (this.config.customFilters || []).forEach(f => {
            const el = document.getElementById(`${f.id}-filter`);
            if (!el || el.value === 'all') return;
            const chosen = el.options[el.selectedIndex];
            push(chosen ? chosen.textContent : el.value, () => { el.value = 'all'; });
        });

        const filtersContainer = document.getElementById('filters-container');
        filtersContainer?.querySelectorAll('.quick-filter-btn.active').forEach(btn => {
            push(btn.textContent, () => {
                btn.classList.remove('active');
                btn.setAttribute('aria-pressed', 'false');
            });
        });

        const search = document.getElementById('search');
        if (search && search.value.trim() !== '') {
            push(`"${search.value.trim()}"`, () => { search.value = ''; });
        }

        // One chip for the price, whether it came from a band or from typing:
        // two chips for one range would suggest the bounds filter independently.
        const min = document.getElementById('price-min-filter');
        const max = document.getElementById('price-max-filter');
        // A min of 0 is the default, not a filter: parsed it is 0, which is not
        // null, so it used to raise a "$0+" chip and a count of 1 over a range
        // narrowing nothing.
        const rawMin = this._parsePriceBound(min?.value);
        const minSet = rawMin === 0 ? null : rawMin;
        const maxSet = this._parsePriceBound(max?.value);
        if (minSet !== null || maxSet !== null) {
            const band = filtersContainer?.querySelector('.price-band-btn.active');
            const label = band ? band.textContent
                : minSet === null ? `Under $${maxSet}`
                : maxSet === null ? `$${minSet}+`
                : `$${minSet}-${maxSet}`;
            push(label, () => {
                if (min) min.value = '';
                if (max) max.value = '';
                this._setActivePriceBand(null);
            });
        }

        return active;
    }

    // The chips under the bar, and the count on the Filters button. Rendered from
    // _applyFilters so they track every path that changes a filter, including
    // _clearFilters and the no-matches state's own Clear button.
    _renderActiveFilters() {
        const host = document.getElementById('active-filters');
        if (!host) return;

        const active = this._activeFilters();
        const count = document.getElementById('filter-count');
        if (count) {
            count.textContent = active.length ? String(active.length) : '';
            count.hidden = active.length === 0;
        }
        // Always present and disabled when there is nothing to clear, unlike the
        // chip row's "Clear all" which only exists once a filter is on. A reset
        // you can only find after you need it is not much of an affordance, and
        // the panel is where someone adjusting filters is already looking.
        const panelClear = document.getElementById('panel-clear-filters');
        if (panelClear) panelClear.disabled = active.length === 0;

        // The badge is inside the button, so without this the button announces
        // as "Filters2" and the panel it labels inherits that.
        const toggle = document.getElementById('filters-toggle');
        if (toggle) {
            toggle.setAttribute('aria-label', active.length
                ? `Filters, ${active.length} active`
                : 'Filters');
        }

        if (active.length === 0) {
            host.textContent = '';
            return;
        }

        host.innerHTML = active
            .map((f, i) => `<button type="button" class="active-filter" data-active-filter="${i}">${sanitizeText(f.label)}<span class="active-filter-x" aria-hidden="true">&times;</span></button>`)
            .join('')
            + '<button type="button" class="active-filter-clear" id="active-filters-clear">Clear all</button>';

        host.querySelectorAll('[data-active-filter]').forEach(btn => {
            const f = active[Number(btn.dataset.activeFilter)];
            btn.setAttribute('aria-label', `Remove filter: ${f.label}`);
            btn.addEventListener('click', () => {
                f.clear();
                this._onFilterChange();
                // The chip removed itself along with every other one - this list
                // is rebuilt wholesale - so focus would land on <body>. Same
                // reasoning as the no-matches Clear button.
                document.getElementById('search')?.focus();
            });
        });
        host.querySelector('#active-filters-clear')?.addEventListener('click', () => {
            this._clearFilters();
            // Same as the chips above and the panel's reset: this button is gone
            // the moment it works, so focus would land on <body>.
            document.getElementById('search')?.focus();
        });
    }

    // Chips and the exact fields are one control over two inputs: a chip is a
    // shortcut that fills them, and typing is what happens when no band says
    // what you meant. Keeping the min/max fields as the only state means
    // _applyFilters has one thing to read and the two can never disagree.
    _initPriceFilter(container, bands = []) {
        const wrap = container.querySelector('#price-filter');
        if (!wrap) return;

        const minInput = wrap.querySelector('#price-min-filter');
        const maxInput = wrap.querySelector('#price-max-filter');
        this._priceBands = bands;

        wrap.querySelectorAll('.price-band-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const band = this._priceBands[Number(btn.dataset.band)];
                if (!band) return;
                // Clicking the active band clears it, so a chip is a toggle
                // rather than a trap you can only leave via Clear filters.
                if (btn.getAttribute('aria-pressed') === 'true') {
                    minInput.value = '';
                    maxInput.value = '';
                    this._setActivePriceBand(null);
                } else {
                    minInput.value = band.min > 0 ? String(band.min) : '';
                    maxInput.value = band.max === null ? '' : String(band.max);
                    this._setActivePriceBand(btn.dataset.band);
                }
                this._onFilterChange();
            });
        });

        [minInput, maxInput].forEach(input => {
            input.addEventListener('input', () => {
                // Typing means the range is the user's own now; light a chip
                // only if what they typed happens to match one exactly.
                this._setActivePriceBand(this._matchingPriceBand(minInput.value, maxInput.value));
                this._onFilterChange();
            });
        });
    }

    // One typed bound, in dollars, or null for "no bound on this side".
    //
    // The fields are type="text" so this parses rather than trusting the browser
    // to have: a number input silently discards "$25" and "1,200", and
    // CardRenderer.parsePriceInput exists because this app's users type both -
    // the card editor's own price box is text for that reason. Anything that
    // yields no usable number means no bound, which is what an empty box means
    // too. The leading-minus check comes before the strip, or "-5" becomes 5,
    // the same trap parsePriceInput documents.
    //
    // Shared with _matchingPriceBand deliberately: parsed differently, "$5" to
    // "25" would filter as the $5-25 band while leaving its chip dark.
    _parsePriceBound(value) {
        const raw = String(value ?? '').trim();
        if (raw === '' || raw.startsWith('-')) return null;
        const cleaned = raw.replace(/[^0-9.]/g, '');
        if (cleaned === '' || cleaned === '.') return null;
        const n = Number(cleaned);
        return Number.isFinite(n) ? n : null;
    }

    // The heading over a custom filter's dropdown in the panel.
    //
    // Derived from allLabel, which is the only name these carry - the config
    // shape is {id, allLabel, cardField, multiMatch, options} and there is no
    // `label`. Rendering allLabel as-is put "ALL SPORTS" over the Sport
    // dropdown, so the leading "All " comes off; the id is the last resort.
    static _customFilterHeading(f) {
        const allLabel = String(f.allLabel ?? '').trim();
        const stripped = allLabel.replace(/^all\s+/i, '').trim();
        return stripped || allLabel || String(f.id ?? '');
    }

    // Which band, if any, a typed pair spells out. Returns the band's index as a
    // string to match the dataset it came from, or null.
    _matchingPriceBand(minValue, maxValue) {
        const min = this._parsePriceBound(minValue);
        const max = this._parsePriceBound(maxValue);
        const i = (this._priceBands || []).findIndex(b => (b.min === (min ?? 0)) && (b.max === max));
        return i === -1 ? null : String(i);
    }

    _setActivePriceBand(index) {
        // Scoped like the quick-filter reset in _clearFilters: a stray chip
        // outside the filter bar is not one this control owns.
        const filtersContainer = document.getElementById('filters-container');
        filtersContainer?.querySelectorAll('.price-band-btn').forEach(btn => {
            const on = btn.dataset.band === index;
            btn.classList.toggle('active', on);
            btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
    }


    _getSortLabel(key) {
        if (key === 'default') {
            const ds = this.config.defaultSortMode;
            if (ds) {
                const inner = this._getSortLabel(ds).replace('Sort: ', '');
                return `Sort: ${inner} (Default)`;
            }
            return 'Sort: Manual';
        }
        const labels = {
            'alphabetical': 'Sort: Alphabetical',
            'year': 'Sort: Year',
            'set': 'Sort: Set/Brand',
            'price-low': 'Sort: Price (Low to High)',
            'price-high': 'Sort: Price (High to Low)',
            'owned': 'Sort: Owned First',
            'needed': 'Sort: Needed First',
            'winpct': 'Sort: Win %',
            'wins': 'Sort: Games Won',
            'games': 'Sort: Games Played',
            'scarcity': 'Sort: Scarcity',
        };
        if (labels[key]) return labels[key];
        // Custom field sort (e.g. 'field:years-active')
        if (key.startsWith('field:')) {
            const fieldKey = key.slice(6);
            const field = (this.config.customFields || {})[fieldKey];
            return field ? `Sort: ${field.label}` : `Sort: ${fieldKey}`;
        }
        return `Sort: ${key}`;
    }

    _onFilterChange() {
        // Exit reorder mode if active when filters change
        if (this._reorderMode) this._exitReorderMode();
        this._updateReorderButton();

        const sortBy = document.getElementById('sort-filter')?.value || 'default';
        if (sortBy === this._renderedSortBy && this._renderedCards.length > 0) {
            // Sort unchanged - just toggle visibility on existing DOM elements
            this._applyFilters();
        } else {
            // Sort changed - full DOM rebuild needed
            this.renderCards();
        }
    }

    // ========================================
    // Deep Linking
    // ========================================

    _scrollToHashCard() {
        const hash = window.location.hash;
        if (!hash || !hash.startsWith('#card-')) return;

        const elementId = hash.slice(1); // Remove leading #
        const cardEl = document.getElementById(elementId);
        if (!cardEl) return;

        // Expand collapsed section if the card is inside one
        const collapsibleContent = cardEl.closest('.collapsible-content');
        if (collapsibleContent && collapsibleContent.classList.contains('collapsed')) {
            // Find the associated header and click it to expand
            const section = collapsibleContent.closest('.section');
            const header = section
                ? section.querySelector('.section-header.collapsed, .group-header.collapsed')
                : collapsibleContent.previousElementSibling;
            if (header) header.click();
        }

        // Scroll to card, then highlight after scroll finishes
        requestAnimationFrame(() => {
            cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            // Delay highlight so the scroll brings the card into view first
            setTimeout(() => cardEl.classList.add('card-highlight'), 600);
        });
    }

    // ========================================
    // Sorting
    // ========================================

    _getYear(card) {
        const match = (card.set || '').match(/(\d{4})/);
        return match ? parseInt(match[1]) : 9999;
    }

    // Delegates so the year-*stripping* rule lives in exactly one place - it had
    // drifted into three copies before. Year *extraction* is still two copies that
    // deliberately differ: _getYear below is unanchored and defaults to 9999 so
    // undated cards sort last, CardRenderer.getYear is anchored and defaults to 0.
    _getSetName(card) {
        return CardRenderer.getSetName(card);
    }

    sortCards(cardsToSort, sortBy) {
        const sorted = [...cardsToSort];
        switch (sortBy) {
            case 'alphabetical':
                sorted.sort((a, b) => {
                    const aName = a.player || a.set || '';
                    const bName = b.player || b.set || '';
                    const aLast = aName.split(' ').slice(-1)[0];
                    const bLast = bName.split(' ').slice(-1)[0];
                    return aLast.localeCompare(bLast) || aName.localeCompare(bName);
                });
                break;
            case 'year':
                sorted.sort((a, b) => this._getYear(a) - this._getYear(b) || this._getSetName(a).localeCompare(this._getSetName(b)));
                break;
            case 'set':
                sorted.sort((a, b) => this._getSetName(a).localeCompare(this._getSetName(b)));
                break;
            case 'price-low':
                sorted.sort((a, b) => {
                    const ap = this.getPrice(a), bp = this.getPrice(b);
                    if (!ap && !bp) return 0;
                    if (!ap) return 1;
                    if (!bp) return -1;
                    return ap - bp;
                });
                break;
            case 'price-high':
                sorted.sort((a, b) => {
                    const ap = this.getPrice(a), bp = this.getPrice(b);
                    if (!ap && !bp) return 0;
                    if (!ap) return 1;
                    if (!bp) return -1;
                    return bp - ap;
                });
                break;
            case 'scarcity':
                sorted.sort((a, b) => {
                    const aRun = window.CardRenderer.parseSerial(a.serial);
                    const bRun = window.CardRenderer.parseSerial(b.serial);
                    if (aRun && bRun) return aRun - bRun;
                    if (aRun) return -1;
                    if (bRun) return 1;
                    return 0;
                });
                break;
            case 'winpct':
                sorted.sort((a, b) => this._getWinPct(b) - this._getWinPct(a));
                break;
            case 'wins':
                sorted.sort((a, b) => this._getWins(b) - this._getWins(a));
                break;
            case 'games':
                sorted.sort((a, b) => this._getGamesPlayed(b) - this._getGamesPlayed(a));
                break;
            case 'owned':
                sorted.sort((a, b) => {
                    const aOwned = this.isOwned(this.getCardId(a)) ? 1 : 0;
                    const bOwned = this.isOwned(this.getCardId(b)) ? 1 : 0;
                    return bOwned - aOwned;
                });
                break;
            case 'needed':
                sorted.sort((a, b) => {
                    const aOwned = this.isOwned(this.getCardId(a)) ? 1 : 0;
                    const bOwned = this.isOwned(this.getCardId(b)) ? 1 : 0;
                    return aOwned - bOwned;
                });
                break;
            default:
                // Custom field sort (e.g. 'field:years-active')
                if (sortBy.startsWith('field:')) {
                    const fieldKey = sortBy.slice(6);
                    if ((this.config.customFields || {})[fieldKey]?.type === 'checkbox') {
                        // Yes/no: ticked first, list order kept within each (stable sort)
                        sorted.sort((a, b) => (b[fieldKey] ? 1 : 0) - (a[fieldKey] ? 1 : 0));
                    } else {
                        // String() so a stray non-string (a true left by a yes/no
                        // field switched back to text) cannot throw mid-render
                        sorted.sort((a, b) => String(a[fieldKey] || '').localeCompare(String(b[fieldKey] || '')));
                    }
                }
                break;
        }
        return sorted;
    }

    _parseRecord(card) {
        if (!card.record || card.record === '-') return null;
        const clean = card.record.split(/\s*·/)[0].trim();
        const parts = clean.split('-');
        if (parts.length < 2) return null;
        return { wins: parseInt(parts[0]) || 0, losses: parseInt(parts[1]) || 0 };
    }

    _getWinPct(card) {
        const r = this._parseRecord(card);
        if (!r) return 0;
        const total = r.wins + r.losses;
        return total > 0 ? r.wins / total : 0;
    }

    _getWins(card) {
        const r = this._parseRecord(card);
        return r ? r.wins : 0;
    }

    _getGamesPlayed(card) {
        const r = this._parseRecord(card);
        return r ? r.wins + r.losses : 0;
    }

    // ========================================
    // Rendering
    // ========================================

    renderCards() {
        // Rebuilding the DOM destroys the grids SortableJS is bound to, so leave
        // reorder mode first to avoid a stale state (e.g. after editing a card).
        if (this._reorderMode) this._exitReorderMode();

        const container = document.getElementById('sections-container');
        const sortBy = document.getElementById('sort-filter')?.value || 'default';

        // Reset card tracking for this render
        this._renderedCards = [];

        const totalCards = this._getAllCardsFlat().length;
        if (totalCards === 0) {
            this._renderEmptyState(container);
        } else if (this._isFlat()) {
            this._renderFlatCards(container, sortBy);
        } else {
            this._renderCategoryCards(container, sortBy);
        }

        this._renderedSortBy = sortBy;
        this._applyFilters();
        CollapsibleSections.init({ persist: true, storageKey: `${this.id}-collapsed` });
    }

    // Toggle visibility on existing DOM elements without rebuilding
    _applyFilters() {
        const container = document.getElementById('sections-container');
        const statusFilter = document.getElementById('status-filter')?.value || 'all';
        const searchTerm = (document.getElementById('search')?.value || '').toLowerCase();
        const customFilterValues = {};
        (this.config.customFilters || []).forEach(f => {
            const el = document.getElementById(`${f.id}-filter`);
            if (el) customFilterValues[f.id] = el.value;
        });

        const filtersContainer = document.getElementById('filters-container');
        const quickFilters = new Set(
            [...(filtersContainer?.querySelectorAll('.quick-filter-btn.active') || [])].map(b => b.dataset.quickFilter)
        );
        // Dollars, read off the fields. Blank means unbounded on that side -
        // which is why the whole "touched" flag the slider needed is gone with
        // it: an empty max is unambiguously "no maximum", where a handle sitting
        // at the top of a track was not, and a slider ceiling frozen at render
        // time used to hide a card whose price was raised past it.
        const priceMin = document.getElementById('price-min-filter');
        const priceMax = document.getElementById('price-max-filter');
        const priceRange = (priceMin && priceMax)
            ? {
                min: this._parsePriceBound(priceMin.value) ?? 0,
                max: this._parsePriceBound(priceMax.value) ?? Infinity,
            }
            : null;

        // Toggle visibility on individual cards
        let visibleCount = 0;
        container.querySelectorAll('.card').forEach(cardEl => {
            const idx = parseInt(cardEl.dataset.cardIdx);
            const card = this._renderedCards[idx];
            if (!card) return;
            const visible = this._filterCard(card, statusFilter, searchTerm, customFilterValues, quickFilters, priceRange);
            cardEl.classList.toggle('filter-hidden', !visible);
            if (visible) visibleCount++;
        });

        // Update section visibility
        this._updateSectionVisibility(container);
        this._updateNoMatchesState(visibleCount);
        this._renderActiveFilters();
        this.updateStats();
    }

    // Say so when the filters have hidden everything. _updateSectionVisibility
    // has just hidden every section, group header and note, so without this the
    // page is blank space and reads as broken rather than as an empty result.
    //
    // Writes into the permanent #no-matches-state region rather than creating a
    // node, the same way the index page drives #checklist-no-results: a live
    // region inserted at the same moment as its text is not reliably announced.
    //
    // Deliberately not _renderEmptyState's job: that one is about a checklist
    // with no cards at all and is rendered *instead of* the sections, so it must
    // never be second-guessed here - hence the _renderedCards gate.
    _updateNoMatchesState(visibleCount) {
        const region = document.getElementById('no-matches-state');
        if (!region) return;

        const showing = region.childElementCount > 0;
        if (visibleCount > 0 || this._renderedCards.length === 0) {
            // Emptying it is what the :empty rule keys on to take it out of flow.
            if (showing) region.textContent = '';
            return;
        }
        // Already showing - leave the contents alone rather than rebuilding them,
        // so a keyboard user's focus on Clear filters survives the next keystroke
        // in the search box.
        if (showing) return;

        // "Show all cards" rather than a third "Clear filters": with the panel
        // open this can be on screen at the same time as the panel's own reset,
        // and two live buttons with one name are ambiguous to voice control and
        // to anyone tabbing through. It also says what pressing it does, which
        // is the more useful thing to read when you are looking at nothing.
        region.innerHTML = '<div class="no-matches-text">No cards match these filters</div>'
            + '<button type="button" class="filter-btn no-matches-clear">Show all cards</button>';
        region.querySelector('.no-matches-clear').addEventListener('click', () => {
            this._clearFilters();
            // Clearing empties this region, so the button that was just activated
            // leaves the DOM and focus would fall to <body>. The search box is
            // where the .search-clear button sends it too.
            document.getElementById('search')?.focus();
        });
    }

    // Reset every control _applyFilters reads, then re-filter.
    //
    // #sort-filter is deliberately left alone: sorting is not filtering, and
    // clearing the filters that hid everything should not also discard the order
    // the visitor chose.
    _clearFilters() {
        const statusFilter = document.getElementById('status-filter');
        if (statusFilter) statusFilter.value = 'all';

        const search = document.getElementById('search');
        if (search) search.value = '';

        // 'all' is the first option every custom filter renders, and the value
        // _filterCard short-circuits on.
        (this.config.customFilters || []).forEach(f => {
            const el = document.getElementById(`${f.id}-filter`);
            if (el) el.value = 'all';
        });

        // Scoped the same way _applyFilters reads them; a stray active button
        // outside the filter bar is not one this filters on.
        const filtersContainer = document.getElementById('filters-container');
        filtersContainer?.querySelectorAll('.quick-filter-btn.active').forEach(btn => {
            btn.classList.remove('active');
            btn.setAttribute('aria-pressed', 'false');
        });

        // Empty, not zeroed: blank is what "no bound" means here, and a 0 in the
        // min box would read as a filter the user did not set.
        const priceMin = document.getElementById('price-min-filter');
        const priceMax = document.getElementById('price-max-filter');
        if (priceMin) priceMin.value = '';
        if (priceMax) priceMax.value = '';
        this._setActivePriceBand(null);

        this._onFilterChange();
    }

    // Hide sections and group headers when all their cards are filtered out
    _updateSectionVisibility(container) {
        // Hide sections with no visible cards
        container.querySelectorAll('.section').forEach(section => {
            const hasVisible = section.querySelector('.card:not(.filter-hidden)') !== null;
            section.style.display = hasVisible ? '' : 'none';
        });

        // Hide group headers + section groups when all child sections are hidden
        container.querySelectorAll('.section-group').forEach(group => {
            const hasVisibleSection = group.querySelector('.section:not([style*="display: none"])') !== null;
            group.style.display = hasVisibleSection ? '' : 'none';
            // Hide associated group header and note
            let prev = group.previousElementSibling;
            while (prev && (prev.classList.contains('group-header') || prev.classList.contains('inserts-note'))) {
                prev.style.display = hasVisibleSection ? '' : 'none';
                prev = prev.previousElementSibling;
            }
        });
    }

    // Normalize one side of a custom-filter comparison. Everything present
    // compares as a string; a missing field keeps the null sentinel so it can
    // never collide with an option value.
    static _filterKey(value) {
        return value == null ? null : String(value);
    }

    _filterCard(card, statusFilter, searchTerm, customFilterValues, quickFilters = new Set(), priceRange = null) {
        // Status filter
        if (statusFilter !== 'all') {
            // No-card entries are neither owned nor obtainable
            if (card.noCard) return false;
            const owned = card.collectionLink
                ? this._collectionLinkOwned(card)
                : this.isOwned(this.getCardId(card));
            if (statusFilter === 'owned' && !owned) return false;
            if (statusFilter === 'need' && owned) return false;
            if (statusFilter === 'needed' && owned) return false;
        }

        // Search
        if (searchTerm) {
            const cardText = [card.player, card.set, card.num, card.variant, card.type].filter(Boolean).join(' ').toLowerCase();
            if (!cardText.includes(searchTerm)) return false;
        }

        // Custom filters
        for (const [filterId, filterValue] of Object.entries(customFilterValues)) {
            if (filterValue === 'all') continue;
            const filterDef = (this.config.customFilters || []).find(f => f.id === filterId);
            if (!filterDef) continue;
            const cardField = filterDef.cardField || filterId;
            // filterValue always arrives as a string (it is a <select> element's
            // value), so a card field stored as a number or boolean would never
            // match its own option under ===. Compare the string forms instead.
            // A missing field stays the null sentinel rather than becoming
            // "null"/"undefined", so it never matches a real option value.
            const cardValue = ChecklistEngine._filterKey(card[cardField]);

            // Multi-value match (e.g., sport filter matching "football" to both "nfl" and "usfl")
            if (filterDef.multiMatch && filterDef.multiMatch[filterValue]) {
                const allowed = filterDef.multiMatch[filterValue].map(v => ChecklistEngine._filterKey(v));
                if (!allowed.includes(cardValue)) return false;
            } else {
                if (cardValue !== filterValue) return false;
            }
        }

        // Price range - getPrice matches every other price consumer (sort,
        // stats), so a hand-edited gist string like "45" filters the same way
        // it sorts. An unpriced card usually means "too rare to find a price
        // for," not "worth $0" - treating it as infinitely expensive keeps it
        // visible by default (an empty min reads as 0 and an empty max as
        // Infinity) and only excludes it once the user sets a real upper
        // bound, rather than making it vanish the instant a floor is set.
        if (priceRange) {
            const rawPrice = this.getPrice(card);
            const price = rawPrice > 0 ? rawPrice : Infinity;
            if (price < priceRange.min || price > priceRange.max) return false;
        }

        // Attribute toggles (Auto / Patch / Relic / Numbered / Rookie) - all active
        // toggles must match, same AND semantics as every other filter here.
        for (const key of quickFilters) {
            if (key === 'auto' && !card.auto) return false;
            if (key === 'patch' && !card.patch) return false;
            if (key === 'relic' && !card.relic) return false;
            if (key === 'numbered' && !card.serial) return false;
            if (key === 'rookie' && !card.rc) return false;
        }

        return true;
    }

    _renderEmptyState(container) {
        const isOwner = this.checklistManager.isOwner();
        if (isOwner) {
            container.innerHTML = `<div class="card-grid">
                <div class="empty-state-card">
                    <div class="empty-state-icon">+</div>
                    <div class="empty-state-text">Add your first card</div>
                </div>
            </div>`;
            container.querySelector('.empty-state-card').addEventListener('click', () => {
                this.cardEditor.openNew(this._getDefaultCategory());
            });
        } else {
            container.innerHTML = `<div class="card-grid">
                <div class="empty-state-card empty-state-readonly">
                    <div class="empty-state-text">No cards yet</div>
                </div>
            </div>`;
        }
    }

    _renderFlatCards(container, sortBy) {
        // Flat data shape - simple card list with no sections
        let cards = [...this.cards];
        const defaultSort = this.config.defaultSortMode;
        if (sortBy !== 'default') {
            cards = this.sortCards(cards, sortBy);
        } else if (defaultSort) {
            cards = this.sortCards(cards, defaultSort);
        }
        container.innerHTML = `<div class="card-grid">${cards.map(c => this.createCardElement(c)).join('')}</div>`;
    }

    _collectionLinkOwned(card) {
        if (!card.collectionLink) return false;
        const linkedId = collectionLinkTargetId(card.collectionLink);
        const stats = linkedId ? (this._linkedStats || {})[linkedId] : null;
        return !!(stats && stats.owned > 0);
    }

    _sectionProgress(cards) {
        if (!cards || cards.length === 0) return null;
        const real = cards.filter(c => !c.noCard);
        if (real.length === 0) return null;
        let owned = 0;
        real.forEach(card => {
            if (card.collectionLink) {
                if (this._collectionLinkOwned(card)) owned++;
            } else if (this.isOwned(this.getCardId(card))) {
                owned++;
            }
        });
        return { owned, total: real.length };
    }

    _sectionHeaderHtml(label, cssClass, allCards) {
        const progress = this._sectionProgress(allCards);
        let badge = '';
        if (progress) {
            const complete = progress.owned === progress.total;
            // The checkmark a complete section picks up is a bare glyph, and the
            // "9/9" beside it reads as "9 slash 9". Name the badge so it announces
            // as figures instead; the role hides the glyph behind that name.
            const badgeLabel = complete
                ? `all ${progress.total} owned`
                : `${progress.owned} of ${progress.total} owned`;
            badge = `<span class="section-progress${complete ? ' complete' : ''}" role="img" aria-label="${sanitizeAttr(badgeLabel)}">${complete ? '&#10003; ' : ''}${progress.owned}/${progress.total}</span>`;
        }
        // Escaped at the sink rather than in each caller: callers compose cssClass
        // from a literal plus a config-supplied category id.
        return `<div class="${sanitizeAttr(cssClass)}">${sanitizeText(label)}${badge}</div>`;
    }

    // The cards the filters currently leave visible, flat and in render order.
    // Read off the DOM rather than recomputed: _applyFilters is what decides
    // visibility, and a second implementation of the same predicate would be
    // free to disagree with the grid the visitor is looking at.
    _visibleCards() {
        return [...document.querySelectorAll('#sections-container .card')]
            .filter(el => !el.classList.contains('filter-hidden'))
            .map(el => this._renderedCards[parseInt(el.dataset.cardIdx, 10)])
            .filter(Boolean);
    }

    // The same set, in whatever shape this checklist's cards are stored in -
    // a flat array, or the {categoryId: [...]} map collectRows walks for a
    // category checklist. Handing it a flat array instead produced a file with
    // nothing but a header row on every category checklist, which is most of
    // them and includes Jayden Daniels: collectRows reads cards[cat.id], and on
    // an array that is undefined every time (#745).
    //
    // Filtered by identity against this.cards rather than regrouped from the
    // DOM: _renderedCards holds the very objects this.cards holds, so this
    // cannot invent a grouping the config does not have, and it keeps Section
    // populated and the includeExtra toggle meaningful.
    _visibleCardsInConfigShape() {
        const visible = new Set(this._visibleCards());
        if (this._isFlat()) return (this.cards || []).filter(c => visible.has(c));

        const grouped = {};
        Object.entries(this.cards || {}).forEach(([catId, list]) => {
            grouped[catId] = (list || []).filter(c => visible.has(c));
        });
        return grouped;
    }

    _renderCategoryCards(container, sortBy) {
        // Category data shape (like Jayden Daniels, JMU)
        const categories = this.config.categories || [];

        if (sortBy !== 'default') {
            // Flatten all cards, sort (filtering handled by _applyFilters)
            const allCards = this._getAllCardsFlat();
            const sorted = this.sortCards(allCards, sortBy);
            container.innerHTML = `
                <div class="section">
                    ${this._sectionHeaderHtml('All Cards', 'section-header', allCards)}
                    <div class="card-grid">${sorted.map(c => this.createCardElement(c)).join('')}</div>
                </div>`;
            return;
        }

        // Default: render each category as a section (filtering handled by _applyFilters)
        const defaultSort = this.config.defaultSortMode;
        let html = '';
        categories.forEach(cat => {
            if (cat.children && cat.children.length > 0) {
                // Parent with subcategories - render as group-header + section-group
                const groupCards = cat.children.flatMap(child => this.cards[child.id] || []);
                html += this._sectionHeaderHtml(cat.label, `group-header cat-${cat.id}`, groupCards);
                if (cat.note) {
                    html += `<div class="inserts-note">${sanitizeText(cat.note)}</div>`;
                }
                html += `<div class="section-group">`;
                cat.children.forEach(child => {
                    const childCards = this.cards[child.id] || [];
                    if (childCards.length === 0) return;
                    let sorted = defaultSort ? this.sortCards([...childCards], defaultSort) : childCards;
                    const childSectionClass = cat.isMain !== false ? 'default-section' : '';
                    html += `<div class="section ${childSectionClass}">`;
                    html += this._sectionHeaderHtml(child.label, `section-header cat-${child.id}`, childCards);
                    html += `<div class="card-grid" id="${sanitizeAttr(child.id)}-cards">${sorted.map(c => this.createCardElement(c)).join('')}</div>`;
                    html += `</div>`;
                });
                html += `</div>`;
            } else {
                // Simple category (no children)
                const catCards = this.cards[cat.id] || [];
                if (catCards.length === 0) return;
                let sorted = defaultSort ? this.sortCards([...catCards], defaultSort) : catCards;

                const sectionClass = cat.isMain !== false ? 'default-section' : '';
                const headerClass = `section-header cat-${cat.id}`;

                if (cat.note) {
                    html += `<div class="section ${sectionClass}" id="${sanitizeAttr(cat.id)}-section">`;
                    html += this._sectionHeaderHtml(cat.label, headerClass, catCards);
                    html += `<div class="inserts-note">${sanitizeText(cat.note)}</div>`;
                    html += `<div class="card-grid" id="${sanitizeAttr(cat.id)}-cards">${sorted.map(c => this.createCardElement(c)).join('')}</div>`;
                    html += `</div>`;
                } else {
                    html += `<div class="section ${sectionClass}">`;
                    html += this._sectionHeaderHtml(cat.label, headerClass, catCards);
                    html += `<div class="card-grid" id="${sanitizeAttr(cat.id)}-cards">${sorted.map(c => this.createCardElement(c)).join('')}</div>`;
                    html += `</div>`;
                }
            }
        });

        container.innerHTML = html;
    }

    _getAllCardsFlat() {
        if (this._isFlat()) return [...this.cards];

        const categories = this.config.categories || [];
        const allCards = [];
        categories.forEach((cat, idx) => {
            if (cat.children && cat.children.length > 0) {
                cat.children.forEach(child => {
                    const childCards = this.cards[child.id] || [];
                    childCards.forEach(c => {
                        allCards.push({ ...c, _category: child.id, _sortOrder: idx });
                    });
                });
            } else {
                const catCards = this.cards[cat.id] || [];
                catCards.forEach(c => {
                    allCards.push({ ...c, _category: cat.id, _sortOrder: idx });
                });
            }
        });
        return allCards;
    }

    // ========================================
    // Stats
    // ========================================

    computeStats() {
        const categories = this.config.categories || [];
        const mainCats = categories.filter(c => c.isMain !== false);
        const extraCats = categories.filter(c => c.isMain === false);

        if (this._isFlat()) {
            let ownedCount = 0, totalCount = 0, totalValue = 0, ownedValue = 0, neededValue = 0;
            this.cards.forEach(card => {
                if (card.noCard) return;
                totalCount++;
                if (card.collectionLink) {
                    if (this._collectionLinkOwned(card)) ownedCount++;
                    return;
                }
                const price = this.getPrice(card);
                const owned = this.isOwned(this.getCardId(card));
                totalValue += price;
                if (owned) {
                    ownedCount++;
                    ownedValue += price;
                } else {
                    neededValue += price;
                }
            });
            return {
                owned: ownedCount,
                total: totalCount,
                ownedValue: Math.round(ownedValue),
                neededValue: Math.round(neededValue),
            };
        }

        // Helper to get all cards for a category (handles children)
        const getCardsForCategory = (cat) => {
            if (cat.children && cat.children.length > 0) {
                const all = [];
                cat.children.forEach(child => all.push(...(this.cards[child.id] || [])));
                return all;
            }
            return this.cards[cat.id] || [];
        };

        // Category-based: count main categories, or all categories if none are set to count
        const countedCats = mainCats.length > 0 ? mainCats : categories;
        let ownedCount = 0, totalCount = 0, totalValue = 0, ownedValue = 0, neededValue = 0;
        countedCats.forEach(cat => {
            getCardsForCategory(cat).forEach(card => {
                if (card.noCard) return;
                totalCount++;
                if (card.collectionLink) {
                    if (this._collectionLinkOwned(card)) ownedCount++;
                    return;
                }
                const price = this.getPrice(card);
                const owned = this.isOwned(this.getCardId(card));
                totalValue += price;
                if (owned) {
                    ownedCount++;
                    ownedValue += price;
                } else {
                    neededValue += price;
                }
            });
        });

        // Sum owned value from extra (non-main) categories so Est. Value
        // reflects every owned card, not just the base/target set. Skip when
        // there are no main categories: countedCats falls back to all
        // categories above, so extras are already in ownedValue (avoids
        // double-counting on hand-edited configs).
        let extraOwnedValue = 0;
        if (mainCats.length > 0) {
            extraCats.forEach(cat => {
                getCardsForCategory(cat).forEach(card => {
                    if (card.noCard) return;
                    if (card.collectionLink) return;
                    if (this.isOwned(this.getCardId(card))) {
                        extraOwnedValue += this.getPrice(card);
                    }
                });
            });
        }

        const stats = {
            owned: ownedCount,
            total: totalCount,
            ownedValue: Math.round(ownedValue + extraOwnedValue),
            neededValue: Math.round(neededValue),
        };

        // Add extra category stats (owned counts per extra category)
        extraCats.forEach(cat => {
            const catCards = getCardsForCategory(cat).filter(c => !c.noCard);
            const label = cat.statLabel || `${cat.id}Owned`;
            stats[label] = catCards.filter(c => {
                if (c.collectionLink) return this._collectionLinkOwned(c);
                return this.isOwned(this.getCardId(c));
            }).length;
            stats[`${cat.id}Total`] = catCards.length;
        });

        return stats;
    }

    updateStats() {
        const stats = this.computeStats();
        const isComplete = stats.total > 0 && stats.owned >= stats.total;
        StatsAnimator.animateStats({
            owned: { el: document.getElementById('owned-count'), value: stats.owned },
            total: { el: document.getElementById('total-count'), value: stats.total },
            totalValue: { el: document.getElementById('total-value'), value: stats.ownedValue },
            neededValue: {
                el: document.getElementById('needed-value'),
                value: stats.neededValue,
                text: isComplete ? 'Collection complete!' : null,
                suffix: this._neededValueSuffix(),
            },
        });
        const header = document.getElementById('page-header');
        if (header) header.classList.toggle('complete', isComplete);
    }

    // ========================================
    // Reorder Mode (drag-and-drop)
    // ========================================

    _isManualSort() {
        const sortBy = document.getElementById('sort-filter')?.value || 'default';
        return sortBy === 'default' && !this.config.defaultSortMode;
    }

    _updateReorderButton() {
        const btn = document.getElementById('reorder-btn');
        if (!btn) return;
        const isOwner = this.checklistManager?.isOwner();
        btn.style.display = (this._isManualSort() && isOwner) ? '' : 'none';
    }

    _toggleReorderMode() {
        if (this._reorderMode) {
            this._exitReorderMode();
        } else {
            this._enterReorderMode();
        }
    }

    _enterReorderMode() {
        if (typeof Sortable === 'undefined') return;
        this._reorderMode = true;

        const container = document.getElementById('sections-container');
        container.classList.add('reorder-mode');

        const btn = document.getElementById('reorder-btn');
        if (btn) {
            btn.textContent = 'Done';
            btn.classList.add('active');
        }

        // Init SortableJS on each card-grid
        this._sortableInstances = [];
        container.querySelectorAll('.card-grid').forEach(grid => {
            this._sortableInstances.push(this._initSortable(grid));
        });
    }

    _exitReorderMode() {
        this._reorderMode = false;

        const container = document.getElementById('sections-container');
        container.classList.remove('reorder-mode');

        const btn = document.getElementById('reorder-btn');
        if (btn) {
            btn.textContent = 'Reorder';
            btn.classList.remove('active');
        }

        // Destroy Sortable instances
        this._sortableInstances.forEach(s => s.destroy());
        this._sortableInstances = [];
    }

    _initSortable(gridEl) {
        return new Sortable(gridEl, {
            animation: 150,
            ghostClass: 'sortable-ghost',
            dragClass: 'sortable-drag',
            onEnd: (evt) => this._onReorderEnd(evt, gridEl),
        });
    }

    _onReorderEnd(evt, gridEl) {
        const { oldIndex, newIndex } = evt;
        if (oldIndex === newIndex) return;

        // Determine which card array to reorder
        let arr;
        if (this._isFlat()) {
            arr = this.cards;
        } else {
            // Grid elements have id like "{categoryId}-cards"
            const gridId = gridEl.id;
            const catId = gridId ? gridId.replace(/-cards$/, '') : null;
            if (catId && this.cards[catId]) {
                arr = this.cards[catId];
            } else {
                // Fallback: single merged grid (shouldn't happen in manual sort)
                return;
            }
        }

        // Splice card from old to new position
        const [moved] = arr.splice(oldIndex, 1);
        arr.splice(newIndex, 0, moved);

        // Save to gist. This is the engine's only un-awaited _saveCardData()
        // call - the reorder has already landed in the DOM and there is nothing
        // to block on - so it has to carry its own rejection handler. Without
        // one a throw is an unhandled rejection and the chip sits on
        // "Saving..." forever, telling the user nothing (#767).
        this.checklistManager.setSyncStatus('syncing', 'Saving...');
        this._saveCardData().catch(error => {
            console.error('Failed to save card order:', error);
            this._applySaveResult({ ok: false, reason: 'network_error' });
        });
    }

    // ========================================
    // Card Editor Setup
    // ========================================

    _initCardEditor() {
        const categories = this.config.categories || [];
        const customFields = this.config.customFields || {};

        // Normalize: position field should be next to player name (top), not after-num
        if (customFields.position?.position === 'after-num') {
            customFields.position = { ...customFields.position, position: undefined };
        }
        // When position field exists alongside player, player shouldn't be full-width
        if (customFields.position && customFields.player?.fullWidth) {
            customFields.player = { ...customFields.player, fullWidth: false };
        }
        // When no position field, player should be full-width (nothing to pair with)
        if (!customFields.position && customFields.player && !customFields.player.fullWidth) {
            customFields.player = { ...customFields.player, fullWidth: true };
        }
        // Position field should always be narrow for proper row pairing
        if (customFields.position && !customFields.position.narrow) {
            customFields.position = { ...customFields.position, narrow: true };
        }

        // The built-in attributes carry fixed wording. A checklist edited while
        // the settings modal could rename them (#787/#799, removed in #801) can
        // still hold a stale label - one had Patch relabelled "Relic", which put
        // two checkboxes both reading "Relic" in this editor, next to badges and
        // chips that read Patch and Relic correctly.
        //
        // Normalised here rather than left to a settings save: that save rebuilds
        // customFields and categories wholesale from the form, so prescribing it
        // as the cure would quietly drop anything hand-authored outside the
        // shapes the form knows. This is read-side only - the stored value is
        // corrected whenever a save happens for its own reasons.
        ChecklistCreatorModal.ATTRIBUTE_FIELDS.forEach(({ key, label }) => {
            if (customFields[key] && customFields[key].label !== label) {
                customFields[key] = { ...customFields[key], label };
            }
        });

        // Build categories list for dropdown (with optgroup for subcategories)
        let editorCategories;
        if (this._isFlat()) {
            editorCategories = null; // No category dropdown for flat data
        } else {
            editorCategories = [];
            categories.forEach(c => {
                if (c.children && c.children.length > 0) {
                    editorCategories.push({
                        group: c.label,
                        children: c.children.map(child => ({
                            value: child.id,
                            label: child.label,
                        })),
                    });
                } else {
                    editorCategories.push({ value: c.id, label: c.label });
                }
            });
        }

        this.cardEditor = new CardEditorModal({
            customFields: customFields,
            imageFolder: `images/${this.id}`,
            categories: editorCategories,
            cardTypes: [],
            isOwned: (cardId) => this.checklistManager.isOwned(cardId),
            getExistingIds: () => this._getAllCardsFlat().map(c => this.getCardId(c)),
            // Registry entries this card may stand in for. Read from whatever
            // DynamicNav already has - init() kicks the fetch off without awaiting
            // it, and the session cache covers the rest. A checklist cannot link to
            // itself, so it is never offered.
            getLinkTargets: () => DynamicNav.listChecklists()
                .filter(entry => entry.id !== this.id)
                .map(entry => ({ value: DynamicNav.getUrl(entry), label: entry.navLabel || entry.title })),
            getLinkSuggestions: (link) => this._loadLinkSuggestions(link),
            // Same story as setOwned: toggleOwned synchronously calls the
            // manager's onOwnedChange, which re-renders the cards from stored
            // state and updates the stats. Nothing to do here but delegate.
            onOwnedChange: (cardData, nowOwned) => {
                this.checklistManager.toggleOwned(this.getCardId(cardData), nowOwned);
            },
            onSave: async (cardId, cardData, isNew) => {
                const newId = this.getCardId(cardData);
                if (isNew) {
                    this._addCard(cardData);
                } else if (cardData.noCard || cardData.collectionLink) {
                    // Neither carries stored ownership - a no-card entry can never be
                    // owned, and a collection link card derives it from the linked
                    // checklist - so drop it rather than transferring it to the new id
                    if (this.checklistManager.isOwned(cardId)) {
                        this.checklistManager.toggleOwned(cardId, false);
                    }
                    if (newId !== cardId && this.checklistManager.isOwned(newId)) {
                        this.checklistManager.toggleOwned(newId, false);
                    }
                    this._updateCard(cardId, cardData);
                } else {
                    // Transfer owned status if card ID changed (e.g. variant/set/num edit)
                    if (cardId !== newId && this.checklistManager.isOwned(cardId)) {
                        this.checklistManager.toggleOwned(cardId, false);
                        this.checklistManager.toggleOwned(newId, true);
                    }
                    this._updateCard(cardId, cardData);
                }
                this.renderCards();
                // Scroll to the card (find by matching card ID in rendered cards)
                const cardIdx = this._renderedCards.findIndex(c => c && this.getCardId(c) === newId);
                if (cardIdx !== -1) {
                    const cardEl = document.querySelector(`.card[data-card-idx="${cardIdx}"]`);
                    if (cardEl) {
                        cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        if (isNew) cardEl.classList.add('card-highlight');
                    }
                }
                this.checklistManager.setSyncStatus('syncing', 'Saving...');
                await this._saveCardData();
            },
            onDelete: async (cardId) => {
                this._removeCard(cardId);
                this.renderCards();
                this.checklistManager.setSyncStatus('syncing', 'Saving...');
                await this._saveCardData();
            },
        });
        this.cardEditor.init();
    }

    // ========================================
    // Card CRUD
    // ========================================

    _findCardWithLocation(cardId) {
        if (this._isFlat()) {
            const idx = this.cards.findIndex(c => this.getCardId(c) === cardId);
            if (idx === -1) return null;
            return {
                card: this.cards[idx],
                index: idx,
                editData: { ...this.cards[idx] },
            };
        }

        // Category-based (search children too)
        for (const cat of (this.config.categories || [])) {
            const idsToSearch = (cat.children && cat.children.length > 0)
                ? cat.children.map(c => c.id)
                : [cat.id];
            for (const searchId of idsToSearch) {
                const catCards = this.cards[searchId] || [];
                const idx = catCards.findIndex(c => this.getCardId(c) === cardId);
                if (idx !== -1) {
                    return {
                        card: catCards[idx],
                        category: searchId,
                        index: idx,
                        editData: { ...catCards[idx], category: searchId },
                    };
                }
            }
        }
        return null;
    }

    _addCard(cardData) {
        // Use custom ebay search if provided, otherwise keep the search term
        // already generated by CardEditorModal.save()
        if (cardData.ebay) {
            cardData.search = cardData.ebay;
            delete cardData.ebay;
        }
        // A new card has no gist copy to clear, so the noCard: false marker is just noise
        if (!cardData.noCard) delete cardData.noCard;

        if (this._isFlat()) {
            // Extract category-like fields that belong on the card directly
            delete cardData.category;
            this._insertCardSorted(this.cards, cardData);
        } else {
            const category = cardData.category || this._getDefaultCategory();
            delete cardData.category;
            if (!this.cards[category]) this.cards[category] = [];
            this._insertCardSorted(this.cards[category], cardData);
        }
    }

    _updateCard(cardId, cardData) {
        const found = this._findCardWithLocation(cardId);
        if (!found) return;

        if (this._isFlat()) {
            const card = found.card;
            const before = { ...card };
            Object.assign(card, cardData);
            if (cardData.ebay) { card.search = cardData.ebay; delete card.ebay; }
            this._clearEmptyFields(card, cardData, before);
            // Re-sort (skip in manual sort so the edited card keeps its position)
            if (!this._isManualSort()) {
                this.cards.splice(found.index, 1);
                this._insertCardSorted(this.cards, card);
            }
        } else {
            const { card, category: oldCategory, index } = found;
            const newCategory = cardData.category || oldCategory;
            delete cardData.category;
            const before = { ...card };
            Object.assign(card, cardData);
            if (cardData.ebay) { card.search = cardData.ebay; delete card.ebay; }
            this._clearEmptyFields(card, cardData, before);
            if (newCategory === oldCategory) {
                // Re-sort within category (skip in manual sort to keep position)
                if (!this._isManualSort()) {
                    this.cards[oldCategory].splice(index, 1);
                    this._insertCardSorted(this.cards[oldCategory], card);
                }
            } else {
                // Category changed: move to the new category
                this.cards[oldCategory].splice(index, 1);
                if (!this.cards[newCategory]) this.cards[newCategory] = [];
                if (this._isManualSort()) {
                    this.cards[newCategory].push(card);
                } else {
                    this._insertCardSorted(this.cards[newCategory], card);
                }
            }
        }
    }

    // Is `key` a field this checklist's editor actually renders? An empty form
    // field only means "the user cleared this" for one that is. auto/patch/serial/
    // variant are custom fields a config may not enable, and rc isn't in the editor
    // at all - for those the key is absent from every submission, so treating its
    // absence as a clear would delete legacy data from the gist.
    // Used at both ends of the clear-tracking, recording and honoring, so the
    // invariant "this can only ever delete a field the editor manages" holds even
    // when the marker arrives as stored gist data rather than from an edit.
    _isManagedField(key) {
        return ENGINE_BUILTIN_CLEARABLE.has(key) || key in (this.config?.customFields || {});
    }

    // Drop the optional fields the form left empty. Deleting them from the local
    // card isn't enough on its own: _mergeCardArrays merges over the gist copy,
    // and a key the local card no longer has can't override it, so the old value
    // would come straight back. Keys the form genuinely cleared are recorded on
    // the card for the merge to delete (#686).
    // `before` is the card as it was prior to Object.assign(card, cardData).
    _clearEmptyFields(card, cardData, before) {
        // Bumped on every edit to this card, cleared fields or not - a marker
        // capture taken before this edit (_captureMarkerReleases) uses this to
        // tell it's now stale, so a save in flight when the *same* field gets
        // cleared, restored, then cleared again can't have its confirmed write
        // release the second, still-unwritten clear just because the value
        // happens to match (#735 follow-up). Non-enumerable so a stray copy
        // never reaches a merge result or the gist. Number()-coerced the same
        // way getPrice() is: a hand-edited gist could hold a non-numeric
        // _markerVersion, and `+ 1` on a string concatenates instead of
        // incrementing.
        Object.defineProperty(card, '_markerVersion', {
            value: (Number(card._markerVersion) || 0) + 1, enumerable: false, writable: true, configurable: true,
        });

        const cleared = [];
        // Only claim a key was cleared if it had a value to clear - otherwise a
        // field added to the gist externally would be wiped by an unrelated edit
        const clear = key => {
            delete card[key];
            // variant is both in the list below and a custom field, so guard the dup
            if (before[key] && this._isManagedField(key) && !cleared.includes(key)) cleared.push(key);
        };

        if (cardData.priceSearch) { card.priceSearch = cardData.priceSearch; } else { clear('priceSearch'); }

        // img keeps '' as its own deletion marker, see _stripLocalOnlyMarkers.
        // The collection link pair is absent from the form data whenever no link is
        // selected, which is exactly when it should be gone from the card too.
        ['price', 'img', 'auto', 'rc', 'patch', 'serial', 'variant', 'search',
            'collectionLink', 'stackImages'].forEach(key => {
            if (!(key in cardData) || !cardData[key]) {
                if (key === 'img' && key in cardData) { card[key] = ''; } else { clear(key); }
            }
        });

        // Custom fields the editor manages. An unchecked checkbox is absent from
        // the form data entirely (getCustomFieldData omits it), so for a
        // checkbox absence *is* the clear - there is nothing to compare against,
        // which is why this used to skip them and leave the hardcoded list above
        // as the only thing that could unset one. That list had to be extended
        // by hand per attribute, and `relic` was added without it (#801): the
        // box unticked, the save reported success, and _mergeCardArrays put the
        // value straight back from the gist, permanently.
        //
        // Safe because _updateCard is only reached from the editor save path,
        // and the editor renders exactly the fields the config declares - so an
        // absent declared field really does mean the owner cleared it. clear()
        // still gates on _isManagedField and de-dupes, so overlapping with the
        // list above costs nothing.
        const customFields = this.config.customFields || {};
        for (const [key, config] of Object.entries(customFields)) {
            if (config.type === 'checkbox') {
                if (!cardData[key]) clear(key);
                continue;
            }
            if (key in cardData && !cardData[key]) clear(key);
        }

        this._recordClearedKeys(card, cleared);
    }

    // Record the keys this edit cleared so _mergeCardArrays can delete them from
    // the merged card. Non-enumerable so the marker can never be spread into a
    // merged copy or serialized into the gist - including when the fresh-data
    // fetch fails and no merge runs at all.
    //
    // Called from two places: _clearEmptyFields, on the card being edited
    // (before any merge), and _stripLocalOnlyMarkers, on the object a
    // completed merge is about to make the new this.cards entry (#735) - in
    // that second case `card` never has its own _clearedKeys yet (a fresh
    // merge result, with any stray one already deleted by the caller), so
    // `previous`/`carried` below are trivially empty and this just records
    // that merge's own cleared list. The carry-forward logic exists for the
    // first call site: an earlier edit's cleared key can still be missing from
    // the card with nothing having merged it away yet (the merge bailed, or
    // this is a later edit before the next merge runs at all), and dropping it
    // here would let the next merge restore the gist's old value. Keys this
    // edit repopulated drop out either way.
    _recordClearedKeys(card, cleared) {
        const previous = Array.isArray(card._clearedKeys) ? card._clearedKeys : [];
        const carried = previous.filter(key => !(key in card) && !cleared.includes(key));

        Object.defineProperty(card, '_clearedKeys', {
            value: cleared.concat(carried), enumerable: false, writable: true, configurable: true,
        });
    }

    _removeCard(cardId) {
        if (this._isFlat()) {
            const idx = this.cards.findIndex(c => this.getCardId(c) === cardId);
            if (idx !== -1) this.cards.splice(idx, 1);
            return;
        }

        for (const cat of (this.config.categories || [])) {
            const idsToSearch = (cat.children && cat.children.length > 0)
                ? cat.children.map(c => c.id)
                : [cat.id];
            for (const searchId of idsToSearch) {
                const catCards = this.cards[searchId] || [];
                const idx = catCards.findIndex(c => this.getCardId(c) === cardId);
                if (idx !== -1) {
                    catCards.splice(idx, 1);
                    return;
                }
            }
        }
    }

    _insertCardSorted(arr, card) {
        const idx = arr.findIndex(c => {
            if (c.set > card.set) return true;
            if (c.set === card.set) {
                const numA = parseInt((card.num || '').replace(/\D/g, '')) || 0;
                const numB = parseInt((c.num || '').replace(/\D/g, '')) || 0;
                return numB > numA;
            }
            return false;
        });
        if (idx === -1) arr.push(card);
        else arr.splice(idx, 0, card);
    }
}

// Export
window.ChecklistEngine = ChecklistEngine;

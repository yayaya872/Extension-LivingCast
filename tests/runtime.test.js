const assert = require('node:assert/strict');

const input = { value: '', dispatchEvent() {} };
const ctx = {
    extensionSettings: {},
    chatMetadata: {
        cast_memory: {
            version: 1,
            characters: { '真希': { profile: '隣人', memories: [], longTerm: '', present: true } },
            worldSetting: '現代日本', worldEntries: [], worldLongTerm: '', presence: [],
            parsedUpTo: 0, writtenUpTo: 0, appliedUpTo: -1, locations: {}, currentLocation: '',
            consult: [], pendingInstruction: '',
        },
    },
    chat: [
        { name: 'AI', mes: 'どんな話にしますか？', is_user: false },
        { name: 'たくみ', mes: '隣人と少しずつ仲良くなる話', is_user: true },
        { name: 'AI', mes: '提案です', is_user: false },
    ],
    name1: 'たくみ', name2: '動的RP', characterId: 'dynamic-rp',
    symbols: { ignore: 'ignore' },
    saveChat() {}, saveSettingsDebounced() {},
};
global.SillyTavern = { getContext: () => ctx };
global.toastr = { success() {}, info() {}, warning() {}, error() {} };
class FakeElement {
    constructor() {
        this.children = [];
        this.dataset = {};
        this.style = {};
        this.classList = { toggle() {}, add() {}, remove() {} };
        this.hidden = false;
        this.textContent = '';
        this.innerHTML = '';
        this.value = '';
        this.checked = false;
    }
    addEventListener() {}
    appendChild(child) { this.children.push(child); return child; }
    remove() {}
    contains() { return false; }
    querySelector() { return new FakeElement(); }
    querySelectorAll() { return []; }
    getBoundingClientRect() { return { left: 10, top: 54, width: 56, height: 56 }; }
}
const elements = new Map();
global.document = {
    activeElement: null,
    body: new FakeElement(),
    createElement: () => new FakeElement(),
    getElementById: (id) => {
        if (id === 'send_textarea') return input;
        if (!elements.has(id)) elements.set(id, new FakeElement());
        return elements.get(id);
    },
};
global.fetch = async () => ({ ok: true, json: async () => ({ token_count: 100 }) });

const lc = require('../index.js');

(async () => {
    // Migration from Cast Memory.
    let store = lc.getStore();
    assert.equal(store.phase, 'active');
    assert.equal(store.migratedFromCastMemory, true);
    assert.equal(store.characters['真希'].state.stage, '初対面');
    assert.ok(ctx.chatMetadata.cast_memory);

    // Setup draft application hides setup and arms opening.
    ctx.chatMetadata.living_cast = lc.emptyStore();
    store = lc.getStore();
    store.phase = 'setup';
    store.setupRange = { start: 0, end: -1 };
    store.setupDraft = lc.parseSetupDraft(JSON.stringify({
        worldSetting: '現代日本', currentLocation: 'マンション', openingScene: '玄関前で真希と会う',
        characters: [{ name: '真希', profile: '35歳の隣人', present: true, state: { familiarity: 20, trust: 20, affection: 10, desire: 3, wariness: 55, intimacy: 0, stage: '隣人', boundary: '急な接近は無理' }, agenda: { nextMove: '夕食に誘う' } }],
        locations: [{ name: 'マンション', detail: '主人公と真希が住む' }],
        threads: [{ title: '夫の帰宅', heat: 30, detail: '夫は残業が多い' }],
    }));
    assert.equal(lc.applySetupDraft(), true);
    assert.equal(store.phase, 'active');
    assert.deepEqual(store.setupHiddenRange, { start: 0, end: 2 });
    assert.equal(ctx.chat[1].extra.ignore, true);
    assert.match(store.pendingInstruction, /玄関前で真希と会う/);
    assert.equal(input.value, '（開始）');

    // Active interceptor injects data first and dynamic rules last.
    store.pendingInstruction = '';
    const activeArray = [{ name: 'たくみ', mes: 'こんにちは', is_user: true }];
    await globalThis.livingCastInterceptor(activeArray, 16384, false, 'normal');
    assert.match(activeArray[0].mes, /<living_cast>/);
    assert.match(activeArray[0].mes, /関係段階: 隣人/);
    assert.match(activeArray.at(-1).mes, /Living Cast — stage declarations/);

    // Setup interceptor injects setup rules only.
    store.phase = 'setup';
    const setupArray = [{ name: 'たくみ', mes: '人妻の隣人の話', is_user: true }];
    await globalThis.livingCastInterceptor(setupArray, 16384, false, 'normal');
    assert.equal(setupArray.length, 2);
    assert.match(setupArray.at(-1).mes, /シナリオ設計役/);
    assert.doesNotMatch(setupArray.at(-1).mes, /stage declarations/);

    console.log('Living Cast runtime tests passed');
})().catch((e) => { console.error(e); process.exit(1); });

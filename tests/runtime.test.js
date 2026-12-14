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
    name1: 'たくみ', name2: '動的RP', characterId: 'dynamic-rp', chatId: 'test-chat',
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

    // Setup phase registers the story outline and hides setup conversation.
    ctx.chatMetadata.living_cast = lc.emptyStore();
    store = lc.getStore();
    assert.equal(lc.startSetup(), true);
    assert.equal(store.phase, 'setup');
    store.setupDraft = lc.parseSetupDraft(JSON.stringify({
        story: {
            title: '隣同士', premise: '少しずつ近づく', theme: '境界',
            chapters: [
                { title: '第1章 挨拶', goal: '顔見知りになる', conflict: '家庭への遠慮', turningPoint: '夕食に誘われる', branchConditions: [{ label: '誘いを受ける' }], nextCandidates: ['第2章 食卓'], holdback: '身体的親密さ' },
                { title: '第2章 食卓', goal: '距離が縮む', conflict: '夫の疑い', turningPoint: '秘密を共有する', branchConditions: [{ label: '秘密を守る' }], holdback: '結論' },
            ],
            endings: [{ title: '穏やかな距離', condition: '境界を守る' }, { title: '破局', condition: '疑いが爆発する', avoid: true }],
            flags: [{ label: '夕食の約束', value: '未定' }],
        },
        worldSetting: '現代日本', currentLocation: 'マンション廊下', openingScene: '廊下で挨拶する',
        characters: [{ name: '真希', profile: '35歳の隣人', present: true, state: { stage: '隣人', boundary: '急な接近は無理' }, agenda: { want: '話し相手' } }],
        locations: [{ name: 'マンション廊下', detail: '部屋が並ぶ' }],
        threads: [],
    }));
    assert.equal(lc.applySetupDraft(), true);
    assert.equal(store.phase, 'active');
    assert.equal(lc.currentChapter(store).title, '第1章 挨拶');
    assert.equal(store.story.endings.length, 2);
    assert.equal(ctx.chat[0].extra.ignore, true);
    assert.equal(input.value, '（開始）');

    // Conventional character creation from declaration blocks.
    ctx.chatMetadata.living_cast = lc.emptyStore();
    ctx.chat = [
        { name: 'たくみ', mes: '引っ越しの挨拶に行く', is_user: true },
        { name: 'AI', mes: `<!-- livingcast world start
現代日本。主人公と真希は同じマンションの隣同士。
livingcast world end -->
<!-- livingcast location start
Name: マンション廊下
主人公と真希の部屋が並ぶ廊下。
livingcast location end -->
<!-- livingcast character start
Name: 真希
35歳。主人公の隣に住む既婚女性の隣人。明るく世話好きだが、家庭を壊すことには抵抗がある。
livingcast character end -->
<!-- livingcast: here マンション廊下 -->
真希は少し驚いた顔でドアを開けた。`, is_user: false },
        { name: 'AI', mes: '真希は夕食のお裾分けを渡し、また声をかけてほしいと笑った。', is_user: false },
    ];
    store = lc.getStore();
    assert.equal(lc.processNewBlocks(), true);
    assert.equal(store.worldSetting.includes('現代日本'), true);
    assert.equal(store.currentLocation, 'マンション廊下');
    assert.equal(store.characters['真希'].present, true);
    assert.equal(store.characters['真希'].state.stage, '隣人');
    assert.match(store.characters['真希'].state.boundary, /既婚|警戒/);
    assert.doesNotMatch(ctx.chat[1].mes, /livingcast/);

    // Relationship/agenda/thread state reaches the story model.
    store.characters['真希'].agenda.nextMove = '夕食に誘う口実を探す';
    store.threads = [{ id: 't1', title: '夫の疑い', owner: '夫', detail: '帰宅時刻を気にしている', heat: 80, nextTrigger: '夜遅く帰る', status: 'active' }];
    store.story = lc.sanitizeStory({
        title: '隣同士',
        chapters: [
            { title: '第1章 挨拶', goal: '顔見知りになる', conflict: '家庭への遠慮', turningPoint: '夕食に誘われる', branchConditions: [{ label: '誘いを受ける' }], nextCandidates: ['第2章 食卓'], holdback: '身体的親密さ' },
            { title: '第2章 食卓', goal: '未来章の秘密', conflict: '夫の疑い', turningPoint: '秘密を共有する' },
        ],
        endings: [{ title: '未来の結末', condition: 'まだ見せない' }],
        flags: [{ label: '夕食の約束', value: '未定' }],
    });
    const activeArray = [{ name: 'たくみ', mes: 'ありがとう', is_user: true }];
    await globalThis.livingCastInterceptor(activeArray, 16384, false, 'normal');
    assert.match(activeArray[0].mes, /<living_cast>/);
    assert.match(activeArray[0].mes, /関係段階: 隣人/);
    assert.match(activeArray[0].mes, /夕食に誘う口実を探す/);
    assert.match(activeArray[0].mes, /夫の疑い/);
    assert.match(activeArray.at(-1).mes, /Living Cast — stage declarations/);
    assert.match(activeArray[0].mes, /Current chapter: 第1章 挨拶/);
    assert.match(activeArray[0].mes, /誘いを受ける/);
    assert.doesNotMatch(activeArray[0].mes, /未来章の秘密/);
    assert.doesNotMatch(activeArray[0].mes, /未来の結末/);
    assert.match(activeArray.at(-1).mes, /Story outline — current chapter/);
    assert.match(activeArray.at(-1).mes, /Living world — ripe thread/);
    assert.doesNotMatch(activeArray.at(-1).mes, /シナリオ設計役/);

    // Scene-close writer updates memory, affection state, agenda, and threads.
    ctx.generateRaw = async () => JSON.stringify({
        world: '- 主人公が真希へ引っ越しの挨拶をした。',
        memories: { '真希': '- 主人公は礼儀正しく、少し気になった。' },
        states: { '真希': { familiarity: 6, trust: 4, affection: 100, desire: 5, wariness: -3, intimacy: 100, stage: '顔見知りの隣人', stance: '好意的だが慎重', boundary: '急な身体的接近には強く警戒する', evidence: '挨拶とお裾分けのやり取り' } },
        agendas: { '真希': { nextMove: '次に会ったら夕食へ誘う' } },
        threads: [{ title: '夫の疑い', owner: '夫', detail: '夕方の様子を気にしている', heatDelta: 10, nextTrigger: '夫と顔を合わせた時', status: 'active' }],
        story: {
            flags: [{ label: '夕食の約束', value: '金曜', status: 'active' }],
            branchConditions: [{ label: '誘いを受ける', status: 'met' }],
            chapter: { advance: true, status: 'complete', branchTaken: '誘いを受けた', result: '夕食の約束ができた', nextChapterTitle: '第2章 食卓' },
            endings: [{ title: '未来の結末', status: 'locked' }],
        },
    });
    const beforeAffection = store.characters['真希'].state.affection;
    assert.equal(await lc.writeMemoriesForRange(0, 2), true);
    assert.equal(store.worldEntries.length, 1);
    assert.equal(store.characters['真希'].memories.length, 1);
    assert.equal(store.characters['真希'].state.affection, beforeAffection + 10);
    assert.equal(store.characters['真希'].state.intimacy, 10);
    assert.equal(store.characters['真希'].agenda.nextMove, '次に会ったら夕食へ誘う');
    assert.equal(store.threads[0].heat, 90);
    assert.equal(store.writtenUpTo, 2);
    assert.equal(lc.currentChapter(store).title, '第2章 食卓');
    assert.equal(store.story.chapters[0].branchConditions[0].status, 'met');
    assert.equal(store.story.flags[0].value, '金曜');
    assert.equal(store.story.endings[0].status, 'locked');

    // No open chat: no setup prompt and no store creation from UI checks.
    ctx.chatId = '';
    ctx.groupId = '';
    ctx.characterId = null;
    ctx.name2 = '';
    ctx.chat = [];
    ctx.chatMetadata = {};
    assert.equal(lc.hasOpenChat(), false);
    assert.equal(lc.peekStore(), null);
    assert.equal(lc.isFreshSetupCandidate(lc.emptyStore()), false);
    assert.equal(lc.startSetup(), false);
    lc.renderSetupBanner();
    assert.equal(ctx.chatMetadata.living_cast, undefined);

    console.log('Living Cast runtime tests passed');
})().catch((e) => { console.error(e); process.exit(1); });

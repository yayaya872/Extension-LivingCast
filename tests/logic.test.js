const assert = require('node:assert/strict');
const lc = require('../index.js');

// Both new and legacy declaration syntax parse.
let blocks = lc.parseBlocks('<!-- livingcast: login 真希 --><!-- castmemory: here 自宅 --><!-- livingcast: boundary 真希 | 急な接近は無理 -->');
assert.deepEqual(blocks.map(b => b.kind), ['login', 'here', 'boundary']);
assert.equal(lc.stripBlocks('前<!-- livingcast: milestone 真希 | 初めて手を繋いだ -->後'), '前後');

// Setup phase asks for a story outline, chapters, branches, and endings.
let store = lc.emptyStore();
assert.equal(lc.SETUP_PHASE_ENABLED, true);
store.phase = 'setup';
assert.match(lc.buildDynamicPrompt(store), /シナリオ設計役/);
assert.match(lc.buildDynamicPrompt(store), /5〜8章/);
assert.match(lc.buildDynamicPrompt(store), /結末候補/);
store.phase = 'active';
let prompt = lc.buildDynamicPrompt(store);
assert.match(prompt, /World registration/);
assert.match(prompt, /Character registration/);
assert.match(prompt, /Location registration/);
store.worldSetting = '現代日本';
store.characters['真希'] = { profile: '隣人', memories: [], longTerm: '', present: true };
store.locations['自宅'] = { detail: 'マンション' };
store.currentLocation = '自宅';
prompt = lc.buildDynamicPrompt(store);
assert.doesNotMatch(prompt, /World registration/);
assert.match(prompt, /Character registration — compact/);
assert.doesNotMatch(prompt, /Living world — ripe thread/);
store.threads = [{ id: 't1', title: '夫の疑い', owner: '夫', detail: '帰宅時刻を気にしている', heat: 80, nextTrigger: '夜遅く帰る', status: 'active' }];
assert.match(lc.buildDynamicPrompt(store), /Living world — ripe thread/);

// Setup draft parsing clamps state and keeps agenda / threads.
const draft = lc.parseSetupDraft(`前置き {"story":{"title":"隣同士","premise":"少しずつ近づく","theme":"境界","chapters":[{"title":"第1章 挨拶","goal":"顔見知りになる","conflict":"家庭への遠慮","turningPoint":"夕食に誘われる","branchConditions":[{"label":"誘いを受ける","condition":"信頼が芽生える"}],"nextCandidates":["第2章 食卓"],"holdback":"身体的親密さ"},{"title":"第2章 食卓","goal":"距離が縮む","conflict":"夫の疑い","turningPoint":"秘密を共有する","branchConditions":[{"label":"秘密を守る"}],"nextCandidates":[],"holdback":"結論"}],"endings":[{"title":"穏やかな距離","condition":"境界を守る"},{"title":"破局","condition":"疑いが爆発する","avoid":true}],"flags":[{"label":"夕食の約束","value":"未定"}]},"worldSetting":"現代日本","currentLocation":"自宅","openingScene":"玄関で会う","characters":[{"name":"真希","profile":"35歳の隣人","present":true,"state":{"familiarity":200,"trust":10,"affection":8,"desire":5,"wariness":60,"intimacy":0,"stage":"顔見知り","boundary":"急な接近は無理"},"agenda":{"want":"話し相手","nextMove":"夕食に誘う"}}],"locations":[{"name":"自宅","detail":"マンション"}],"threads":[{"title":"夫の疑い","heat":40,"detail":"まだ薄い"}]} 後書き`);
assert.equal(draft.characters[0].state.familiarity, 100);
assert.equal(draft.characters[0].agenda.nextMove, '夕食に誘う');
assert.equal(draft.threads[0].heat, 40);
assert.equal(draft.story.chapters.length, 2);
assert.equal(draft.story.chapters[0].status, 'current');
assert.equal(draft.story.endings[1].avoid, true);
assert.equal(draft.story.flags[0].label, '夕食の約束');

// Story update: condition/flag/endings, then derailment revises remaining chapters.
store.story = draft.story;
assert.equal(lc.currentChapter(store).title, '第1章 挨拶');
lc.applyStoryUpdate(store, {
    flags: [{ label: '夕食の約束', value: '金曜', status: 'active' }],
    branchConditions: [{ label: '誘いを受ける', status: 'met' }],
    endings: [{ title: '穏やかな距離', status: 'locked' }],
    chapter: { advance: true, status: 'derailed', branchTaken: '夫と先に仲良くなる', result: '想定外の接近', reviseRemaining: [{ title: '第2章 三人の食卓', goal: '疑いと好意が同居する', conflict: '夫の視線', turningPoint: '二人きりになる', branchConditions: [{ label: '一線を守る' }], holdback: '告白' }] },
});
assert.equal(store.story.chapters[0].status, 'completed');
assert.equal(store.story.chapters[0].branchConditions[0].status, 'met');
assert.equal(lc.currentChapter(store).title, '第2章 三人の食卓');
assert.equal(store.story.flags[0].value, '金曜');
assert.equal(store.story.endings[0].status, 'locked');
assert.equal(store.story.branchHistory[0].branch, '夫と先に仲良くなる');
assert.match(lc.storyJudgeText(store), /第2章 三人の食卓/);
const writerParsed = lc.parseWriterOutput(JSON.stringify({ world: '', memories: {}, story: { chapter: { advance: false, status: 'stay' } } }));
assert.equal(writerParsed.story.chapter.status, 'stay');

// State deltas are capped; a stranger cannot jump in one scene.
const ch = { profile: '', memories: [], longTerm: '', present: true, state: lc.defaultCharacterState(), agenda: {}, boundaries: [], milestones: [] };
lc.applyStateDelta(ch, { affection: 100, intimacy: 100, wariness: 100, stage: '少し打ち解けた' });
assert.equal(ch.state.affection, 15);
assert.equal(ch.state.intimacy, 10);
assert.equal(ch.state.wariness, 70);
assert.match(lc.relationshipStateText('真希', ch), /少し打ち解けた/);

// Thread updates create then advance by title.
store.threads = [];
lc.applyThreadUpdates(store, [{ title: '約束', detail: '金曜に会う', heat: 50 }]);
lc.applyThreadUpdates(store, [{ title: '約束', heatDelta: 100, nextTrigger: '金曜' }]);
assert.equal(store.threads.length, 1);
assert.equal(store.threads[0].heat, 70);


// Short/full name variants are one character, preferring the full name.
const dupStore = lc.emptyStore();
lc.applyBlock(dupStore, { kind: 'character', name: '恵美', profile: '隣人。挨拶程度で丁寧に距離を保つ。' }, 1);
dupStore.characters['恵美'].state.stage = '隣人';
dupStore.characters['恵美'].state.trust = 23;
lc.applyBlock(dupStore, { kind: 'character', name: '佐山恵美', profile: '佐山恵美。35歳の隣人。' }, 2);
assert.deepEqual(Object.keys(dupStore.characters), ['佐山恵美']);
assert.equal(dupStore.characters['佐山恵美'].state.trust, 23);
assert.ok(dupStore.characters['佐山恵美'].aliases.includes('恵美'));
lc.applyBlock(dupStore, { kind: 'login', name: '恵美' }, 3);
assert.deepEqual(Object.keys(dupStore.characters), ['佐山恵美']);
assert.equal(dupStore.presence.at(-1).name, '佐山恵美');
assert.equal(lc.matchCharacterName(dupStore, '恵美'), '佐山恵美');

// Existing duplicates merge on load, keeping the more developed state.
const legacyDup = lc.emptyStore();
legacyDup.characters['恵美'] = { profile: '隣人', memories: [], longTerm: '', present: true, state: { ...lc.defaultCharacterState(), stage: '隣人', trust: 23 }, agenda: {}, boundaries: [], milestones: [] };
legacyDup.characters['佐山恵美'] = { profile: '佐山恵美。35歳の隣人。', memories: [], longTerm: '', present: true, state: lc.defaultCharacterState(), agenda: {}, boundaries: [], milestones: [] };
assert.equal(lc.mergeDuplicateCharacters(legacyDup), true);
assert.deepEqual(Object.keys(legacyDup.characters), ['佐山恵美']);
assert.equal(legacyDup.characters['佐山恵美'].state.trust, 23);

// Same given name with two surnames is ambiguous and must not merge.
const ambiguous = lc.emptyStore();
for (const name of ['佐藤恵美', '鈴木恵美']) {
    ambiguous.characters[name] = { profile: '', memories: [], longTerm: '', present: false, state: lc.defaultCharacterState(), agenda: {}, boundaries: [], milestones: [] };
}
assert.equal(lc.mergeDuplicateCharacters(ambiguous), false);
assert.equal(Object.keys(ambiguous.characters).length, 2);

// Spinner hidden state cannot be overridden by its display rule.
const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'style.css'), 'utf8');
assert.match(css, /#lc-launcher \[hidden\] \{ display: none !important; \}/);


// Screenshot case: affection 4 / trust 9 / wariness 47 must not melt.
const emi = { profile: '既婚の隣人', memories: [], longTerm: '', present: true,
    state: { familiarity: 20, trust: 9, affection: 4, desire: 5, wariness: 47, intimacy: 0,
        stage: '隣人・私的な交流から親密さを求め始める段階',
        stance: '柴田に安心し、彼に寄り添ってほしいと求めている',
        boundary: '既婚で家庭があり、急な身体的接近には強く警戒する', evidence: '' },
    agenda: {}, boundaries: [], milestones: [] };
assert.equal(lc.intimacyGate(emi), 'closed');
const emiText = lc.relationshipStateText('佐山恵美', emi);
assert.match(emiText, /身体的・性的な接近はまだ受け入れない/);
assert.match(emiText, /身を委ねる、もっと強く求める、性的に同意する反応にはならない/);
assert.doesNotMatch(emiText, /寄り添ってほしいと求めている/);
assert.equal(emi.state.stance, 'まだ距離を測っている。安心しきってはおらず、私的な接近には慎重');

// Writer cannot jump stance ahead of the axes in one scene.
lc.applyStateDelta(emi, { stance: '親密さを求めている', affection: 8, trust: 8 });
assert.equal(emi.state.stance, 'まだ距離を測っている。安心しきってはおらず、私的な接近には慎重');
assert.equal(lc.intimacyGate(emi), 'closed');

// Established lover premise remains open.
const lover = { profile: '', memories: [], longTerm: '', present: true,
    state: { familiarity: 70, trust: 65, affection: 78, desire: 55, wariness: 20, intimacy: 65,
        stage: '恋人', stance: '寄り添ってほしいと求めている',
        boundary: '恋人として身体的親密さは成立している。ただし状況や体調で断ることはある', evidence: '' },
    agenda: {}, boundaries: [], milestones: [] };
assert.equal(lc.intimacyGate(lover), 'open');
assert.match(lc.relationshipStateText('恋人', lover), /寄り添ってほしい/);


// Gate is named, numeric, and last in the dynamic rules.
const gateStore = lc.emptyStore();
gateStore.phase = 'active';
gateStore.worldSetting = '現代日本';
gateStore.characters['佐山恵美'] = emi;
gateStore.locations['自宅'] = { detail: 'マンション' };
gateStore.currentLocation = '自宅';
const gatePrompt = lc.buildDynamicPrompt(gateStore);
assert.match(gatePrompt, /佐山恵美（好意12・信頼17・警戒47・身体的距離0）/);
assert.ok(gatePrompt.trimEnd().endsWith('次の交流につながる糸や代替案を残すこと。'));

(async () => {
    // Even with a tiny memory budget, relationship/gate survives.
    emi.profile = '長いプロフィール'.repeat(500);
    const assembled = await lc.assembleBlock(gateStore, 100);
    assert.match(assembled, /acceptance:closed/);
    assert.match(assembled, /身体的・性的な接近はまだ受け入れない/);
    console.log('Living Cast logic tests passed');
})().catch((e) => { console.error(e); process.exit(1); });

assert.equal(lc.inferInitialState('主人公の妻', lc.defaultCharacterState()).stage, '夫婦');
assert.equal(lc.inferInitialState('隣に住む人妻の隣人', lc.defaultCharacterState()).stage, '隣人');
assert.equal(lc.inferInitialState('初めて会った店員', lc.defaultCharacterState()).stage, '初対面');

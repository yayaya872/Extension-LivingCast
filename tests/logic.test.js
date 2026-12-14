const assert = require('node:assert/strict');
const lc = require('../index.js');

// Both new and legacy declaration syntax parse.
let blocks = lc.parseBlocks('<!-- livingcast: login 真希 --><!-- castmemory: here 自宅 --><!-- livingcast: boundary 真希 | 急な接近は無理 -->');
assert.deepEqual(blocks.map(b => b.kind), ['login', 'here', 'boundary']);
assert.equal(lc.stripBlocks('前<!-- livingcast: milestone 真希 | 初めて手を繋いだ -->後'), '前後');

// Setup phase is parked: even a legacy setup phase gets story rules.
let store = lc.emptyStore();
assert.equal(lc.SETUP_PHASE_ENABLED, false);
store.phase = 'setup';
assert.match(lc.buildDynamicPrompt(store), /stage declarations/);
assert.doesNotMatch(lc.buildDynamicPrompt(store), /シナリオ設計役/);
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
const draft = lc.parseSetupDraft(`前置き {"worldSetting":"現代日本","currentLocation":"自宅","openingScene":"玄関で会う","characters":[{"name":"真希","profile":"35歳の隣人","present":true,"state":{"familiarity":200,"trust":10,"affection":8,"desire":5,"wariness":60,"intimacy":0,"stage":"顔見知り","boundary":"急な接近は無理"},"agenda":{"want":"話し相手","nextMove":"夕食に誘う"}}],"locations":[{"name":"自宅","detail":"マンション"}],"threads":[{"title":"夫の疑い","heat":40,"detail":"まだ薄い"}]} 後書き`);
assert.equal(draft.characters[0].state.familiarity, 100);
assert.equal(draft.characters[0].agenda.nextMove, '夕食に誘う');
assert.equal(draft.threads[0].heat, 40);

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

console.log('Living Cast logic tests passed');

assert.equal(lc.inferInitialState('主人公の妻', lc.defaultCharacterState()).stage, '夫婦');
assert.equal(lc.inferInitialState('隣に住む人妻の隣人', lc.defaultCharacterState()).stage, '隣人');
assert.equal(lc.inferInitialState('初めて会った店員', lc.defaultCharacterState()).stage, '初対面');

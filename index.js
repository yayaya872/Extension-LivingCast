/**
 * Living Cast — setup, relationship state, living-world threads and
 * per-character memory for dynamic SillyTavern roleplay.
 *
 * Architecture (forked from Cast Memory v2.7.0):
 *  - The MAIN model declares scene presence with tiny HTML-comment blocks
 *    (login / logout), and introduces characters with a profile block.
 *    The extension parses and strips those blocks, keeping a cast roster.
 *  - A SUB model (any connection profile / endpoint) writes memories.
 *    When a scene closes (everyone logged out, a token threshold, or a
 *    manual tap), the sub model reads the scene and writes, for each
 *    participant, that character's OWN subjective memories, plus shared
 *    world-memory entries. Characters who were not present get nothing —
 *    information asymmetry is structural, not prompted.
 *  - A generate_interceptor splices a <living_cast> block into the exact
 *    outgoing chat array: world memory, the profiles + memories of the
 *    characters currently on stage, and the full roster. Raw history is
 *    kept only for the current scene plus a short tail; older messages
 *    are flagged with ST's ignore symbol — but ONLY when a written
 *    memory covers them. Unwritten messages are never hidden.
 *
 * Storage: settings in extensionSettings['living_cast'],
 * per-chat data in chatMetadata['living_cast'].
 */

const MODULE = 'living_cast';
const LOG_PREFIX = '[LivingCast]';
const VERSION = '0.1.0';

function log(...args) { console.log(LOG_PREFIX, ...args); }
function warn(...args) { console.warn(LOG_PREFIX, ...args); }

const cmErrors = [];
function noteError(where, e) {
    const msg = (e && e.message) ? e.message : String(e);
    cmErrors.push(`${where}: ${msg}`);
    warn(where, e);
    reportDiag();
}
function reportDiag() {
    const el = (typeof document !== 'undefined') ? document.getElementById('cm_diag') : null;
    if (!el) return;
    const fabEl = document.getElementById("cm-float");
    const wand = document.getElementById('cm-wand-entry') ? 'OK' : 'NG';
    let geo = '';
    try {
        if (fabEl) {
            const r = fabEl.getBoundingClientRect();
            const cs = getComputedStyle(fabEl);
            geo = ` | floatRect=${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`
                + ` disp=${cs.display} vis=${cs.visibility} pos=${cs.position}`;
        }
        geo += ` | popup=${cmPopupOpen ? 'open' : 'closed'}`;
        geo += ` | win=${window.innerWidth}x${window.innerHeight}`;
    } catch { /* diag must never throw */ }
    el.textContent = `diag v${VERSION}: float=${fabEl ? 'OK' : 'NG'} sheet=${cmSheetEl ? 'OK' : 'NG'} wand=${wand}`
        + (cmErrors.length ? ` | errors: ${cmErrors.slice(-3).join(' ; ')}` : ' | errors: none')
        + geo;
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function newId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// ─── Settings ────────────────────────────────────────────────────────────────

const defaultSettings = Object.freeze({
    enabled: true,
    setupPromptMode: 'ask', // 'ask' | 'always' | 'never'
    setupNeverCards: [],
    dynamicPrompts: true,
    injectionMethod: 'interceptor', // 'interceptor' | 'extension'
    ghostVisuals: true,             // fade memory-covered messages in the chat UI
    keepTailMessages: 10,        // newest chat messages always kept raw
    sceneThresholdTokens: 6000,  // unwritten tokens that force a mid-scene write
    sceneTurnLimit: 6,           // unwritten assistant turns that force a write
    memoryBudgetTokens: 3000,    // max tokens of injected memory sections
    foldCharThreshold: 4000,     // per-character memory chars before folding
    summarizerResponseLength: 3000,
    connectionSource: 'default', // 'default' | 'profile' | 'openai' | 'ollama'
    profileId: '',
    consultProfileId: '', // Connection Manager profile for the consult window (enables streaming)
    openaiUrl: '',
    openaiKey: '',
    openaiModel: '',
    ollamaUrl: 'http://localhost:11434',
    ollamaModel: '',
    writerSystemPrompt:
        'You are the memory keeper for a fictional roleplay. You read a scene and write memory records as strict JSON. Output ONLY the JSON object — no preamble, no commentary, no code fences.',
    writerUserPrompt:
        `<scene>
{{story_txt}}
</scene>

<participants>
{{participants}}
</participants>

<world_memory_so_far>
{{world_so_far}}
</world_memory_so_far>

<current_relationship_state>
{{current_state}}
</current_relationship_state>

Write the memory records for this scene as JSON with exactly this shape:
{"world": "...", "memories": {"<participant name>": "...", ...}, "states": {"<participant name>": {"familiarity": 0, "trust": 0, "affection": 0, "desire": 0, "wariness": 0, "intimacy": 0, "stage": "...", "stance": "...", "boundary": "...", "evidence": "..."}}, "agendas": {"<participant name>": {"want": "...", "protect": "...", "nextMove": "...", "problem": "..."}}, "threads": [{"title": "...", "owner": "...", "detail": "...", "heatDelta": 0, "nextTrigger": "...", "status": "active"}]}

Rules:
- "world": objective, shared facts only — what happened, where, when; decisions and promises anyone present could know; changes to places, items or ongoing situations; unresolved threads. Short markdown lines, no dialogue quotes. If nothing world-level changed, use "".
- "memories": one entry per participant listed above, keyed by their name copied character-for-character from the participants list — do not add readings, spaces, honorifics or surnames that are not in the listed name. Write what THAT character personally experienced: what they saw, heard, were told, felt, decided, misunderstood, or are now suspicious / hopeful / afraid about. Subjective, first-person viewpoint ("I ...") in brief markdown lines. A character can only remember things they were present for — never give them knowledge from outside this scene. If a participant was present but nothing notable happened to them, use "".
- Keep every entry tight: only what would change how that character acts later. No atmosphere, no prose retelling.
- "states": relationship DELTAS for participants only, based on evidence in this scene. Each numeric delta is normally between -10 and +8. Familiarity rises with shared time; trust and affection require earned events, not compliments alone; desire can rise while wariness also rises. A first meeting must not jump to lover-level intimacy. Respectful restraint after a refusal can raise trust; pushing after a refusal raises wariness and lowers trust. "stage" is the current relationship stage in Japanese, "stance" is how they now regard the player, "boundary" is the physical / emotional distance they currently accept, and "evidence" is the concrete reason for the change. Omit a participant from "states" when nothing changed.
- "agendas": update only when the scene changed what a participant wants, protects, plans to do next, or is troubled by. Keep each field to one short Japanese line. The nextMove must be something the character can initiate themselves.
- "threads": update or create only causal living-world threads: suspicion, promises, deadlines, third parties acting off-screen, rumors, risks. heatDelta is -20..+20. Do not invent random incidents. Mark a thread "resolved" only when this scene actually resolved it. Use [] when nothing changed.`,
    foldSystemPrompt:
        'You condense long-term memory records. Output only the condensed memory text — no preamble, no commentary.',
    foldUserPrompt:
        `<memory_to_condense>
{{memory_txt}}
</memory_to_condense>

Condense this into a shorter long-term memory. Preserve: relationship changes (feelings, trust, suspicion stages), promises and agreements, important decisions, secrets the character holds, lasting changes and unresolved threads involving them. Drop scene-level detail and anything already resolved. Keep the same viewpoint as the original. Output markdown lines only.`,
    worldFoldUserPrompt:
        `<memory_to_condense>
{{memory_txt}}
</memory_to_condense>

Condense this world memory into a shorter long-term record. Preserve: the current state of places and situations, key past events still affecting the present, promises and agreements, and unresolved threads. Drop detail that no longer matters. Output markdown lines only.`,
    iconLeft: null,
    iconTop: null,
    locIconLeft: null,
    locIconTop: null,
    consultBtnLeft: null,
    consultBtnTop: null,
    consultPanelLeft: null,
    consultPanelTop: null,
});

function getSettings() {
    const ctx = SillyTavern.getContext();
    if (!ctx.extensionSettings[MODULE]) {
        ctx.extensionSettings[MODULE] = { ...defaultSettings };
    }
    const s = ctx.extensionSettings[MODULE];
    for (const [k, v] of Object.entries(defaultSettings)) {
        if (s[k] === undefined) s[k] = Array.isArray(v) ? [...v] : v;
    }
    if (!Array.isArray(s.setupNeverCards)) s.setupNeverCards = [];
    return s;
}

function saveSettings() {
    try { SillyTavern.getContext().saveSettingsDebounced(); } catch (e) { /* noop */ }
}

// ─── Per-chat store ──────────────────────────────────────────────────────────
// store = {
//   version: 1,
//   characters: { [name]: { profile, memories: [{id,text,start,end,ts}],
//                           longTerm, present, created, updated } },
//   worldSetting: '',              // static world info from world blocks
//   worldEntries: [{id,text,start,end,ts}],
//   worldLongTerm: '',
//   presence: [{index, name, action}],   // login/logout transitions
//   parsedUpTo: -1,    // chat index; blocks parsed (and stripped) up to here
//   writtenUpTo: -1,   // chat index covered by memory writing
//   appliedUpTo: -1,   // chat index hidden via ignore flag (<= writtenUpTo)
// }

function emptyStore() {
    return {
        version: 2,
        phase: 'undecided', // 'undecided' | 'setup' | 'active' | 'skipped'
        setupStartedAt: 0,
        setupRange: null, // {start, end} chat indexes covered by setup
        setupHiddenRange: null,
        setupDraft: null,
        openingScene: '',
        threads: [],
        characters: {},
        worldSetting: '',
        worldEntries: [],
        worldLongTerm: '',
        presence: [],
        parsedUpTo: -1,
        writtenUpTo: -1,
        appliedUpTo: -1,
        lastWrite: null,
        locations: {},
        currentLocation: '',
        consult: [],            // side-window conversation {role, text, ts}
        pendingInstruction: '', // one-shot GM instruction for the next main generation
    };
}

const STATE_AXES = ['familiarity', 'trust', 'affection', 'desire', 'wariness', 'intimacy'];
const STATE_LABELS = {
    familiarity: '親しさ', trust: '信頼', affection: '好意',
    desire: '欲求', wariness: '警戒', intimacy: '身体的距離の許容',
};

function clampNumber(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

function defaultCharacterState() {
    return {
        familiarity: 5, trust: 10, affection: 5, desire: 0,
        wariness: 55, intimacy: 0,
        stage: '初対面', stance: '', boundary: '急な身体的接近には警戒する', evidence: '',
    };
}

function defaultAgenda() {
    return { want: '', protect: '', nextMove: '', problem: '' };
}

function ensureCharacterShape(ch) {
    if (!ch || typeof ch !== 'object') return ch;
    if (!Array.isArray(ch.memories)) ch.memories = [];
    if (typeof ch.profile !== 'string') ch.profile = '';
    if (typeof ch.longTerm !== 'string') ch.longTerm = '';
    ch.present = !!ch.present;
    const state = { ...defaultCharacterState(), ...(ch.state && typeof ch.state === 'object' ? ch.state : {}) };
    for (const axis of STATE_AXES) state[axis] = clampNumber(state[axis], 0, 100, defaultCharacterState()[axis]);
    for (const key of ['stage', 'stance', 'boundary', 'evidence']) {
        if (typeof state[key] !== 'string') state[key] = '';
    }
    ch.state = state;
    const agenda = { ...defaultAgenda(), ...(ch.agenda && typeof ch.agenda === 'object' ? ch.agenda : {}) };
    for (const key of Object.keys(defaultAgenda())) {
        if (typeof agenda[key] !== 'string') agenda[key] = '';
    }
    ch.agenda = agenda;
    if (!Array.isArray(ch.boundaries)) ch.boundaries = [];
    if (!Array.isArray(ch.milestones)) ch.milestones = [];
    return ch;
}

function sanitizeThread(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const title = String(raw.title || '').trim();
    if (!title) return null;
    return {
        id: String(raw.id || newId()),
        title,
        owner: String(raw.owner || '').trim(),
        detail: String(raw.detail || '').trim(),
        heat: clampNumber(raw.heat, 0, 100, 30),
        nextTrigger: String(raw.nextTrigger || '').trim(),
        status: raw.status === 'resolved' ? 'resolved' : 'active',
        lastAdvanced: Number(raw.lastAdvanced) || Date.now(),
    };
}

function inferInitialState(profile, currentState) {
    const state = { ...defaultCharacterState(), ...(currentState || {}) };
    if (state.stage && state.stage !== '初対面') return state;
    const text = String(profile || '');
    const set = (values) => Object.assign(state, values);
    if (/((主人公|\{\{user\}\}|あなた|私|俺|僕)の(妻|夫|配偶者|婚約者)|主人公と夫婦|夫婦である主人公)/.test(text)) {
        set({ familiarity: 85, trust: 75, affection: 80, desire: 55, wariness: 15, intimacy: 75, stage: '夫婦', boundary: '夫婦として身体的親密さは成立している。ただし状況や体調で断ることはある' });
    } else if (/((主人公|\{\{user\}\}|あなた|私|俺|僕)の(恋人|彼女|彼氏)|主人公と付き合っている|主人公と交際)/.test(text)) {
        set({ familiarity: 70, trust: 65, affection: 78, desire: 55, wariness: 20, intimacy: 65, stage: '恋人', boundary: '恋人として身体的親密さは成立している。ただし状況や体調で断ることはある' });
    } else if (/(幼馴染|幼なじみ|昔からの知り合い|旧友)/.test(text)) {
        set({ familiarity: 65, trust: 55, affection: 35, desire: 10, wariness: 25, intimacy: 15, stage: '昔からの知り合い', boundary: '親しいが、急な性的接近には驚いて警戒する' });
    } else if (/((主人公|\{\{user\}\}|あなた|私|俺|僕)の(姉|妹|兄|弟|母|父|家族))/.test(text)) {
        set({ familiarity: 80, trust: 70, affection: 55, desire: 0, wariness: 10, intimacy: 0, stage: '家族', boundary: '家族としての距離を守る' });
    } else if (/(同僚|上司|部下|職場|仕事仲間)/.test(text)) {
        set({ familiarity: 35, trust: 30, affection: 10, desire: 3, wariness: 45, intimacy: 0, stage: '仕事上の知り合い', boundary: '職場の立場を意識し、急な身体的接近には警戒する' });
    } else if (/隣人/.test(text)) {
        set({ familiarity: 20, trust: 20, affection: 10, desire: 3, wariness: 45, intimacy: 0, stage: '隣人', boundary: /人妻|既婚|夫がいる|妻がいる/.test(text) ? '既婚で家庭があり、急な身体的接近には強く警戒する' : '顔見知り程度で、急な身体的接近には警戒する' });
    }
    return state;
}

function relationshipBand(axis, value) {
    const v = clampNumber(value, 0, 100, 0);
    const bands = {
        familiarity: ['ほぼ知らない', '顔見知り程度', '少し打ち解けている', 'よく知っている', '深く知り合っている'],
        trust: ['ほとんど信頼していない', '慎重に見ている', '少し任せられる', 'かなり信頼している', '深く信頼している'],
        affection: ['好意はほぼない', '悪印象ではない', '好意が芽生えている', 'はっきり好意がある', '強く惹かれている'],
        desire: ['身体的な欲求はほぼない', 'わずかに意識している', '身体的に意識している', '欲求がはっきりある', '強い欲求がある'],
        wariness: ['警戒は弱い', '少し用心している', '警戒している', '強く警戒している', '危険だと感じている'],
        intimacy: ['身体的接近は受け入れない', '軽い接触までなら状況次第', '親しい接触を受け入れ始める', '身体的親密さを受け入れている', '身体的親密さに積極的'],
    }[axis] || [];
    if (!bands.length) return '';
    return bands[Math.min(4, Math.floor(v / 20))];
}

function relationshipStateText(name, ch) {
    ensureCharacterShape(ch);
    const s = ch.state;
    const lines = [
        `関係段階: ${s.stage || '未設定'}`,
        `親しさ: ${relationshipBand('familiarity', s.familiarity)}／信頼: ${relationshipBand('trust', s.trust)}／好意: ${relationshipBand('affection', s.affection)}`,
        `欲求: ${relationshipBand('desire', s.desire)}／警戒: ${relationshipBand('wariness', s.wariness)}／身体的距離: ${relationshipBand('intimacy', s.intimacy)}`,
    ];
    if (s.stance) lines.push(`主人公への姿勢: ${s.stance}`);
    if (s.boundary) lines.push(`現在の境界線: ${s.boundary}`);
    if (ch.boundaries.length) lines.push(`確定した境界線: ${ch.boundaries.join('；')}`);
    if (ch.milestones.length) lines.push(`関係の節目: ${ch.milestones.join('；')}`);
    const a = ch.agenda;
    if (a.want) lines.push(`今ほしいもの: ${a.want}`);
    if (a.protect) lines.push(`守りたいもの: ${a.protect}`);
    if (a.problem) lines.push(`抱えている問題: ${a.problem}`);
    if (a.nextMove) lines.push(`自分から進めたいこと: ${a.nextMove}`);
    return lines.join('\n');
}

function applyStateDelta(ch, delta) {
    if (!ch || !delta || typeof delta !== 'object') return false;
    ensureCharacterShape(ch);
    let changed = false;
    for (const axis of STATE_AXES) {
        if (delta[axis] === undefined) continue;
        const cap = axis === 'wariness' ? 15 : 10;
        const d = clampNumber(delta[axis], -15, cap, 0);
        if (!d) continue;
        ch.state[axis] = clampNumber(ch.state[axis] + d, 0, 100, ch.state[axis]);
        changed = true;
    }
    for (const key of ['stage', 'stance', 'boundary', 'evidence']) {
        if (typeof delta[key] === 'string' && delta[key].trim()) {
            ch.state[key] = delta[key].trim();
            changed = true;
        }
    }
    if (changed) ch.updated = Date.now();
    return changed;
}

function applyAgendaUpdate(ch, agenda) {
    if (!ch || !agenda || typeof agenda !== 'object') return false;
    ensureCharacterShape(ch);
    let changed = false;
    for (const key of Object.keys(defaultAgenda())) {
        if (typeof agenda[key] === 'string' && agenda[key].trim() && agenda[key].trim() !== ch.agenda[key]) {
            ch.agenda[key] = agenda[key].trim();
            changed = true;
        }
    }
    if (changed) ch.updated = Date.now();
    return changed;
}

function applyThreadUpdates(store, updates) {
    if (!store || !Array.isArray(updates)) return false;
    if (!Array.isArray(store.threads)) store.threads = [];
    let changed = false;
    for (const raw of updates) {
        if (!raw || typeof raw !== 'object' || !String(raw.title || '').trim()) continue;
        const title = String(raw.title).trim();
        let thread = store.threads.find(x => x.title === title);
        if (!thread) {
            thread = sanitizeThread(raw);
            if (!thread) continue;
            store.threads.push(thread);
            changed = true;
        } else {
            if (typeof raw.owner === 'string' && raw.owner.trim()) thread.owner = raw.owner.trim();
            if (typeof raw.detail === 'string' && raw.detail.trim()) thread.detail = raw.detail.trim();
            if (typeof raw.nextTrigger === 'string') thread.nextTrigger = raw.nextTrigger.trim();
            if (raw.status === 'resolved' || raw.status === 'active') thread.status = raw.status;
            thread.lastAdvanced = Date.now();
            changed = true;
        }
        if (raw.heatDelta !== undefined) {
            thread.heat = clampNumber(thread.heat + clampNumber(raw.heatDelta, -20, 20, 0), 0, 100, thread.heat);
        } else if (raw.heat !== undefined) {
            thread.heat = clampNumber(raw.heat, 0, 100, thread.heat);
        }
    }
    return changed;
}

function getStore() {
    const ctx = SillyTavern.getContext();
    if (!ctx.chatMetadata) return null;
    if (!ctx.chatMetadata[MODULE]) {
        const legacy = ctx.chatMetadata.cast_memory;
        if (legacy && typeof legacy === 'object') {
            // One-way migration from Cast Memory. The legacy record is left
            // untouched so disabling Living Cast restores the old behavior.
            ctx.chatMetadata[MODULE] = JSON.parse(JSON.stringify(legacy));
            ctx.chatMetadata[MODULE].phase = 'active';
            ctx.chatMetadata[MODULE].migratedFromCastMemory = true;
        } else {
            ctx.chatMetadata[MODULE] = emptyStore();
        }
    }
    const store = ctx.chatMetadata[MODULE];
    // Defensive shape repair (older/partial data).
    if (!store.characters || typeof store.characters !== 'object') store.characters = {};
    if (typeof store.worldSetting !== 'string') store.worldSetting = '';
    if (!Array.isArray(store.worldEntries)) store.worldEntries = [];
    if (store.lastWrite === undefined) store.lastWrite = null;
    if (!store.locations || typeof store.locations !== 'object') store.locations = {};
    if (typeof store.currentLocation !== 'string') store.currentLocation = '';
    if (!Array.isArray(store.consult)) store.consult = [];
    if (typeof store.pendingInstruction !== 'string') store.pendingInstruction = '';
    if (!['undecided', 'setup', 'active', 'skipped'].includes(store.phase)) {
        store.phase = (Object.keys(store.characters || {}).length || store.worldSetting) ? 'active' : 'undecided';
    }
    if (!Number.isFinite(store.setupStartedAt)) store.setupStartedAt = 0;
    if (!store.setupRange || typeof store.setupRange !== 'object') store.setupRange = null;
    if (!store.setupHiddenRange || typeof store.setupHiddenRange !== 'object') store.setupHiddenRange = null;
    if (!store.setupDraft || typeof store.setupDraft !== 'object') store.setupDraft = null;
    if (typeof store.openingScene !== 'string') store.openingScene = '';
    if (!Array.isArray(store.threads)) store.threads = [];
    store.threads = store.threads.map(sanitizeThread).filter(Boolean);
    for (const loc of Object.values(store.locations)) {
        if (typeof loc.detail !== 'string') loc.detail = '';
    }
    if (typeof store.worldLongTerm !== 'string') store.worldLongTerm = '';
    if (!Array.isArray(store.presence)) store.presence = [];
    for (const k of ['parsedUpTo', 'writtenUpTo', 'appliedUpTo']) {
        if (!Number.isInteger(store[k])) store[k] = -1;
    }
    if (store.appliedUpTo > store.writtenUpTo) store.appliedUpTo = store.writtenUpTo;
    for (const ch of Object.values(store.characters)) ensureCharacterShape(ch);
    return store;
}

let _saveStoreTimer = null;
function saveStore() {
    clearTimeout(_saveStoreTimer);
    _saveStoreTimer = setTimeout(() => {
        try { SillyTavern.getContext().saveChat(); } catch (e) { /* noop */ }
    }, 400);
}

function getCharacter(store, name) {
    if (!store.characters[name]) {
        store.characters[name] = {
            profile: '', memories: [], longTerm: '',
            state: defaultCharacterState(), agenda: defaultAgenda(),
            boundaries: [], milestones: [],
            present: false, created: Date.now(), updated: Date.now(),
        };
    }
    return store.characters[name];
}

function matchLocationName(store, key, allowContains = true) {
    if (!key || !store || !store.locations) return null;
    if (store.locations[key]) return key;
    const nk = normalizeName(key);
    if (!nk) return null;
    const names = locationNames(store);
    for (const n of names) {
        if (normalizeName(n) === nk) return n;
    }
    if (!allowContains) return null;
    const contains = names.filter(n => {
        const nn = normalizeName(n);
        return nn && (nk.includes(nn) || nn.includes(nk));
    });
    if (contains.length === 1) return contains[0];
    if (contains.length > 1) {
        contains.sort((a, b) => normalizeName(b).length - normalizeName(a).length);
        return contains[0];
    }
    return null;
}

function getLocation(store, name) {
    if (!store.locations[name]) {
        store.locations[name] = { detail: '', created: Date.now(), updated: Date.now() };
    }
    return store.locations[name];
}

function locationNames(store) {
    return Object.keys(store.locations || {});
}

function characterNames(store) {
    return Object.keys(store.characters);
}

function presentNames(store) {
    return characterNames(store).filter(n => store.characters[n].present);
}

// ─── Block parsing (pure) ────────────────────────────────────────────────────
// Blocks the main model emits inside its replies (HTML comments):
//   <!-- livingcast: login Name -->  /  <!-- livingcast: logout Name -->
//   <!-- livingcast character start
//   Name: X
//   ...profile markdown...
//   livingcast character end -->
//   <!-- livingcast world start
//   ...world info markdown...
//   livingcast world end -->

const LOGIN_RE = /<!--\s*(?:livingcast|castmemory):\s*login\s+([^>]+?)\s*-->/gi;
const LOGOUT_RE = /<!--\s*(?:livingcast|castmemory):\s*logout\s+([^>]+?)\s*-->/gi;
const RENAME_RE = /<!--\s*(?:livingcast|castmemory):\s*rename\s+(.+?)\s*(?:->|→|=>)\s*(.+?)\s*-->/gi;
const HERE_RE = /<!--\s*(?:livingcast|castmemory):\s*here\s+([^>]+?)\s*-->/gi;
const LOCATION_BLOCK_RE = /<!--\s*(?:livingcast|castmemory)\s+location\s+start\s*\n([\s\S]*?)\n\s*(?:livingcast|castmemory)\s+location\s+end\s*-->/gi;
const CHAR_BLOCK_RE = /<!--\s*(?:livingcast|castmemory)\s+character\s+start\s*\n([\s\S]*?)\n\s*(?:livingcast|castmemory)\s+character\s+end\s*-->/gi;
const BOUNDARY_RE = /<!--\s*(?:livingcast|castmemory):\s*boundary\s+([^|>]+?)\s*\|\s*([^>]+?)\s*-->/gi;
const MILESTONE_RE = /<!--\s*(?:livingcast|castmemory):\s*milestone\s+([^|>]+?)\s*\|\s*([^>]+?)\s*-->/gi;
const WORLD_BLOCK_RE = /<!--\s*(?:livingcast|castmemory)\s+world\s+start\s*\n([\s\S]*?)\n\s*(?:livingcast|castmemory)\s+world\s+end\s*-->/gi;

/**
 * Strip a format-placeholder wrapper a model may echo around a
 * profile / world body: "(profile in markdown: ...)" → "...". Pure.
 */
function unwrapBodyText(text) {
    let t = String(text || '').trim();
    const m = t.match(/^\(\s*(?:profile|world info)\s+in\s+markdown\s*:?\s*/i);
    if (m) {
        t = t.slice(m[0].length);
        if (t.endsWith(')')) t = t.slice(0, -1);
        t = t.trim();
    }
    return t;
}

/** Extract every livingcast block from a message text. Pure. */
function parseBlocks(text) {
    const found = [];
    if (!text) return found;
    let m;
    const collect = (re, make) => {
        re.lastIndex = 0;
        while ((m = re.exec(text)) !== null) {
            found.push({ at: m.index, ...make(m) });
        }
    };
    collect(LOGIN_RE, (mm) => ({ kind: 'login', name: mm[1].trim() }));
    collect(LOGOUT_RE, (mm) => ({ kind: 'logout', name: mm[1].trim() }));
    collect(RENAME_RE, (mm) => ({ kind: 'rename', name: mm[1].trim(), newName: mm[2].trim() }));
    collect(HERE_RE, (mm) => ({ kind: 'here', name: mm[1].trim() }));
    collect(LOCATION_BLOCK_RE, (mm) => {
        const body = mm[1].trim();
        const nameLine = body.split('\n').map(x => x.trim()).find(x => /^name\s*:/i.test(x));
        const name = nameLine ? nameLine.replace(/^name\s*:\s*/i, '').trim() : '';
        const detail = body.split('\n').filter(x => x !== nameLine).join('\n').trim();
        return { kind: 'location', name, detail: unwrapBodyText(detail || body) };
    });
    collect(CHAR_BLOCK_RE, (mm) => {
        const body = mm[1].trim();
        const nameLine = body.split('\n').map(x => x.trim()).find(x => /^name\s*:/i.test(x));
        const name = nameLine ? nameLine.replace(/^name\s*:\s*/i, '').trim() : '';
        const profile = body.split('\n').filter(x => x !== nameLine).join('\n').trim();
        return { kind: 'character', name, profile: unwrapBodyText(profile || body) };
    });
    collect(BOUNDARY_RE, (mm) => ({ kind: 'boundary', name: mm[1].trim(), text: mm[2].trim() }));
    collect(MILESTONE_RE, (mm) => ({ kind: 'milestone', name: mm[1].trim(), text: mm[2].trim() }));
    collect(WORLD_BLOCK_RE, (mm) => ({ kind: 'world', text: unwrapBodyText(mm[1]) }));
    found.sort((a, b) => a.at - b.at);
    return found;
}

/** Remove every livingcast block from a message text. Pure. */
function stripBlocks(text) {
    if (!text) return text;
    return text
        .replace(LOGIN_RE, '')
        .replace(LOGOUT_RE, '')
        .replace(RENAME_RE, '')
        .replace(HERE_RE, '')
        .replace(LOCATION_BLOCK_RE, '')
        .replace(CHAR_BLOCK_RE, '')
        .replace(BOUNDARY_RE, '')
        .replace(MILESTONE_RE, '')
        .replace(WORLD_BLOCK_RE, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Apply one parsed block to the store at chat position `index`.
 * Returns true when the store changed.
 */
/**
 * Rename a character, carrying over profile, memories, long-term
 * memory and presence history. If the new name is already registered,
 * the two records merge (memories combined in story order).
 * Pure store operation.
 */
function renameCharacter(store, oldName, newName) {
    if (!store || !oldName || !newName || oldName === newName) return false;
    const src = store.characters[oldName];
    if (!src) return false;
    const dst = store.characters[newName];
    if (dst) {
        dst.memories = [...dst.memories, ...src.memories].sort((a, b) => (a.start - b.start) || (a.ts - b.ts));
        dst.longTerm = [dst.longTerm, src.longTerm].filter(Boolean).join('\n');
        if (!dst.profile) dst.profile = src.profile;
        ensureCharacterShape(dst); ensureCharacterShape(src);
        if ((!dst.state.stage || dst.state.stage === '初対面') && src.state.stage && src.state.stage !== '初対面') {
            dst.state = src.state;
            dst.agenda = src.agenda;
        }
        dst.boundaries = [...new Set([...dst.boundaries, ...src.boundaries])];
        dst.milestones = [...new Set([...dst.milestones, ...src.milestones])];
        dst.present = dst.present || src.present;
        dst.created = Math.min(dst.created || Infinity, src.created || Infinity);
        dst.updated = Date.now();
    } else {
        store.characters[newName] = src;
    }
    delete store.characters[oldName];
    for (const p of store.presence) {
        if (p.name === oldName) p.name = newName;
    }
    return true;
}

function applyBlock(store, block, index) {
    if (!block || !block.kind) return false;
    switch (block.kind) {
        case 'login': {
            if (!block.name) return false;
            const ch = getCharacter(store, block.name);
            if (!ch.present) {
                ch.present = true;
                ch.updated = Date.now();
            }
            store.presence.push({ index, name: block.name, action: 'login' });
            return true;
        }
        case 'logout': {
            if (!block.name) return false;
            const ch = getCharacter(store, block.name);
            if (ch.present) {
                ch.present = false;
                ch.updated = Date.now();
            }
            store.presence.push({ index, name: block.name, action: 'logout' });
            return true;
        }
        case 'character': {
            if (!block.name) return false;
            const ch = getCharacter(store, block.name);
            ch.profile = block.profile || ch.profile;
            ensureCharacterShape(ch);
            ch.state = inferInitialState(ch.profile, ch.state);
            ch.updated = Date.now();
            // Being introduced means being on stage.
            if (!ch.present) {
                ch.present = true;
                store.presence.push({ index, name: block.name, action: 'login' });
            }
            return true;
        }
        case 'rename': {
            if (!block.name || !block.newName) return false;
            return renameCharacter(store, block.name, block.newName);
        }
        case 'location': {
            if (!block.name) return false;
            // Snap spelling variants (spaces, reading annotations) to
            // the registered place instead of duplicating it. No
            // containment matching here: creating "Guild 2F" must not
            // merge into "Guild".
            const target = matchLocationName(store, block.name, false) || block.name;
            const loc = getLocation(store, target);
            loc.detail = block.detail || loc.detail;
            loc.updated = Date.now();
            return true;
        }
        case 'here': {
            if (!block.name) return false;
            // "here" is a SELECTION from the list: snap near-miss
            // names (including containment) to the registered place;
            // only a genuine miss creates a new entry.
            const target = matchLocationName(store, block.name, true) || block.name;
            getLocation(store, target);
            store.currentLocation = target;
            return true;
        }
        case 'boundary':
        case 'milestone': {
            if (!block.name || !block.text) return false;
            const ch = getCharacter(store, block.name);
            ensureCharacterShape(ch);
            const list = block.kind === 'boundary' ? ch.boundaries : ch.milestones;
            if (!list.includes(block.text)) list.push(block.text);
            if (block.kind === 'boundary') ch.state.boundary = block.text;
            ch.updated = Date.now();
            return true;
        }
        case 'world': {
            if (!block.text) return false;
            store.worldSetting = store.worldSetting
                ? `${store.worldSetting}\n\n${block.text}`
                : block.text;
            return true;
        }
    }
    return false;
}

/**
 * Names present during chat range [start, end], from the presence log.
 * A character counts when a login at or before `end` is not closed by a
 * logout at or before `end`, and the interval intersects [start, end]. Pure.
 */
function participantsForRange(store, start, end) {
    const intervals = {}; // name -> [[from, to], ...] (to = Infinity while open)
    for (const p of store.presence) {
        if (!intervals[p.name]) intervals[p.name] = [];
        const list = intervals[p.name];
        if (p.action === 'login') {
            list.push([p.index, Infinity]);
        } else {
            for (let i = list.length - 1; i >= 0; i--) {
                if (list[i][1] === Infinity) { list[i][1] = p.index; break; }
            }
        }
    }
    const names = [];
    for (const [name, list] of Object.entries(intervals)) {
        if (list.some(([a, b]) => a <= end && b >= start)) names.push(name);
    }
    return names;
}

/**
 * Resolve a sub-model memory key to a registered character name.
 * Sub models embellish names (added readings, spaces, full vs short
 * forms), so match in stages: exact → normalized exact → containment.
 * Pure.
 */
function normalizeName(s) {
    return String(s || '')
        .replace(/[（(][^）)]*[）)]/g, '')
        .replace(/\s+/g, '')
        .trim();
}

function matchCharacterName(store, key) {
    if (!key || !store || !store.characters) return null;
    if (store.characters[key]) return key;
    const nk = normalizeName(key);
    if (!nk) return null;
    const names = characterNames(store);
    for (const n of names) {
        if (normalizeName(n) === nk) return n;
    }
    const contains = names.filter(n => {
        const nn = normalizeName(n);
        return nn && (nk.includes(nn) || nn.includes(nk));
    });
    if (contains.length === 1) return contains[0];
    if (contains.length > 1) {
        contains.sort((a, b) => normalizeName(b).length - normalizeName(a).length);
        return contains[0];
    }
    return null;
}

/** Recompute present flags from the presence log (after edits/deletes). */
function recomputePresence(store) {
    for (const name of characterNames(store)) store.characters[name].present = false;
    const sorted = [...store.presence].sort((a, b) => a.index - b.index);
    for (const p of sorted) {
        const ch = store.characters[p.name];
        if (ch) ch.present = (p.action === 'login');
    }
}

// ─── Token counting ──────────────────────────────────────────────────────────
// Counts go through ST's own tokenizer service, but batched: ONE POST
// with every text as a {content} message returns the total (the server
// adds 3 tokens per message + 3 padding, which we strip back off).
// This replaces the old per-message getTokenCountAsync loop, whose
// many sequential POSTs could each fail and poison the whole count
// (and latch the extension into rough estimates for the session).
// On failure: one retry, then a length estimate for that call only,
// with a short cooldown before the server is tried again.

let lastTokenEstimate = -1;
let lastUnwrittenEstimate = -1;
let lastInjectedTokens = -1;
let tokenCountSource = 'server'; // 'server' | 'estimate'
let tokenFailUntil = 0;
let tokenCountInFlight = false;

function ignoreSymbol() {
    return SillyTavern.getContext().symbols.ignore;
}

function estimateByLength(texts) {
    return texts.reduce((a, t) => a + Math.ceil(String(t).length / 2), 0);
}

async function fetchTokenTotal(texts) {
    const ctx = SillyTavern.getContext();
    let model = '';
    try { model = ctx.getTokenizerModel() || ''; } catch (e) { /* default mapping */ }
    const headers = (() => {
        try { return ctx.getRequestHeaders(); } catch (e) { return { 'Content-Type': 'application/json' }; }
    })();
    const res = await fetch(`/api/tokenizers/openai/count?model=${encodeURIComponent(model)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(texts.map(t => ({ content: t }))),
    });
    if (!res.ok) throw new Error(`tokenizer service HTTP ${res.status}`);
    const data = await res.json();
    const raw = Number(data?.token_count);
    if (!Number.isFinite(raw)) throw new Error('tokenizer service returned no count');
    return Math.max(0, raw - 3 * texts.length - 3);
}

/** Total tokens for a list of texts (batched, resilient). */
async function countTextsTotal(texts) {
    const list = (texts || []).filter(t => typeof t === 'string' && t.length);
    if (!list.length) return 0;
    if (Date.now() < tokenFailUntil) {
        tokenCountSource = 'estimate';
        return estimateByLength(list);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const total = await fetchTokenTotal(list);
            tokenCountSource = 'server';
            return total;
        } catch (e) {
            if (attempt === 0) await sleep(400);
            else {
                tokenFailUntil = Date.now() + 30000;
                tokenCountSource = 'estimate';
                warn('batch token count failed; estimating for now:', e);
            }
        }
    }
    return estimateByLength(list);
}

async function estimateChatTokens() {
    if (tokenCountInFlight) return lastTokenEstimate;
    tokenCountInFlight = true;
    try {
        const { chat } = SillyTavern.getContext();
        const IGNORE = ignoreSymbol();
        const texts = [];
        for (const msg of chat) {
            if (!msg || !msg.mes || msg.is_system) continue;
            if (msg.extra?.[IGNORE]) continue;
            texts.push(msg.mes);
        }
        lastTokenEstimate = await countTextsTotal(texts);
        return lastTokenEstimate;
    } catch (e) {
        return lastTokenEstimate;
    } finally {
        tokenCountInFlight = false;
    }
}

const _textTokenCache = new Map();
async function estimateTextTokens(text) {
    if (!text) return 0;
    if (_textTokenCache.has(text)) return _textTokenCache.get(text);
    const tokens = await countTextsTotal([text]);
    _textTokenCache.set(text, tokens);
    return tokens;
}

/** Tokens of chat messages in (fromExclusive, toInclusive] not yet ignored. */
async function estimateRangeTokens(fromExclusive, toInclusive) {
    const { chat } = SillyTavern.getContext();
    const IGNORE = ignoreSymbol();
    const texts = [];
    for (let i = fromExclusive + 1; i <= toInclusive && i < chat.length; i++) {
        const msg = chat[i];
        if (!msg || !msg.mes || msg.is_system) continue;
        if (msg.extra?.[IGNORE]) continue;
        texts.push(msg.mes);
    }
    return countTextsTotal(texts);
}

// ─── Sub-model calls ─────────────────────────────────────────────────────────

let lastWriterError = '';
let lastDroppedNote = '';

function extractText(res) {
    if (!res) return '';
    if (typeof res === 'string') return res;
    return res.content || res.text || res?.choices?.[0]?.message?.content || '';
}

async function callSubModelOnce(systemPrompt, userPrompt) {
    const s = getSettings();
    const ctx = SillyTavern.getContext();

    switch (s.connectionSource) {
        case 'profile': {
            if (!s.profileId) throw new Error('接続プロファイルが未選択です（Living Cast設定）');
            const svc = ctx.ConnectionManagerRequestService;
            if (!svc || typeof svc.sendRequest !== 'function') {
                throw new Error('ConnectionManagerRequestService is not available in this SillyTavern version');
            }
            const res = await svc.sendRequest(s.profileId, [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
            ], { ignoreInstruct: true });
            return extractText(res);
        }
        case 'openai': {
            if (!s.openaiUrl || !s.openaiModel) throw new Error('OpenAI互換のURL / モデルが未設定です');
            const base = s.openaiUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
            const res = await fetch(`${base}/chat/completions`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(s.openaiKey ? { 'Authorization': `Bearer ${s.openaiKey}` } : {}),
                },
                body: JSON.stringify({
                    model: s.openaiModel,
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: userPrompt },
                    ],
                    max_tokens: s.summarizerResponseLength || undefined,
                    stream: false,
                }),
            });
            if (!res.ok) throw new Error(`OpenAI-compatible endpoint returned HTTP ${res.status}`);
            const data = await res.json();
            return data?.choices?.[0]?.message?.content || '';
        }
        case 'ollama': {
            if (!s.ollamaModel) throw new Error('Ollamaモデルが未設定です');
            const base = (s.ollamaUrl || 'http://localhost:11434').replace(/\/+$/, '');
            const res = await fetch(`${base}/api/chat`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: s.ollamaModel,
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: userPrompt },
                    ],
                    stream: false,
                }),
            });
            if (!res.ok) throw new Error(`Ollama returned HTTP ${res.status}`);
            const data = await res.json();
            return data?.message?.content || '';
        }
        default: {
            if (typeof ctx.generateRaw !== 'function') throw new Error('generateRaw is not available');
            const res = await ctx.generateRaw({
                prompt: userPrompt,
                systemPrompt: systemPrompt,
                responseLength: s.summarizerResponseLength || undefined,
            });
            return extractText(res);
        }
    }
}

/** Strip thinking blocks and code fences from a sub-model reply. */
function cleanModelText(raw) {
    if (!raw) return '';
    let t = String(raw);
    t = t.replace(/<thinking>[\s\S]*?<\/thinking>/gi, '');
    t = t.replace(/<think>[\s\S]*?<\/think>/gi, '');
    return t.trim();
}

async function callSubModel(systemPrompt, userPrompt) {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const raw = await callSubModelOnce(systemPrompt, userPrompt);
            const text = cleanModelText(raw);
            if (text) { lastWriterError = ''; return text; }
            lastWriterError = 'サブモデルが空の応答を返しました';
        } catch (e) {
            lastWriterError = String(e?.message || e);
            warn('sub-model attempt failed:', e);
        }
        if (attempt === 0) await sleep(1500);
    }
    return '';
}

/**
 * Extract the memory-writing JSON from a sub-model reply.
 * Returns { world: string, memories: {name: string} } or null. Pure.
 */
/** All top-level balanced {...} spans in a text (string-aware). Pure. */
function extractJsonCandidates(t) {
    const spans = [];
    let depth = 0, start = -1, inStr = false, esc = false;
    for (let i = 0; i < t.length; i++) {
        const c = t[i];
        if (inStr) {
            if (esc) esc = false;
            else if (c === '\\') esc = true;
            else if (c === '"') inStr = false;
            continue;
        }
        if (c === '"') { inStr = true; continue; }
        if (c === '{') { if (depth === 0) start = i; depth++; }
        else if (c === '}') {
            depth--;
            if (depth === 0 && start >= 0) { spans.push(t.slice(start, i + 1)); start = -1; }
            if (depth < 0) depth = 0;
        }
    }
    return spans;
}

/** Escape raw control characters sitting inside JSON string literals. Pure. */
function repairJsonStrings(t) {
    let out = '', inStr = false, esc = false;
    for (const c of t) {
        if (inStr) {
            if (esc) { out += c; esc = false; continue; }
            if (c === '\\') { out += c; esc = true; continue; }
            if (c === '"') { out += c; inStr = false; continue; }
            if (c === '\n') { out += '\\n'; continue; }
            if (c === '\r') { out += '\\r'; continue; }
            if (c === '\t') { out += '\\t'; continue; }
            out += c; continue;
        }
        if (c === '"') inStr = true;
        out += c;
    }
    return out;
}

/**
 * Parse the writer's JSON. Real responses may wrap the payload in
 * reasoning prose that itself contains braces, or carry literal
 * newlines inside string values — try every complete object,
 * last first, with and without string repair.
 * Returns { world, memories } or null.
 */
function parseWriterOutput(raw) {
    if (!raw) return null;
    const t = cleanModelText(raw).replace(/```(?:json)?/gi, '');
    const candidates = extractJsonCandidates(t);
    for (let i = candidates.length - 1; i >= 0; i--) {
        for (const variant of [candidates[i], repairJsonStrings(candidates[i])]) {
            try {
                const obj = JSON.parse(variant);
                if (!obj || typeof obj !== 'object') continue;
                const world = typeof obj.world === 'string' ? obj.world.trim() : '';
                const memories = {};
                if (obj.memories && typeof obj.memories === 'object') {
                    for (const [k, v] of Object.entries(obj.memories)) {
                        if (typeof v === 'string' && v.trim()) memories[k] = v.trim();
                    }
                }
                const states = (obj.states && typeof obj.states === 'object' && !Array.isArray(obj.states)) ? obj.states : {};
                const agendas = (obj.agendas && typeof obj.agendas === 'object' && !Array.isArray(obj.agendas)) ? obj.agendas : {};
                const threads = Array.isArray(obj.threads) ? obj.threads : [];
                if (!world && Object.keys(memories).length === 0 && Object.keys(states).length === 0 && threads.length === 0) continue;
                return { world, memories, states, agendas, threads };
            } catch { /* try the next candidate / variant */ }
        }
    }
    return null;
}

// ─── Passage building ────────────────────────────────────────────────────────

function playerName() {
    try { return SillyTavern.getContext().name1 || 'the player'; } catch (e) { return 'the player'; }
}

function buildPassage(start, end) {
    const { chat, name1, name2 } = SillyTavern.getContext();
    const parts = [];
    for (let i = start; i <= end && i < chat.length; i++) {
        const m = chat[i];
        if (!m || m.is_system || !m.mes || !m.mes.trim()) continue;
        const name = m.name || (m.is_user ? name1 : name2);
        parts.push(`${name}: ${m.mes.trim()}`);
    }
    let text = parts.join('\n');
    const MAX = 24000;
    if (text.length > MAX) text = text.slice(0, MAX);
    return text;
}

function lastAssistantIndex() {
    const { chat } = SillyTavern.getContext();
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (m && !m.is_user && !m.is_system && m.mes && m.mes.trim()) return i;
    }
    return -1;
}

function assistantCountInRange(start, end) {
    const { chat } = SillyTavern.getContext();
    let n = 0;
    for (let i = start; i <= end && i < chat.length; i++) {
        const m = chat[i];
        if (m && !m.is_user && !m.is_system && m.mes && m.mes.trim()) n++;
    }
    return n;
}

function worldSoFarText(store) {
    const parts = [];
    if (store.worldLongTerm) parts.push(store.worldLongTerm);
    for (const e of store.worldEntries) parts.push(e.text);
    let joined = parts.join('\n');
    const MAX = 5000;
    while (joined.length > MAX && parts.length > 1) {
        parts.shift();
        joined = parts.join('\n');
    }
    return joined;
}

// ─── Memory writing (scene close) ────────────────────────────────────────────

let isWorking = false;

/**
 * Write memories for one range. Participants come from the presence log;
 * when nobody was logged in, fall back to known characters named in the
 * passage; when still nobody, the scene goes to world memory only, so
 * nothing is ever lost. Advances writtenUpTo on success.
 */
function currentStateText(store, participants) {
    const lines = [];
    for (const name of participants || []) {
        const ch = store.characters[name];
        if (!ch) continue;
        ensureCharacterShape(ch);
        lines.push(`${name}: ${JSON.stringify(ch.state)} agenda=${JSON.stringify(ch.agenda)}`);
    }
    const activeThreads = (store.threads || []).filter(x => x.status === 'active');
    if (activeThreads.length) {
        lines.push('Active threads: ' + activeThreads.map(x => `${x.title} (heat ${x.heat}, owner ${x.owner || '-'}, next: ${x.nextTrigger || '-'})`).join(' | '));
    }
    return lines.join('\n') || '(none yet)';
}

async function writeMemoriesForRange(start, end) {
    const s = getSettings();
    const store = getStore();
    if (!store || end < start) return false;

    const passage = buildPassage(start, end);
    if (!passage.trim()) {
        store.writtenUpTo = end;
        saveStore();
        return true;
    }

    let participants = participantsForRange(store, start, end);
    if (participants.length === 0) {
        participants = characterNames(store).filter(n => passage.includes(n));
    }

    const userPrompt = s.writerUserPrompt
        .replaceAll('{{player_name}}', playerName())
        .replaceAll('{{participants}}', participants.length ? participants.join(', ') : '(no named participants — write world memory only, with an empty memories object)')
        .replaceAll('{{world_so_far}}', worldSoFarText(store) || '(none yet)')
        .replaceAll('{{current_state}}', currentStateText(store, participants))
        .replaceAll('{{story_txt}}', passage);

    const raw = await callSubModel(s.writerSystemPrompt, userPrompt);
    if (!raw) return false;

    const parsed = parseWriterOutput(raw);
    const ts = Date.now();
    if (parsed) {
        if (parsed.world) {
            store.worldEntries.push({ id: newId(), text: parsed.world, start, end, ts });
        }
        const dropped = [];
        for (const [name, text] of Object.entries(parsed.memories)) {
            const matched = matchCharacterName(store, name);
            if (!matched) { dropped.push(name); continue; } // never invent characters
            const ch = store.characters[matched];
            ch.memories.push({ id: newId(), text, start, end, ts });
            ch.updated = ts;
        }
        for (const [name, delta] of Object.entries(parsed.states || {})) {
            const matched = matchCharacterName(store, name);
            if (matched && participants.includes(matched)) applyStateDelta(store.characters[matched], delta);
        }
        for (const [name, agenda] of Object.entries(parsed.agendas || {})) {
            const matched = matchCharacterName(store, name);
            if (matched && participants.includes(matched)) applyAgendaUpdate(store.characters[matched], agenda);
        }
        applyThreadUpdates(store, parsed.threads || []);
        if (dropped.length) {
            lastDroppedNote = `名前が一致せず割り当てられなかった記憶: ${dropped.join(', ')}`;
            warn(lastDroppedNote);
        } else {
            lastDroppedNote = '';
        }
        // Participants the sub model skipped still need coverage proof:
        // the range counts as written (world entry or not) — the write
        // itself is the coverage. Nothing is hidden without this step.
    } else {
        // Degraded fallback: keep the whole reply as a world entry so the
        // range is covered and no information is lost.
        const text = cleanModelText(raw).replace(/```[a-z]*/gi, '').trim();
        if (!text) return false;
        store.worldEntries.push({ id: newId(), text, start, end, ts });
        warn('writer output was not JSON; stored as world memory');
    }

    store.writtenUpTo = end;
    store.lastWrite = { start, end };
    saveStore();
    log(`Wrote memories for [${start}–${end}] participants=[${participants.join(', ')}]`);
    return true;
}

/**
 * Undo the most recent memory write: drop the entries it produced,
 * rewind writtenUpTo, un-hide anything past the new frontier, then
 * re-run the write. Used to recover from a degraded write (e.g. the
 * sub model's JSON failed to parse and landed in world memory raw).
 * Entries already folded into long-term memory are not restored.
 */
async function rewindLastWrite() {
    const store = getStore();
    if (!store || !store.lastWrite) return false;
    const { start } = store.lastWrite;
    store.worldEntries = store.worldEntries.filter(e => e.start !== start);
    for (const ch of Object.values(store.characters)) {
        ch.memories = ch.memories.filter(m => m.start !== start);
    }
    store.writtenUpTo = start - 1;
    if (store.appliedUpTo > store.writtenUpTo) {
        store.appliedUpTo = store.writtenUpTo;
        unmarkAllMessages();
        markAppliedMessages();
    }
    store.lastWrite = null;
    saveStore();
    log(`Rewound last write (range started at ${start}); rewriting`);
    return await maybeWriteScene(true);
}

/**
 * Decide whether to close the current scene and write its memories.
 * Auto-close when: everyone is logged out and at least 2 assistant
 * messages are unwritten, or unwritten tokens pass the threshold.
 */
async function maybeWriteScene(manual = false) {
    const s = getSettings();
    const store = getStore();
    if (!store || isWorking || store.phase === 'setup') return false;
    const end = lastAssistantIndex();
    if (end <= store.writtenUpTo) return false;
    const start = store.writtenUpTo + 1;

    lastUnwrittenEstimate = await estimateRangeTokens(store.writtenUpTo, end);
    const nobodyPresent = presentNames(store).length === 0;
    const enoughTurns = assistantCountInRange(start, end) >= 2;
    const overThreshold = lastUnwrittenEstimate >= s.sceneThresholdTokens;
    // Continuous scenes with a stable cast may never see a logout; a turn
    // limit guarantees memories still form at a steady cadence.
    const turnLimitHit = s.sceneTurnLimit > 0 && assistantCountInRange(start, end) >= s.sceneTurnLimit;
    if (!manual && !((nobodyPresent && enoughTurns) || overThreshold || turnLimitHit)) return false;

    isWorking = true;
    updateFloat();
    try {
        const ok = await writeMemoriesForRange(start, end);
        if (ok) {
            advanceApplied();
            await maybeFold();
        }
        return ok;
    } finally {
        isWorking = false;
        updateUI();
    }
}

// ─── Apply (ignore flags) ────────────────────────────────────────────────────
// Invariant: appliedUpTo never passes writtenUpTo, and always lands on a
// memory-entry boundary, so every hidden message is covered by an entry
// that will be injected.

function entryBoundaries(store) {
    const ends = new Set();
    for (const e of store.worldEntries) ends.add(e.end);
    for (const ch of Object.values(store.characters)) {
        for (const m of ch.memories) ends.add(m.end);
    }
    return [...ends].sort((a, b) => a - b);
}

function advanceApplied() {
    const s = getSettings();
    const store = getStore();
    if (!store) return;
    const { chat } = SillyTavern.getContext();
    if (!chat) return;
    const candidate = Math.min(store.writtenUpTo, chat.length - 1 - s.keepTailMessages);
    if (candidate <= store.appliedUpTo) return;
    let target = store.appliedUpTo;
    for (const end of entryBoundaries(store)) {
        if (end <= candidate && end > target) target = end;
    }
    // Ranges written before any character/world entry existed (empty
    // passages) have no entries; writtenUpTo itself is a safe boundary.
    if (target === store.appliedUpTo && candidate === store.writtenUpTo) {
        target = candidate;
    }
    if (target > store.appliedUpTo) {
        store.appliedUpTo = target;
        markAppliedMessages();
        saveStore();
        log(`Applied: history hidden up to message ${target}`);
    }
}

function markAppliedMessages() {
    const store = getStore();
    if (!store || store.appliedUpTo < 0) return;
    try {
        const { chat } = SillyTavern.getContext();
        const IGNORE = ignoreSymbol();
        for (let i = 0; i <= store.appliedUpTo && i < chat.length; i++) {
            const m = chat[i];
            if (!m || m.is_system) continue;
            if (!m.extra) m.extra = {};
            m.extra[IGNORE] = true;
        }
    } catch (e) {
        warn('markAppliedMessages error:', e);
    }
}

function markSetupMessages() {
    const store = getStore();
    const range = store?.setupHiddenRange;
    if (!store || !range) return;
    try {
        const { chat } = SillyTavern.getContext();
        const IGNORE = ignoreSymbol();
        for (let i = Math.max(0, range.start); i <= range.end && i < chat.length; i++) {
            const m = chat[i];
            if (!m || m.is_system) continue;
            if (!m.extra) m.extra = {};
            m.extra[IGNORE] = true;
        }
    } catch (e) {
        warn('markSetupMessages error:', e);
    }
}

function unmarkSetupMessages() {
    const store = getStore();
    const range = store?.setupHiddenRange;
    if (!store || !range) return;
    try {
        const { chat } = SillyTavern.getContext();
        const IGNORE = ignoreSymbol();
        for (let i = Math.max(0, range.start); i <= range.end && i < chat.length; i++) {
            const m = chat[i];
            if (m?.extra && i > store.appliedUpTo) delete m.extra[IGNORE];
        }
    } catch (e) { /* noop */ }
    store.setupHiddenRange = null;
    saveStore();
}

function unmarkAllMessages() {
    try {
        const { chat } = SillyTavern.getContext();
        const IGNORE = ignoreSymbol();
        for (const m of chat) {
            if (m?.extra && m.extra[IGNORE]) delete m.extra[IGNORE];
        }
    } catch (e) { /* noop */ }
}

/** Undo the hiding only (memories stay; originals are sent again). */
function unapplyAll() {
    const store = getStore();
    if (!store) return;
    store.appliedUpTo = -1;
    unmarkAllMessages();
    markSetupMessages();
    saveStore();
}

/**
 * The furthest index that may be ghosted in one go: the largest
 * memory-entry boundary not past writtenUpTo (never a partial entry,
 * never anything unwritten). Pure.
 */
function ghostTarget(store) {
    if (!store || store.writtenUpTo < 0) return -1;
    let target = -1;
    for (const end of entryBoundaries(store)) {
        if (end <= store.writtenUpTo && end > target) target = end;
    }
    // Ranges written with no entries at all (empty passages) are safe.
    return target >= 0 ? target : store.writtenUpTo;
}

/**
 * Ghost everything already written, ignoring the keep-tail rule —
 * the manual override for the current chat. Reversible via unapply.
 */
function ghostAllNow() {
    const store = getStore();
    if (!store) return -1;
    const target = ghostTarget(store);
    if (target <= store.appliedUpTo) return store.appliedUpTo;
    store.appliedUpTo = target;
    markAppliedMessages();
    saveStore();
    applyGhostStyles();
    return target;
}

/**
 * Visual ghosting: messages covered by memories (index <= appliedUpTo)
 * are faded in the chat UI and get a ghost marker. The messages stay
 * fully readable — only their prompt presence is gone (ignore flag).
 */
function applyGhostStyles() {
    try {
        const s = getSettings();
        const store = getStore();
        const active = !!(s.enabled && s.ghostVisuals && store && (store.appliedUpTo >= 0 || store.setupHiddenRange));
        const els = document.querySelectorAll('#chat .mes');
        els.forEach(el => {
            const id = Number(el.getAttribute('mesid'));
            const inSetup = !!(store?.setupHiddenRange && id >= store.setupHiddenRange.start && id <= store.setupHiddenRange.end);
            const on = active && Number.isInteger(id) && (id <= store.appliedUpTo || inSetup);
            el.classList.toggle('cm-ghost', on);
        });
    } catch (e) { /* DOM is best-effort */ }
}

// ─── Folding (long-term compression) ─────────────────────────────────────────

async function foldCharacter(name) {
    const s = getSettings();
    const store = getStore();
    const ch = store?.characters[name];
    if (!ch || ch.memories.length < 2) return false;
    const totalChars = ch.memories.reduce((a, m) => a + m.text.length, 0) + ch.longTerm.length;
    if (totalChars <= s.foldCharThreshold) return false;
    // Keep the 2 newest entries raw; fold the rest into longTerm.
    const keep = ch.memories.slice(-2);
    const fold = ch.memories.slice(0, -2);
    if (fold.length === 0) return false;
    const joined = (ch.longTerm ? ch.longTerm + '\n' : '') + fold.map(m => m.text).join('\n');
    const userPrompt = s.foldUserPrompt.replaceAll('{{memory_txt}}', joined);
    const out = await callSubModel(s.foldSystemPrompt, userPrompt);
    if (!out) return false;
    ch.longTerm = cleanModelText(out).replace(/```[a-z]*/gi, '').trim();
    ch.memories = keep;
    ch.updated = Date.now();
    saveStore();
    log(`Folded memories of ${name} (${fold.length} entries → long-term)`);
    return true;
}

async function foldWorld() {
    const s = getSettings();
    const store = getStore();
    if (!store || store.worldEntries.length < 2) return false;
    const totalChars = store.worldEntries.reduce((a, e) => a + e.text.length, 0) + store.worldLongTerm.length;
    if (totalChars <= s.foldCharThreshold) return false;
    const keep = store.worldEntries.slice(-2);
    const fold = store.worldEntries.slice(0, -2);
    if (fold.length === 0) return false;
    const joined = (store.worldLongTerm ? store.worldLongTerm + '\n' : '') + fold.map(e => e.text).join('\n');
    const userPrompt = s.worldFoldUserPrompt.replaceAll('{{memory_txt}}', joined);
    const out = await callSubModel(s.foldSystemPrompt, userPrompt);
    if (!out) return false;
    store.worldLongTerm = cleanModelText(out).replace(/```[a-z]*/gi, '').trim();
    store.worldEntries = keep;
    saveStore();
    log(`Folded world memory (${fold.length} entries → long-term)`);
    return true;
}

/** At most one fold per entity per cycle, to bound latency. */
async function maybeFold() {
    for (const name of characterNames(getStore() || emptyStore())) {
        await foldCharacter(name);
    }
    await foldWorld();
}

// ─── Block processing driver ─────────────────────────────────────────────────

/**
 * Scan chat messages after parsedUpTo, apply their blocks and strip the
 * block text from the messages. Runs on chat load and on new messages,
 * so blocks emitted while the extension was off are still caught.
 */
function processNewBlocks() {
    const store = getStore();
    if (!store || store.phase === 'setup') return false;
    const { chat } = SillyTavern.getContext();
    if (!chat) return false;
    let changed = false;
    for (let i = store.parsedUpTo + 1; i < chat.length; i++) {
        const m = chat[i];
        store.parsedUpTo = i;
        if (!m || m.is_user || m.is_system || !m.mes) continue;
        const blocks = parseBlocks(m.mes);
        if (blocks.length === 0) continue;
        for (const b of blocks) {
            if (applyBlock(store, b, i)) changed = true;
        }
        const stripped = stripBlocks(m.mes);
        if (stripped !== m.mes) {
            m.mes = stripped;
        }
        changed = true;
    }
    if (changed) saveStore();
    // No re-render needed: the blocks are HTML comments, invisible in the
    // chat display. Stripping matters for the prompt (tokens) and storage,
    // both handled by the save above.
    return changed;
}

// ─── Injection ───────────────────────────────────────────────────────────────

function profileOneLiner(profile) {
    if (!profile) return '';
    const line = profile.split('\n').map(x => x.trim()).find(x => x && !x.startsWith('#'));
    return line ? line.slice(0, 80) : '';
}


// ─── Dynamic prompt modules ──────────────────────────────────────────────────
// The extension owns the mechanical rules. Only the modules needed for the
// current phase/state are injected, so the preset does not need a permanent
// declaration-rule block.

function buildSetupPrompt() {
    return `[Living Cast — setup phase]
あなたは今、物語の登場人物ではなくシナリオ設計役です。物語本文はまだ始めないでください。
ユーザーの漠然とした希望を、遊べる初期設定へ具体化して提案してください。

進め方:
- まず完成案を出す。質問攻めにしない。方向が大きく変わる点だけ、最大3つまで確認する。
- 未定の細部は仮決めし、「仮決め」と分かるようにする。ユーザーの修正指示を最優先する。
- 主要キャラは2〜4人、主要な場所は3〜6か所に絞る。脇役を増やしすぎない。
- 各キャラには、年齢・立場、外見、性格、話し方、生活、主人公との初期関係、目的、守りたいもの、秘密または抱えた問題を持たせる。
- 初期関係は具体的にする。初対面なら好意・信頼・身体的距離は低く、急な接近への警戒を自然に持たせる。恋人・夫婦・仕事上の前提など、設定上すでに進んでいる関係はその前提に合わせる。
- 最初から動いている問題、疑い、約束、期限、第三者の動きを1〜3本用意する。事件は因果から生まれる形にする。
- 開始場面を1つ提案する。主人公が自然に動き出せて、主要キャラの自主性が見える場面にする。
- 提案は読みやすい日本語で、世界／主人公／キャラ／場所／進行中の糸／開始場面に分ける。
- 登録用ブロックやJSONは出さない。確定登録は拡張の「この設定で開始」ボタンが行う。
- ユーザーが修正を出したら、変更点だけでなく、影響を受ける関係・場所・開始場面も整合させる。`;
}

function buildDynamicPrompt(store) {
    if (!store) return '';
    if (store.phase === 'setup') return buildSetupPrompt();

    const names = characterNames(store);
    const present = presentNames(store);
    const locNames = locationNames(store);
    const ripeThreads = (store.threads || []).filter(x => x.status === 'active' && x.heat >= 70);
    const parts = [];

    parts.push(`[Living Cast — stage declarations]
Maintain the stage with small HTML-comment blocks inside each reply. Emit a block only when its event happens, except "here", which goes at the start of EVERY reply.
- Character enters: <!-- livingcast: login Name -->
- Character leaves: <!-- livingcast: logout Name -->
- Current place, every reply: <!-- livingcast: here Place Name -->
- Real name revealed for a placeholder character: <!-- livingcast: rename Old Name -> New Name -->
- A lasting boundary is explicitly established: <!-- livingcast: boundary Name | boundary text -->
- A relationship milestone is established: <!-- livingcast: milestone Name | milestone text -->
Use exact registered names. A day change, time skip, or move ends the scene: in the first reply of the new scene, log out everyone absent and log in everyone newly present. Do not narrate or mention these blocks.`);

    if (!store.worldSetting) {
        parts.push(`[World registration]
The world concept is not registered yet. When the premise is clear, emit it once, keeping it to the concept and initial setup only:
<!-- livingcast world start
...world concept in Japanese markdown...
livingcast world end -->`);
    }

    if (names.length === 0 || present.length === 0) {
        parts.push(`[Character registration]
When a named character first actually appears and participates, emit their profile before their first lines. This also logs them in. Write the profile in Japanese markdown with: full name and called name, age and position, appearance, personality, speech, life and background, relationship to {{user}}, current goal, what they protect, boundary or inner conflict, and secret/problem. The Name line contains only the name normally used in chat.
<!-- livingcast character start
Name: Character Name
...profile...
livingcast character end -->
Never recreate a profile for a registered character. If a lasting change is revealed, emit the full updated profile again.`);
    } else {
        parts.push(`[Character registration — compact]
If a genuinely new named character first participates, emit a profile block before their first lines: <!-- livingcast character start / Name: called name / Japanese profile covering age, position, appearance, personality, speech, life, relationship to {{user}}, goal, protected thing, boundary/conflict, secret/problem / livingcast character end -->. Never recreate a registered character.`);
    }

    if (locNames.length === 0) {
        parts.push(`[Location registration]
When the scene place is first established, create it before the here block. Detail means layout, atmosphere, who is usually there, and what it is used for.
<!-- livingcast location start
Name: Place Name
...place detail in Japanese markdown...
livingcast location end -->`);
    } else {
        parts.push(`[Location registration — compact]
For "here", copy the place name exactly from the Locations list. Only when the scene is somewhere genuinely unregistered, first emit a location block (Name line plus Japanese detail), then the here block.`);
    }

    parts.push(`[Knowledge, relationship state, and autonomy]
- A character knows only what they personally witnessed, were told, or what is in their own memory. What they do not know matters as much as what they know.
- The relationship state in <living_cast> is accumulated history, not a mood reset. Let familiarity, trust, affection, desire, wariness, and accepted physical distance shape the reaction together with personality and situation: place, witnesses, work or family position, risk of discovery, fatigue, and how {{user}} behaved.
- Desire does not erase a boundary. A character may be attracted and still refuse, hesitate, set a condition, deflect with humor, propose another way to close the distance, or stop for self-preservation, guilt, or calculation. Refusal must still move the scene: give the reason in character and leave a next thread or alternative. Do not make refusal a dead end, and do not punish forward progress by resetting the relationship.
- A stranger or lightly acquainted character does not suddenly accept intimate escalation merely because the scene is erotic in tone, unless the established premise says that relationship already exists. Conversely, once intimacy or a boundary is established, do not renegotiate it from zero every time; only present circumstances can make them say "not now".
- If {{user}} pushes after a clear refusal, wariness and consequences rise. If {{user}} respects it, trust can grow. Acceptance should come from the character's own desire, trust, or decision, not passive compliance.
- Characters have their own wants, protected things, problems, and next moves. When the scene allows, let them initiate, invite, probe, refuse, leave, contact someone, or solve part of a problem themselves instead of only reacting or handing the problem back. Do not force an agenda beat into every reply.
- Do not end every reply by asking {{user}} to choose between two actions. End in dialogue or action unless a real branch point needs a question.`);

    if (ripeThreads.length) {
        parts.push(`[Living world — ripe thread]
One causal thread is ripe. Let it surface only through a natural trace when the scene timing fits: a message, a visit, evidence, a changed plan, a deadline, or someone acting on what they know. Surface at most one thread, do not invent a random incident, and do not force it into an intimate or unrelated beat if a scene transition is the natural place. Suspicion and risk accumulate; a good excuse cools the moment but does not reset the baseline.`);
    }

    return parts.join('\n\n');
}

function ripeThread(store) {
    return (store?.threads || [])
        .filter(x => x.status === 'active' && x.heat >= 70)
        .sort((a, b) => b.heat - a.heat)[0] || null;
}

/**
 * Assemble the <living_cast> block. Pure given a token estimator.
 * Sections: world (setting + applied world memory), on-stage characters
 * (profile always; memories only for entries covering hidden history),
 * and the roster (always, so the main model can self-correct presence).
 */
async function assembleBlock(store, budgetTokens) {
    if (!store) return '';
    const sections = [];

    // Roster — always present, cheap, and the model's presence reference.
    const names = characterNames(store);
    if (names.length) {
        const roster = names.map(n => {
            const ch = store.characters[n];
            const one = profileOneLiner(ch.profile);
            return `- ${n} — ${ch.present ? 'ON STAGE' : 'off stage'}${one ? ` — ${one}` : ''}`;
        }).join('\n');
        sections.push({ key: 'roster', text: `## Cast roster\n${roster}`, priority: 0 });
    }

    // World setting from blocks — static reference, always included.
    if (store.worldSetting) {
        sections.push({ key: 'worldSetting', text: `## World\n${store.worldSetting}`, priority: 1 });
    }

    // Locations: the full list is cheap (one line each, always in);
    // only the CURRENT location's detail is injected in full, so the
    // location data in the prompt stays bounded no matter how many
    // places the story visits.
    const locNames = locationNames(store);
    if (locNames.length) {
        const list = locNames.map(n => {
            const loc = store.locations[n];
            const one = profileOneLiner(loc.detail);
            const marker = n === store.currentLocation ? '📍 ' : '';
            return `- ${marker}${n}${one ? ` — ${one}` : ''}`;
        }).join('\n');
        sections.push({ key: 'locations', text: `## Locations\n${list}`, priority: 1 });
        const cur = store.currentLocation ? store.locations[store.currentLocation] : null;
        if (cur && cur.detail) {
            sections.push({ key: 'currentLocation', text: `## Current location: ${store.currentLocation}\n${cur.detail}`, priority: 1 });
        }
    }

    // World memory covering hidden history only.
    const worldMem = [];
    if (store.worldLongTerm) worldMem.push(store.worldLongTerm);
    for (const e of store.worldEntries) {
        if (e.end <= store.appliedUpTo) worldMem.push(e.text);
    }
    if (worldMem.length) {
        sections.push({ key: 'worldMemory', text: `## World memory (events so far)\n${worldMem.join('\n')}`, priority: 2 });
    }

    const ripe = ripeThread(store);
    if (ripe) {
        sections.push({
            key: 'ripeThread',
            text: `## Ripe living-world thread\n- ${ripe.title}${ripe.owner ? `（${ripe.owner}）` : ''}: ${ripe.detail || ''}${ripe.nextTrigger ? `\n  次に表へ出る条件: ${ripe.nextTrigger}` : ''}`,
            priority: 1,
        });
    }
    const activeThreads = (store.threads || []).filter(x => x.status === 'active' && x !== ripe);
    if (activeThreads.length) {
        sections.push({
            key: 'threads',
            text: `## Living-world threads\n${activeThreads.map(x => `- ${x.title}${x.owner ? `（${x.owner}）` : ''}: ${x.detail || ''}`).join('\n')}`,
            priority: 2,
        });
    }

    // On-stage characters: profile + relationship state + their own memories.
    for (const name of presentNames(store)) {
        const ch = store.characters[name];
        const parts = [`### ${name}`];
        if (ch.profile) parts.push(ch.profile);
        parts.push(`Relationship and agenda:\n${relationshipStateText(name, ch)}`);
        const mems = [];
        if (ch.longTerm) mems.push(ch.longTerm);
        for (const m of ch.memories) {
            if (m.end <= store.appliedUpTo) mems.push(m.text);
        }
        if (mems.length) parts.push(`What ${name} remembers:\n${mems.join('\n')}`);
        sections.push({ key: `char:${name}`, text: parts.join('\n'), priority: 3 });
    }

    // Off-stage characters keep only long-term memory in the prompt when
    // budget allows — they are not acting now, but their past still colors
    // the world. (Their recent memories return when they log back in.)
    for (const name of names) {
        const ch = store.characters[name];
        if (ch.present) continue;
        if (!ch.longTerm) continue;
        sections.push({ key: `offstage:${name}`, text: `### ${name} (off stage)\n${ch.longTerm}`, priority: 4 });
    }

    if (sections.length === 0) return '';

    sections.sort((a, b) => a.priority - b.priority);
    const header = '<living_cast>\n[Maintained records. Each character knows ONLY what is in their own memory below — never let a character act on events they did not witness. Relationship state and agendas are accumulated facts for how each character should react and initiate.]';
    let out = header;
    let used = await estimateTextTokens(header);
    for (const sec of sections) {
        const t = await estimateTextTokens(sec.text);
        if (sec.priority <= 1) {
            // Roster and world setting are structural: always include.
            out += `\n\n${sec.text}`;
            used += t;
            continue;
        }
        if (used + t > budgetTokens && out !== header) {
            // Try a truncated version for character sections before skipping.
            if (sec.key.startsWith('char:') && used < budgetTokens) {
                const room = Math.max(0, (budgetTokens - used) * 2); // ~2 chars/token
                if (room > 200) out += `\n\n${sec.text.slice(0, room)}`;
            }
            continue;
        }
        out += `\n\n${sec.text}`;
        used += t;
    }
    if (out === header) return '';
    return out + '\n</living_cast>';
}

let lastGen = { at: 0, included: false, type: '' };
let lastInjected = { at: 0, text: '' };
let lastRegisteredBlock = null; // last text pushed via setExtensionPrompt

/**
 * Extension-prompt injection mode: register the assembled block with
 * ST's prompt system so it appears in the prompt preview / raw prompt.
 * Registrations are wiped by ST on every chat switch (clearChat), so
 * this is re-run after chat changes, store updates and UI refreshes;
 * the change guard keeps it to one call per actual content change.
 */
async function buildInjection(store, budgetTokens) {
    const s = getSettings();
    const rules = s.dynamicPrompts ? buildDynamicPrompt(store) : '';
    const data = store.phase === 'setup' ? '' : await assembleBlock(store, budgetTokens);
    const combined = [data, rules].filter(Boolean).join('\n\n');
    return { data, rules, combined };
}

async function refreshExtensionPrompt() {
    try {
        const ctx = SillyTavern.getContext();
        if (typeof ctx.setExtensionPrompt !== 'function') return;
        const s = getSettings();
        // extension_prompt_types.IN_PROMPT = 0, extension_prompt_roles.SYSTEM = 0
        if (!s.enabled || s.injectionMethod !== 'extension') {
            if (lastRegisteredBlock !== '' && lastRegisteredBlock !== null) {
                ctx.setExtensionPrompt('living_cast', '', 0, 0, false, 0);
                lastRegisteredBlock = '';
            }
            return;
        }
        const store = getStore();
        if (!store) return;
        const { combined: block } = await buildInjection(store, s.memoryBudgetTokens + 800);
        if (block === lastRegisteredBlock) return;
        ctx.setExtensionPrompt('living_cast', block, 0, 0, false, 0);
        lastRegisteredBlock = block;
        if (block) {
            lastInjected = { at: Date.now(), text: block };
            lastGen = { at: Date.now(), included: true, type: 'extension' };
            estimateTextTokens(block).then(v => { lastInjectedTokens = v; }).catch(() => {});
        }
    } catch (e) {
        warn('refreshExtensionPrompt error:', e);
    }
}

globalThis.livingCastInterceptor = async function (chatArray, _contextSize, _abort, type) {
    try {
        lastGen = { at: Date.now(), included: false, type: String(type || '') };
        const s = getSettings();
        if (!s.enabled) return;
        if (type === 'quiet' || type === 'impersonate') return;
        const store = getStore();
        if (!store) return;
        // One-shot GM instruction armed from the consult window: rides
        // on this generation only, appended at the very end of the
        // prompt, and never becomes a chat message.
        if (store.pendingInstruction && store.phase !== 'setup') {
            const text = store.pendingInstruction;
            store.pendingInstruction = '';
            saveStore();
            chatArray.push({
                name: 'GM instruction',
                is_user: false,
                is_system: true,
                send_date: Date.now(),
                mes: `[GM instruction — applies to this reply only]\n${text}`,
                extra: { type: 'narrator' },
            });
            setTimeout(updateUI, 50);
        }
        if (s.injectionMethod === 'extension') {
            // The block rides as a registered extension prompt instead.
            lastGen.included = !!lastRegisteredBlock;
            return;
        }
        const { data, rules, combined } = await buildInjection(store, s.memoryBudgetTokens + 800);
        if (!combined) return;
        lastInjected = { at: Date.now(), text: combined };
        estimateTextTokens(combined).then(v => { lastInjectedTokens = v; }).catch(() => {});
        if (data) {
            chatArray.splice(0, 0, {
                name: 'Living Cast',
                is_user: false,
                is_system: false,
                send_date: Date.now(),
                mes: data,
                extra: { type: 'narrator' },
            });
        }
        if (rules) {
            chatArray.push({
                name: 'Living Cast rules',
                is_user: false,
                is_system: true,
                send_date: Date.now(),
                mes: rules,
                extra: { type: 'narrator' },
            });
        }
        lastGen.included = true;
        setTimeout(updateUI, 50);
    } catch (e) {
        warn('interceptor error:', e);
    }
};

// ─── Background cycle + events ───────────────────────────────────────────────

async function backgroundCycle() {
    const s = getSettings();
    if (!s.enabled) { updateUI(); return; }
    try {
        processNewBlocks();
        await maybeWriteScene(false);
        await estimateChatTokens();
    } catch (e) {
        warn('background cycle error:', e);
    }
    updateUI();
}

function clampStoreToChat() {
    const store = getStore();
    const { chat } = SillyTavern.getContext();
    if (!store || !chat) return;
    const maxIdx = chat.length - 1;
    let changed = false;
    for (const k of ['parsedUpTo', 'writtenUpTo', 'appliedUpTo']) {
        if (store[k] > maxIdx) { store[k] = maxIdx; changed = true; }
    }
    store.presence = store.presence.filter(p => p.index <= maxIdx);
    for (const ch of Object.values(store.characters)) {
        const before = ch.memories.length;
        ch.memories = ch.memories.filter(m => m.start <= maxIdx);
        if (ch.memories.length !== before) changed = true;
    }
    const wb = store.worldEntries.length;
    store.worldEntries = store.worldEntries.filter(e => e.start <= maxIdx);
    if (store.worldEntries.length !== wb) changed = true;
    for (const key of ['setupRange', 'setupHiddenRange']) {
        const range = store[key];
        if (range && range.start > maxIdx) { store[key] = null; changed = true; }
        else if (range && range.end > maxIdx) { range.end = maxIdx; changed = true; }
    }
    recomputePresence(store);
    if (changed) saveStore();
}

function onMessageReceived() {
    setTimeout(() => { backgroundCycle(); }, 350);
}

function onChatChanged() {
    setTimeout(async () => {
        lastInjected = { at: 0, text: '' };
        lastInjectedTokens = -1;
        lastRegisteredBlock = null; // ST wiped extension_prompts with the chat
        consultDraft = null; // a draft distilled in another chat must not leak over
        clampStoreToChat();
        processNewBlocks();
        markAppliedMessages(); // ignore flags don't survive a reload — re-assert
        markSetupMessages();
        await estimateChatTokens();
        updateUI();
    }, 150);
}

async function clearAllData() {
    const ctx = SillyTavern.getContext();
    if (!ctx.chatMetadata) return;
    unmarkAllMessages();
    ctx.chatMetadata[MODULE] = emptyStore();
    saveStore();
    try { await ctx.saveChat(); } catch (e) { /* noop */ }
    updateUI();
    toastr.success('Living Cast のデータを全て消去しました', 'Living Cast');
}


// ─── Initial setup phase ─────────────────────────────────────────────────────

let setupBusy = false;

function currentCardKey() {
    try {
        const ctx = SillyTavern.getContext();
        return String(ctx.characterId ?? ctx.name2 ?? '');
    } catch (e) { return ''; }
}

function storeHasStoryData(store) {
    return !!(store && (characterNames(store).length || store.worldSetting || locationNames(store).length || (store.threads || []).length));
}

function isFreshSetupCandidate(store) {
    if (!store || store.phase !== 'undecided' || storeHasStoryData(store)) return false;
    try {
        const { chat } = SillyTavern.getContext();
        return Array.isArray(chat) && chat.length <= 2;
    } catch (e) { return false; }
}

function startSetup() {
    const store = getStore();
    if (!store) return false;
    if (storeHasStoryData(store)) {
        toastr.warning('すでにキャラや世界設定が登録されているため、初回セットアップは開始できません', 'Living Cast');
        return false;
    }
    store.phase = 'setup';
    store.setupStartedAt = Date.now();
    store.setupRange = { start: 0, end: -1 };
    store.setupDraft = null;
    saveStore();
    updateUI();
    toastr.info('設定フェーズに入りました。作りたい話をざっくり送ってください', 'Living Cast');
    return true;
}

function skipSetup(neverForCard = false) {
    const store = getStore();
    if (!store) return;
    store.phase = 'skipped';
    store.setupDraft = null;
    if (neverForCard) {
        const s = getSettings();
        if (!Array.isArray(s.setupNeverCards)) s.setupNeverCards = [];
        const key = currentCardKey();
        if (key && !s.setupNeverCards.includes(key)) s.setupNeverCards.push(key);
        saveSettings();
    }
    saveStore();
    updateUI();
}

function cancelSetup() {
    const store = getStore();
    if (!store) return;
    store.phase = 'skipped';
    store.setupDraft = null;
    saveStore();
    updateUI();
    toastr.info('設定フェーズを終了しました', 'Living Cast');
}

function setupTranscript(store) {
    const { chat, name1, name2 } = SillyTavern.getContext();
    const start = Math.max(0, store.setupRange?.start || 0);
    const parts = [];
    for (let i = start; i < chat.length; i++) {
        const m = chat[i];
        if (!m || m.is_system || !m.mes || !m.mes.trim()) continue;
        parts.push(`${m.name || (m.is_user ? name1 : name2)}: ${m.mes.trim()}`);
    }
    let text = parts.join('\n\n');
    const MAX = 36000;
    if (text.length > MAX) text = text.slice(text.length - MAX);
    return text;
}

function sanitizeStringArray(value, limit = 8) {
    if (!Array.isArray(value)) return [];
    return value.map(x => String(x || '').trim()).filter(Boolean).slice(0, limit);
}

function sanitizeSetupDraft(obj) {
    if (!obj || typeof obj !== 'object') return null;
    const characters = (Array.isArray(obj.characters) ? obj.characters : [])
        .filter(x => x && String(x.name || '').trim())
        .slice(0, 6)
        .map(x => {
            const ch = {
                profile: String(x.profile || '').trim().slice(0, 6000),
                memories: [], longTerm: '',
                present: !!x.present,
                state: { ...defaultCharacterState(), ...(x.state && typeof x.state === 'object' ? x.state : {}) },
                agenda: { ...defaultAgenda(), ...(x.agenda && typeof x.agenda === 'object' ? x.agenda : {}) },
                boundaries: sanitizeStringArray(x.boundaries),
                milestones: sanitizeStringArray(x.milestones),
                created: Date.now(), updated: Date.now(),
            };
            ensureCharacterShape(ch);
            return { name: String(x.name).trim(), ...ch };
        });
    const locations = (Array.isArray(obj.locations) ? obj.locations : [])
        .filter(x => x && String(x.name || '').trim())
        .slice(0, 10)
        .map(x => ({ name: String(x.name).trim(), detail: String(x.detail || '').trim().slice(0, 3000) }));
    const threads = (Array.isArray(obj.threads) ? obj.threads : [])
        .map(sanitizeThread).filter(Boolean).slice(0, 6);
    const draft = {
        worldSetting: String(obj.worldSetting || '').trim().slice(0, 6000),
        currentLocation: String(obj.currentLocation || '').trim(),
        openingScene: String(obj.openingScene || '').trim().slice(0, 3000),
        characters, locations, threads,
        createdAt: Date.now(),
    };
    if (!draft.worldSetting && characters.length === 0 && locations.length === 0) return null;
    if (!draft.currentLocation && locations.length) draft.currentLocation = locations[0].name;
    return draft;
}

function parseSetupDraft(raw) {
    if (!raw) return null;
    const text = cleanModelText(raw).replace(/```(?:json)?/gi, '');
    const candidates = extractJsonCandidates(text);
    for (let i = candidates.length - 1; i >= 0; i--) {
        for (const variant of [candidates[i], repairJsonStrings(candidates[i])]) {
            try {
                const draft = sanitizeSetupDraft(JSON.parse(variant));
                if (draft) return draft;
            } catch { /* try next */ }
        }
    }
    return null;
}

async function callSetupExtractor(systemPrompt, userPrompt) {
    const s = getSettings();
    // Setup should work before the user configures a memory sub-model:
    // an unselected profile falls back to the main connection here only.
    if (s.connectionSource === 'profile' && !s.profileId) {
        const ctx = SillyTavern.getContext();
        if (typeof ctx.generateRaw !== 'function') throw new Error('generateRaw is not available');
        const res = await ctx.generateRaw({ prompt: userPrompt, systemPrompt, responseLength: 6000 });
        return extractText(res);
    }
    return callSubModel(systemPrompt, userPrompt);
}

async function extractSetupDraft() {
    const store = getStore();
    if (!store || store.phase !== 'setup' || setupBusy) return false;
    const transcript = setupTranscript(store);
    const userTurns = (SillyTavern.getContext().chat || []).filter(m => m?.is_user && m.mes?.trim()).length;
    if (!transcript || userTurns === 0) {
        toastr.warning('先に作りたい話をざっくり送ってください', 'Living Cast');
        return false;
    }
    setupBusy = true;
    updateUI();
    try {
        const systemPrompt = 'You convert a roleplay setup conversation into strict JSON registration data. Output ONLY the JSON object. No preamble, no commentary, no code fences.';
        const userPrompt = `<setup_conversation>
${transcript}
</setup_conversation>

Convert the FINAL agreed setup into JSON with exactly this shape:
{"worldSetting":"...","currentLocation":"...","openingScene":"...","characters":[{"name":"called name","profile":"Japanese markdown profile","present":true,"state":{"familiarity":0,"trust":0,"affection":0,"desire":0,"wariness":0,"intimacy":0,"stage":"...","stance":"...","boundary":"...","evidence":"..."},"agenda":{"want":"...","protect":"...","nextMove":"...","problem":"..."},"boundaries":["..."],"milestones":["..."]}],"locations":[{"name":"...","detail":"Japanese markdown detail"}],"threads":[{"title":"...","owner":"...","detail":"...","heat":0,"nextTrigger":"...","status":"active"}]}

Rules:
- Use the latest corrected version when the conversation revised an earlier proposal.
- Fill reasonable details that the proposal established; do not invent a different story.
- 2-4 main characters and 3-6 locations unless the user explicitly asked otherwise.
- Character name is only the name normally used in chat. Profile includes age/position, appearance, personality, speech, life/background, relationship to the player, goal, protected thing, boundary/conflict, and secret/problem.
- State numbers are 0-100. For a first meeting, familiarity/trust/affection/intimacy stay low and wariness is normally 45-70. For an established lover/spouse/premise relationship, set the numbers to that premise instead. Desire may differ from affection and intimacy.
- present=true only for characters in the opening scene.
- Threads are causal living-world threads already in motion, heat 0-100. Do not add random incidents.
- openingScene is a concrete instruction for the first story reply, in Japanese.`;
        const raw = await callSetupExtractor(systemPrompt, userPrompt);
        const draft = parseSetupDraft(raw);
        if (!draft) {
            toastr.error(`設定データを作れませんでした${lastWriterError ? `: ${lastWriterError}` : ''}`, 'Living Cast');
            return false;
        }
        store.setupDraft = draft;
        saveStore();
        openSheet('ops');
        toastr.success('設定案を登録データにしました。内容を確認してください', 'Living Cast');
        return true;
    } catch (e) {
        warn('setup extraction failed:', e);
        toastr.error(`設定データ作成エラー: ${e?.message || e}`, 'Living Cast');
        return false;
    } finally {
        setupBusy = false;
        updateUI();
    }
}

function applySetupDraft() {
    const store = getStore();
    const draft = store?.setupDraft;
    if (!store || !draft) return false;
    const { chat } = SillyTavern.getContext();
    const end = Math.max(0, (chat?.length || 1) - 1);

    if (draft.worldSetting) store.worldSetting = draft.worldSetting;
    for (const loc of draft.locations || []) {
        const target = getLocation(store, loc.name);
        target.detail = loc.detail || target.detail;
        target.updated = Date.now();
    }
    if (draft.currentLocation) {
        store.currentLocation = matchLocationName(store, draft.currentLocation, true) || draft.currentLocation;
        getLocation(store, store.currentLocation);
    }
    for (const item of draft.characters || []) {
        const ch = getCharacter(store, item.name);
        ch.profile = item.profile || ch.profile;
        ch.present = !!item.present;
        ch.state = item.state;
        ch.agenda = item.agenda;
        ch.boundaries = item.boundaries || [];
        ch.milestones = item.milestones || [];
        ensureCharacterShape(ch);
        ch.updated = Date.now();
        if (ch.present) store.presence.push({ index: end, name: item.name, action: 'login' });
    }
    store.threads = (draft.threads || []).map(sanitizeThread).filter(Boolean);
    store.openingScene = draft.openingScene || '';
    store.phase = 'active';
    store.setupRange = { start: Math.max(0, store.setupRange?.start || 0), end };
    store.setupHiddenRange = { ...store.setupRange };
    store.setupDraft = null;
    store.parsedUpTo = Math.max(store.parsedUpTo, end);
    store.writtenUpTo = Math.max(store.writtenUpTo, end);
    store.appliedUpTo = Math.max(store.appliedUpTo, end);
    if (store.openingScene) {
        store.pendingInstruction = `Begin the story now with this opening scene. Do not explain the setup. Declare the current place and any entering characters with Living Cast blocks.\n${store.openingScene}`;
    }
    markSetupMessages();
    saveStore();
    try { SillyTavern.getContext().saveChat(); } catch (e) { /* noop */ }
    const input = document.getElementById('send_textarea');
    if (input && !input.value.trim()) {
        input.value = '（開始）';
        input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    updateUI();
    try {
        if (cmPopupInstance && typeof cmPopupInstance.complete === 'function') cmPopupInstance.complete(1);
        else if (cmPopupInstance && typeof cmPopupInstance.close === 'function') cmPopupInstance.close();
    } catch (e) { /* user can close the sheet manually */ }
    toastr.success('設定を登録しました。送信すると開始場面が始まります', 'Living Cast');
    return true;
}

function renderSetupBanner() {
    if (typeof document === 'undefined') return;
    const s = getSettings();
    const store = getStore();
    let el = document.getElementById('cm-setup-banner');
    const neverCards = Array.isArray(s.setupNeverCards) ? s.setupNeverCards : [];
    const shouldAsk = !!(s.enabled && store && s.setupPromptMode !== 'never'
        && (s.setupPromptMode === 'always' || !neverCards.includes(currentCardKey())) && isFreshSetupCandidate(store));
    const inSetup = !!(s.enabled && store?.phase === 'setup');
    if (!shouldAsk && !inSetup) {
        if (el) el.remove();
        return;
    }
    if (!el) {
        el = document.createElement('div');
        el.id = 'cm-setup-banner';
        document.body.appendChild(el);
        el.addEventListener('click', async (e) => {
            const btn = e.target.closest('[data-setup-act]');
            if (!btn) return;
            const act = btn.dataset.setupAct;
            if (act === 'start') startSetup();
            else if (act === 'skip') skipSetup(false);
            else if (act === 'never') skipSetup(true);
            else if (act === 'finish') await extractSetupDraft();
            else if (act === 'cancel') cancelSetup();
        });
    }
    const signature = inSetup ? `setup:${setupBusy ? 'busy' : 'ready'}` : 'ask';
    if (el.dataset.signature === signature) return;
    el.dataset.signature = signature;
    if (inSetup) {
        el.innerHTML = `
            <div class="cm-setup-text"><b>設定フェーズ中</b><span>提案を修正したら開始できます</span></div>
            <div class="cm-setup-btns">
                <button type="button" class="cm-setup-primary" data-setup-act="finish" ${setupBusy ? 'disabled' : ''}>${setupBusy ? '作成中…' : 'この設定で開始'}</button>
                <button type="button" data-setup-act="cancel">中止</button>
            </div>`;
    } else {
        el.innerHTML = `
            <div class="cm-setup-text"><b>設定フェーズに入りますか？</b><span>漠然とした案からキャラ・場所・初期関係を作ります</span></div>
            <div class="cm-setup-btns">
                <button type="button" class="cm-setup-primary" data-setup-act="start">設定を始める</button>
                <button type="button" data-setup-act="skip">通常開始</button>
                <button type="button" data-setup-act="never">このカードでは聞かない</button>
            </div>`;
    }
}

// ─── UI: floating button + sheet ─────────────────────────────────────────────


let cmSheetEl = null;
let cmPopupOpen = false;
let cmPopupInstance = null;
let cmTab = 'cast';           // 'cast' | 'world' | 'ops'
let cmSelectedChar = null;    // character name open in detail view
let cmSelectedLoc = null;     // location name open in detail view

function buildFabAndSheet() {
    buildSheetContent();
    buildFloatButton();
    buildLocChip();
    buildConsultButton();
    buildConsultPanel();
}

// The button float and the location float are separate elements, each
// with its own saved position, so they can be dragged independently.
// Position is anchored from the top with viewport units, never
// bottom/right: ST sets perspective/transform on <html>, making it
// the containing block for fixed elements; on the phone layout that
// block collapses and bottom-anchored elements render above the
// screen. Default spots are the top-left of the chat area.
function floatBaseStyle() {
    return 'position:fixed;z-index:2147483000;display:block;'
        + 'touch-action:none;user-select:none;-webkit-user-select:none;';
}

function buildFloatButton() {
    if (document.getElementById('cm-float')) return;
    const el = document.createElement('div');
    el.id = 'cm-float';
    el.title = 'Living Cast';
    el.style.cssText = floatBaseStyle();
    el.innerHTML = `
        <button class="cm-fab" type="button" title="Living Cast を開く">
            <span class="cm-fab-face">🎭</span>
            <span class="cm-fab-spinner" hidden></span>
            <span class="cm-fab-badge" hidden>0</span>
        </button>`;
    document.body.appendChild(el);
    applyFloatPosition(el, 'iconLeft', 'iconTop', 10, 54);
    bindFloatDrag(el, 'iconLeft', 'iconTop', () => openSheet());
}

function buildLocChip() {
    if (document.getElementById('cm-loc-float')) return;
    const el = document.createElement('div');
    el.id = 'cm-loc-float';
    el.style.cssText = floatBaseStyle();
    el.innerHTML = `
        <div class="cm-loc-chip" title="現在地（タップでワールドを開く）">
            <span class="cm-pin">📍</span>
            <span class="cm-loc-name">現在地未設定</span>
        </div>`;
    document.body.appendChild(el);
    applyFloatPosition(el, 'locIconLeft', 'locIconTop', 70, 65);
    bindFloatDrag(el, 'locIconLeft', 'locIconTop', () => {
        const store = getStore();
        if (store && store.currentLocation) cmSelectedLoc = store.currentLocation;
        openSheet('world');
    });
}

function applyFloatPosition(el, keyL, keyT, defL, defT) {
    if (!el) return;
    const s = getSettings();
    if (Number.isFinite(s[keyL]) && Number.isFinite(s[keyT])) {
        const w = el.offsetWidth || 60;
        const ok = s[keyL] > -w + 16 && s[keyL] < window.innerWidth - 16
            && s[keyT] >= 0 && s[keyT] < window.innerHeight - 16;
        if (ok) {
            el.style.left = `${s[keyL]}px`;
            el.style.top = `${s[keyT]}px`;
            el.style.right = 'auto';
            el.style.bottom = 'auto';
            return;
        }
        delete s[keyL];
        delete s[keyT];
        saveSettings();
    }
    el.style.left = `${defL}px`;
    el.style.top = `${defT}px`;
    el.style.right = 'auto';
    el.style.bottom = 'auto';
}

function bindFloatDrag(el, keyL, keyT, onTap) {
    let startX = 0, startY = 0, origLeft = 0, origTop = 0, dragging = false, moved = false, captured = false;
    el.addEventListener('pointerdown', (e) => {
        const rect = el.getBoundingClientRect();
        startX = e.clientX; startY = e.clientY;
        origLeft = rect.left; origTop = rect.top;
        dragging = true; moved = false; captured = false;
    });
    el.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const dx = e.clientX - startX, dy = e.clientY - startY;
        if (Math.abs(dx) + Math.abs(dy) > 6) moved = true;
        if (!moved) return;
        if (!captured) {
            try { el.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
            captured = true;
        }
        e.preventDefault();
        const w = el.offsetWidth, h = el.offsetHeight;
        const left = Math.min(Math.max(0, origLeft + dx), window.innerWidth - Math.min(w, window.innerWidth));
        const top = Math.min(Math.max(0, origTop + dy), window.innerHeight - 30);
        el.style.left = `${left}px`;
        el.style.top = `${top}px`;
        el.style.right = 'auto';
        el.style.bottom = 'auto';
    });
    el.addEventListener('pointerup', () => {
        if (!dragging) return;
        dragging = false;
        if (moved) {
            const rect = el.getBoundingClientRect();
            const s = getSettings();
            s[keyL] = Math.round(Math.min(Math.max(0, rect.left), window.innerWidth - 40));
            s[keyT] = Math.round(Math.min(Math.max(0, rect.top), window.innerHeight - 30));
            saveSettings();
            return;
        }
        onTap();
    });
}

// ─── Consult window (OOC side chat with the main model) ─────────────────────
// A small overlay window, separate from the story chat: the player can
// discuss the story's direction with the main model, have it fix Cast
// Memory data by emitting declaration blocks, and arm a reply as a
// one-shot GM instruction for the next main generation. Nothing here
// ever becomes a story message.

const CONSULT_SYSTEM_PROMPT = `[Living Cast — consultation mode]
You are the same model that writes the main story, now talking out of character with the player in a side window. The story itself is NOT advancing here. A snapshot of the current story state (the cast memory block and the recent messages) follows in the next system message; treat it as ground truth about the story so far.

Rules:
- Reply in Japanese, in a relaxed out-of-character tone. Be concise and concrete.
- When the player asks for a story directive (what should happen next, how a character should act), state it as one clear, self-contained instruction that could be handed to the story as-is.
- When the player asks you to register or fix Living Cast data (a character that was never added, a wrong current location, someone who should be on/off stage, a rename), output the declaration blocks below — exactly in these formats — in addition to a short confirmation in prose. The extension applies the blocks immediately. Never output blocks unless the player asked for a data change.
  - Enter stage: <!-- livingcast: login NAME -->
  - Leave stage: <!-- livingcast: logout NAME -->
  - Character profile: <!-- livingcast character start
    Name: NAME
    (profile in markdown: who they are, appearance, personality, relationship to the player character)
    livingcast character end -->
  - Location: <!-- livingcast location start
    Name: NAME
    (what the place is like)
    livingcast location end -->
  - Set current location: <!-- livingcast: here NAME -->
  - Rename: <!-- livingcast: rename OLD -> NEW -->
  - Boundary: <!-- livingcast: boundary NAME | boundary text -->
  - Milestone: <!-- livingcast: milestone NAME | milestone text -->
  - World setting (concept / premise only, never place details): <!-- livingcast world start
    (text)
    livingcast world end -->
- Write character profiles and location details from the story context provided. Use registered names exactly as they appear in the roster.
- Do not write story prose or roleplay replies here; that belongs to the main chat.`;

const CONSULT_DISTILL_PROMPT = `[Living Cast — instruction distillation]
Read the consultation between the player and the GM below (a story-state snapshot may follow) and write ONE self-contained GM instruction for the next reply of the main story.

Rules:
- Include only what the story model needs: what should happen next, how each involved character should act and feel, facts decided during the consultation, and constraints (what must NOT happen).
- Reflect the final consensus, including corrections made along the way. Drop options that were considered and rejected.
- Write direct instructions to the story model, in Japanese, compactly (short paragraphs or bullets).
- Never mention the consultation, this window, or that anything was summarized. No preamble — output only the instruction text.`;

let consultBusy = false;
let consultMinimized = false;
let consultDraft = null;     // distilled instruction awaiting confirmation
let draftShownText = null;   // draft text currently rendered in the editor

function buildConsultButton() {
    if (document.getElementById('cm-consult-float')) return;
    const el = document.createElement('div');
    el.id = 'cm-consult-float';
    el.style.cssText = floatBaseStyle();
    el.innerHTML = `
        <button class="cm-fab cm-fab-sub" type="button" title="相談窓を開く">
            <span class="cm-fab-face">💬</span>
            <span class="cm-fab-badge cm-cb-badge" hidden>📌</span>
        </button>`;
    document.body.appendChild(el);
    applyFloatPosition(el, 'consultBtnLeft', 'consultBtnTop', 10, 116);
    bindFloatDrag(el, 'consultBtnLeft', 'consultBtnTop', () => toggleConsultPanel());
}

function buildConsultPanel() {
    if (document.getElementById('cm-consult-panel')) return;
    const el = document.createElement('div');
    el.id = 'cm-consult-panel';
    el.hidden = true;
    el.innerHTML = `
        <div class="cm-cp-head">
            <span class="cm-cp-title">💬 相談</span>
            <span class="cm-cp-btns">
                <button type="button" data-cp="clear" title="相談履歴を消去">🗑</button>
                <button type="button" data-cp="min" title="最小化">―</button>
                <button type="button" data-cp="close" title="閉じる">✕</button>
            </span>
        </div>
        <div class="cm-cp-body">
            <div class="cm-cp-banner" hidden>
                <span class="cm-cp-banner-text"></span>
                <button type="button" data-cp="unarmed">取消</button>
            </div>
            <div class="cm-cp-msgs"></div>
            <div class="cm-cp-actions" hidden>
                <button type="button" data-cp="distill">📝 話し合いを指示にまとめて本編へ</button>
            </div>
            <div class="cm-cp-draft" hidden></div>
            <div class="cm-cp-inputrow">
                <textarea class="cm-cp-input" rows="2" placeholder="展開の相談・指示・「〇〇を追加して」など"></textarea>
                <button type="button" class="cm-cp-send">送信</button>
            </div>
        </div>`;
    document.body.appendChild(el);
    applyConsultPanelPosition(el);
    bindConsultPanelDrag(el);
    el.addEventListener('click', onConsultPanelClick);
    el.querySelector('.cm-cp-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendConsult();
        }
    });
}

function applyConsultPanelPosition(el) {
    const s = getSettings();
    const w = Math.min(window.innerWidth * 0.88, 360);
    let left = Number.isFinite(s.consultPanelLeft) ? s.consultPanelLeft : Math.max(6, window.innerWidth - w - 10);
    let top = Number.isFinite(s.consultPanelTop) ? s.consultPanelTop : 54;
    left = Math.min(Math.max(0, left), Math.max(0, window.innerWidth - 60));
    top = Math.min(Math.max(0, top), Math.max(0, window.innerHeight - 60));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
}

function bindConsultPanelDrag(el) {
    const head = el.querySelector('.cm-cp-head');
    let startX = 0, startY = 0, origLeft = 0, origTop = 0, dragging = false, moved = false, captured = false;
    head.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button')) return;
        const rect = el.getBoundingClientRect();
        startX = e.clientX; startY = e.clientY;
        origLeft = rect.left; origTop = rect.top;
        dragging = true; moved = false; captured = false;
    });
    head.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const dx = e.clientX - startX, dy = e.clientY - startY;
        if (Math.abs(dx) + Math.abs(dy) > 6) moved = true;
        if (!moved) return;
        if (!captured) {
            try { head.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
            captured = true;
        }
        e.preventDefault();
        const left = Math.min(Math.max(0, origLeft + dx), window.innerWidth - 60);
        const top = Math.min(Math.max(0, origTop + dy), window.innerHeight - 40);
        el.style.left = `${left}px`;
        el.style.top = `${top}px`;
    });
    head.addEventListener('pointerup', () => {
        if (!dragging) return;
        dragging = false;
        if (moved) {
            const rect = el.getBoundingClientRect();
            const s = getSettings();
            s.consultPanelLeft = Math.round(rect.left);
            s.consultPanelTop = Math.round(rect.top);
            saveSettings();
        }
    });
}

function toggleConsultPanel(force) {
    const el = document.getElementById('cm-consult-panel');
    if (!el) return;
    const show = typeof force === 'boolean' ? force : el.hidden;
    el.hidden = !show;
    if (show) renderConsult();
}

function describeBlock(block) {
    switch (block.kind) {
        case 'login': return `「${block.name}」を登場させました`;
        case 'logout': return `「${block.name}」を退場させました`;
        case 'character': return `キャラクター「${block.name}」を登録しました`;
        case 'location': return `場所「${block.name}」を登録しました`;
        case 'here': return `現在地を「${block.name}」にしました`;
        case 'rename': return `「${block.name}」を「${block.newName}」に改名しました`;
        case 'boundary': return `「${block.name}」の境界線を記録しました`;
        case 'milestone': return `「${block.name}」の節目を記録しました`;
        case 'world': return 'ワールド情報を追加しました';
        default: return 'データを更新しました';
    }
}

function renderConsult() {
    const panel = document.getElementById('cm-consult-panel');
    if (!panel) return;
    const store = getStore();
    const msgs = panel.querySelector('.cm-cp-msgs');
    const banner = panel.querySelector('.cm-cp-banner');
    const s = getSettings();
    panel.style.opacity = s.enabled ? '1' : '0.5';

    if (banner && store) {
        const armed = !!store.pendingInstruction;
        banner.hidden = !armed;
        if (armed) {
            const t = banner.querySelector('.cm-cp-banner-text');
            const preview = store.pendingInstruction.length > 60
                ? `${store.pendingInstruction.slice(0, 60)}…`
                : store.pendingInstruction;
            if (t) t.textContent = `📌 次の本編に反映：${preview}`;
        }
    }
    const badge = document.querySelector('.cm-cb-badge');
    if (badge) badge.hidden = !(store && store.pendingInstruction);

    if (!msgs) return;
    const prevTop = msgs.scrollTop;
    const wasAtBottom = msgs.scrollHeight - prevTop - msgs.clientHeight < 60;
    if (!store || store.consult.length === 0) {
        msgs.innerHTML = '<div class="cm-cp-empty">展開の相談、本編への指示、キャラクター追加漏れの修正などをここで話せます。本編の履歴には混ざりません。</div>';
        return;
    }
    msgs.innerHTML = store.consult.map((m, i) => {
        if (m.role === 'note') {
            return `<div class="cm-cp-note">${escapeHtml(m.text)}</div>`;
        }
        if (m.role === 'user') {
            return `<div class="cm-cp-msg cm-cp-user"><div class="cm-cp-bubble">${escapeHtml(m.text).replace(/\n/g, '<br>')}</div></div>`;
        }
        return `<div class="cm-cp-msg cm-cp-assistant"><div class="cm-cp-bubble cm-md mes_text">${renderMd(m.text, '')}</div></div>`;
    }).join('');
    msgs.scrollTop = wasAtBottom ? msgs.scrollHeight : prevTop;

    // "Distill into an instruction" action: available once there is
    // an actual exchange to summarize.
    const actions = panel.querySelector('.cm-cp-actions');
    if (actions && store) {
        const hasExchange = store.consult.some(m => m.role === 'user')
            && store.consult.some(m => m.role === 'assistant');
        actions.hidden = !hasExchange || consultDraft !== null;
    }
    // Draft editor: rendered once per distilled text so re-renders
    // (background updateUI) never clobber the user's edits.
    const draftEl = panel.querySelector('.cm-cp-draft');
    if (draftEl) {
        if (consultDraft === null) {
            draftEl.hidden = true;
            draftEl.innerHTML = '';
            draftShownText = null;
        } else if (draftShownText !== consultDraft) {
            draftShownText = consultDraft;
            draftEl.hidden = false;
            draftEl.innerHTML = `
                <div class="cm-cp-draft-label">本編への指示（編集できます）</div>
                <textarea class="cm-cp-draft-text" rows="5">${escapeHtml(consultDraft)}</textarea>
                <div class="cm-cp-draft-btns">
                    <button type="button" data-cp="draft-set">この内容でセット</button>
                    <button type="button" data-cp="draft-cancel">やめる</button>
                </div>`;
        }
    }
}

function onConsultPanelClick(e) {
    const btn = e.target.closest('[data-cp]');
    if (!btn) {
        if (e.target.closest('.cm-cp-send')) {
            if (consultBusy) {
                if (consultAbort) consultAbort.abort();
            } else {
                sendConsult();
            }
        }
        return;
    }
    const act = btn.dataset.cp;
    if (act === 'distill') distillConsult();
    if (act === 'draft-set') {
        const store = getStore();
        const ta = document.querySelector('#cm-consult-panel .cm-cp-draft-text');
        const text = (ta?.value || '').trim();
        if (store && text) {
            store.pendingInstruction = text;
            store.consult.push({ role: 'note', text: '📌 本編への指示をセットしました（次の生成にだけ付きます）', ts: Date.now() });
            saveStore();
            consultDraft = null;
            renderConsult();
            if (typeof toastr !== 'undefined') toastr.success('次の本編の生成にだけ、この指示が付きます。');
        }
    }
    if (act === 'draft-cancel') {
        consultDraft = null;
        renderConsult();
    }
    if (act === 'close') toggleConsultPanel(false);
    if (act === 'min') {
        consultMinimized = !consultMinimized;
        const body = document.querySelector('#cm-consult-panel .cm-cp-body');
        if (body) body.hidden = consultMinimized;
        btn.textContent = consultMinimized ? '＋' : '―';
    }
    if (act === 'unarmed') {
        const store = getStore();
        if (store) {
            store.pendingInstruction = '';
            saveStore();
            renderConsult();
        }
    }
    if (act === 'clear') {
        const store = getStore();
        if (store && store.consult.length && window.confirm('相談履歴を消去しますか？')) {
            store.consult = [];
            saveStore();
            renderConsult();
        }
    }
}

async function consultContextSnapshot(store) {
    const s = getSettings();
    const parts = [];
    try {
        const block = await assembleBlock(store, s.memoryBudgetTokens + 800);
        if (block) parts.push(`[Current Living Cast state]\n${block}`);
    } catch (e) { /* context is best-effort */ }
    try {
        const { chat, name1 } = SillyTavern.getContext();
        if (Array.isArray(chat)) {
            const tail = chat.filter(m => m && m.mes && !m.is_system).slice(-12);
            if (tail.length) {
                const lines = tail.map(m => {
                    const name = m.name || (m.is_user ? name1 : '');
                    const text = String(m.mes).slice(0, 1000);
                    return `${name}: ${text}`;
                });
                parts.push(`[Recent story messages]\n${lines.join('\n')}`);
            }
        }
    } catch (e) { /* best-effort */ }
    return parts.join('\n\n');
}

let consultAbort = null;

// Generates one consult reply. When a Connection Manager profile is
// chosen for the consult window, the reply streams into the live
// bubble; otherwise it falls back to generateRaw on the main
// connection (whole reply at once).
async function consultGenerate(ctx, systemPrompt, turns, liveEl) {
    const s = getSettings();
    const svc = ctx.ConnectionManagerRequestService;
    if (s.consultProfileId && svc && typeof svc.sendRequest === 'function') {
        const messages = [{ role: 'system', content: systemPrompt }, ...turns];
        let text = '';
        const ac = new AbortController();
        consultAbort = ac;
        try {
            const res = await svc.sendRequest(s.consultProfileId, messages, 1200, {
                stream: true, extractData: true, includePreset: false, signal: ac.signal,
            });
            if (typeof res === 'function') {
                for await (const chunk of res()) {
                    if (chunk && typeof chunk.text === 'string') text = chunk.text;
                    if (liveEl) {
                        liveEl.textContent = stripBlocks(text) || '…';
                        const msgs = liveEl.closest('.cm-cp-msgs');
                        if (msgs) msgs.scrollTop = msgs.scrollHeight;
                    }
                }
                return text;
            }
            return (res && typeof res.content === 'string') ? res.content : '';
        } catch (e) {
            if (ac.signal.aborted) return text; // stopped by the user: keep what arrived
            warn('consult streaming failed, retrying without streaming:', e);
            const res = await svc.sendRequest(s.consultProfileId, messages, 1200, {
                stream: false, extractData: true, includePreset: false,
            });
            return (res && typeof res.content === 'string') ? res.content : '';
        } finally {
            consultAbort = null;
        }
    }
    const raw = await ctx.generateRaw({ systemPrompt, prompt: turns, responseLength: 1200 });
    return String(raw || '');
}

// Distills the whole consultation into a single self-contained GM
// instruction and parks it in the draft editor for confirmation.
async function distillConsult() {
    if (consultBusy) return;
    const panel = document.getElementById('cm-consult-panel');
    const store = getStore();
    if (!panel || !store) return;
    const ctx = SillyTavern.getContext();
    consultBusy = true;
    const sendBtn = panel.querySelector('.cm-cp-send');
    const canStop = !!getSettings().consultProfileId;
    if (sendBtn) {
        sendBtn.textContent = canStop ? '停止' : '…';
        sendBtn.disabled = !canStop;
    }
    let liveEl = null;
    const msgsEl = panel.querySelector('.cm-cp-msgs');
    if (msgsEl) {
        const wrap = document.createElement('div');
        wrap.className = 'cm-cp-msg cm-cp-assistant';
        wrap.innerHTML = '<div class="cm-cp-bubble cm-cp-live">…</div>';
        msgsEl.appendChild(wrap);
        liveEl = wrap.querySelector('.cm-cp-live');
        msgsEl.scrollTop = msgsEl.scrollHeight;
    }
    try {
        const snapshot = await consultContextSnapshot(store);
        const systemPrompt = snapshot ? `${CONSULT_DISTILL_PROMPT}\n\n${snapshot}` : CONSULT_DISTILL_PROMPT;
        const turns = store.consult
            .filter(m => m.role === 'user' || m.role === 'assistant')
            .slice(-20)
            .map(m => ({ role: m.role, content: m.text }));
        const raw = await consultGenerate(ctx, systemPrompt, turns, liveEl);
        const text = stripBlocks(cleanModelText(String(raw || '')));
        if (!text) throw new Error('empty distillation');
        consultDraft = text;
    } catch (e) {
        warn('consult distillation failed:', e);
        if (typeof toastr !== 'undefined') toastr.error('指示へのまとめに失敗しました。');
    } finally {
        consultBusy = false;
        if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = '送信'; }
        renderConsult();
    }
}

async function sendConsult() {
    if (consultBusy) return;
    const panel = document.getElementById('cm-consult-panel');
    const input = panel?.querySelector('.cm-cp-input');
    const text = (input?.value || '').trim();
    if (!text) return;
    const store = getStore();
    if (!store) return;
    const ctx = SillyTavern.getContext();
    if (typeof ctx.generateRaw !== 'function' && !getSettings().consultProfileId) {
        if (typeof toastr !== 'undefined') toastr.error('このSillyTavernでは相談窓の生成APIが使えません。');
        return;
    }
    if (input) input.value = '';
    store.consult.push({ role: 'user', text, ts: Date.now() });
    saveStore();
    renderConsult();

    consultBusy = true;
    const sendBtn = panel.querySelector('.cm-cp-send');
    const canStop = !!getSettings().consultProfileId;
    if (sendBtn) {
        sendBtn.textContent = canStop ? '停止' : '…';
        sendBtn.disabled = !canStop;
    }
    // Live bubble the streamed reply flows into (removed by the
    // renderConsult in finally).
    let liveEl = null;
    const msgsEl = panel.querySelector('.cm-cp-msgs');
    if (msgsEl) {
        const wrap = document.createElement('div');
        wrap.className = 'cm-cp-msg cm-cp-assistant';
        wrap.innerHTML = '<div class="cm-cp-bubble cm-cp-live">…</div>';
        msgsEl.appendChild(wrap);
        liveEl = wrap.querySelector('.cm-cp-live');
        msgsEl.scrollTop = msgsEl.scrollHeight;
    }
    try {
        const snapshot = await consultContextSnapshot(store);
        const systemPrompt = snapshot ? `${CONSULT_SYSTEM_PROMPT}\n\n${snapshot}` : CONSULT_SYSTEM_PROMPT;
        const turns = store.consult
            .filter(m => m.role === 'user' || m.role === 'assistant')
            .slice(-20)
            .map(m => ({ role: m.role, content: m.text }));
        const raw = await consultGenerate(ctx, systemPrompt, turns, liveEl);
        const reply = cleanModelText(String(raw || ''));
        if (!reply) throw new Error('empty reply');

        // Declaration blocks in the reply are data operations: apply
        // them to the store right away and keep them out of the prose.
        const blocks = parseBlocks(reply);
        const applied = [];
        if (blocks.length) {
            const { chat } = ctx;
            const idx = Array.isArray(chat) ? chat.length - 1 : 0;
            for (const b of blocks) {
                if (applyBlock(store, b, idx)) applied.push(describeBlock(b));
            }
        }
        const prose = stripBlocks(reply);
        if (prose) store.consult.push({ role: 'assistant', text: prose, ts: Date.now() });
        if (applied.length) {
            store.consult.push({ role: 'note', text: `✅ ${applied.join('／')}`, ts: Date.now() });
        }
        if (!prose && !applied.length) {
            store.consult.push({ role: 'note', text: '（返答が空でした）', ts: Date.now() });
        }
        saveStore();
        updateUI();
    } catch (e) {
        warn('consult generation failed:', e);
        store.consult.push({ role: 'note', text: '⚠️ 生成に失敗しました。接続を確認して、もう一度送ってみてください。', ts: Date.now() });
        saveStore();
    } finally {
        consultBusy = false;
        if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = '送信'; }
        renderConsult();
    }
}

function buildWandMenuEntry() {
    if (document.getElementById('cm-wand-entry')) return;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;
    const entry = document.createElement('div');
    entry.id = 'cm-wand-entry';
    entry.className = 'list-group-item flex-container flexGap5';
    entry.style.cursor = 'pointer';
    entry.innerHTML = '<div class="fa-solid fa-masks-theater extensionsMenuExtensionButton"></div><span>Living Cast</span>';
    entry.addEventListener('click', () => {
        openSheet();
        const btn = document.getElementById('extensionsMenuButton');
        if (btn) btn.click();
    });
    menu.appendChild(entry);
}

/** Open ST's extension settings drawer at the Living Cast section. */
function openCmSettings() {
    try {
        const block = document.querySelector('.cm-settings');
        const drawer = document.getElementById('extensions-settings-button');
        // ST binds the drawer open/close handler on the .drawer-toggle
        // child — clicking the .drawer container itself does nothing.
        const toggle = drawer ? drawer.querySelector('.drawer-toggle') : null;
        if (block && toggle) {
            const content = document.getElementById('rm_extensions_block');
            const isOpen = content && !content.classList.contains('closedDrawer');
            if (!isOpen) toggle.click();
            setTimeout(() => {
                try { block.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (e) { /* noop */ }
            }, 350);
            return;
        }
    } catch (e) { /* fall through to the sheet */ }
    openSheet('ops');
}

// The sheet is plain content shown through SillyTavern's own Popup API —
// the mobile-safe way to show overlay UI in ST (custom position:fixed
// sheets are displaced by ST's transformed <html> containing block).
function buildSheetContent() {
    if (cmSheetEl) return cmSheetEl;
    const el = document.createElement('div');
    el.className = 'cm-sheet-content';
    el.innerHTML = `
        <div class="cm-sheet-status"></div>
        <div class="cm-tabs">
            <button class="cm-tab" type="button" data-act="tab" data-tab="cast">🎭 キャラクター</button>
            <button class="cm-tab" type="button" data-act="tab" data-tab="world">🌍 ワールド</button>
            <button class="cm-tab" type="button" data-act="tab" data-tab="ops">⚙️ 操作</button>
        </div>
        <div class="cm-view cm-view-cast"></div>
        <div class="cm-view cm-view-world" hidden></div>
        <div class="cm-view cm-view-ops" hidden>
            <div class="cm-setup-area"></div>
            <div class="cm-ops-btns">
                <button class="cm-btn" type="button" data-act="scene-close">🎬 場面を締めて記憶を書く</button>
                <button class="cm-btn" type="button" data-act="ghost-all">👻 書込済みを一括ゴースト化</button>
                <button class="cm-btn" type="button" data-act="rewind">🔁 最後の書き込みを取り消して書き直す</button>
                <button class="cm-btn" type="button" data-act="unapply">↩️ 反映を解除（原文を全部戻す）</button>
                <button class="cm-btn cm-btn-danger" type="button" data-act="clear">🗑 全データを消去</button>
            </div>
            <div class="cm-addchar">
                <div class="cm-addchar-title">キャラクターを手動で追加</div>
                <input class="cm-addchar-name text_pole" type="text" placeholder="名前">
                <button class="cm-btn" type="button" data-act="char-add">追加</button>
            </div>
            <div class="cm-ops-note">記憶の書き込みは「全員ログアウトした場面の終わり」か、未書込分が設定トークンを超えた時に自動でも行われます。書けていないメッセージは絶対に隠れません。</div>
            <div class="cm-section-title">注入の確認</div>
            <div class="cm-ops-btns">
                <button class="cm-btn" type="button" data-act="inj-last">📤 前回生成で実際に送った注入を見る</button>
                <button class="cm-btn" type="button" data-act="inj-preview">🔍 現在の状態で組み立てた注入を見る</button>
            </div>
            <div class="cm-inj-meta"></div>
            <div class="cm-inj-view" hidden></div>
        </div>`;
    el.addEventListener('click', onSheetClick);
    cmSheetEl = el;
    return el;
}

function openSheet(tab) {
    if (tab) cmTab = tab;
    if (cmPopupOpen) { renderSheet(); return; }
    const el = buildSheetContent();
    updateUI();
    try {
        const ctx = SillyTavern.getContext();
        cmPopupOpen = true;
        const popup = new ctx.Popup(el, ctx.POPUP_TYPE.TEXT, '', {
            wide: true,
            large: true,
            okButton: '閉じる',
            allowVerticalScrolling: true,
            onClose: () => { cmPopupOpen = false; cmPopupInstance = null; },
        });
        cmPopupInstance = popup;
        popup.show();
    } catch (e) {
        cmPopupOpen = false;
        noteError('openSheet/popup', e);
        toastr.error('Living Cast: ポップアップを開けませんでした。');
    }
}

function formatDate(ts) {
    try {
        const d = new Date(ts);
        return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    } catch (e) { return ''; }
}

/** Render stored markdown the same way ST renders message text. */
function renderMd(text, name) {
    if (!text) return '';
    try {
        const ctx = SillyTavern.getContext();
        if (typeof ctx.messageFormatting === 'function') {
            return ctx.messageFormatting(text, name || '', false, false, 9999);
        }
    } catch (e) { /* fall through */ }
    return escapeHtml(text).replace(/\n/g, '<br>');
}

function originalHtml(start, end) {
    const { chat, name1, name2 } = SillyTavern.getContext();
    const parts = [];
    for (let i = start; i <= end && i < chat.length; i++) {
        const m = chat[i];
        if (!m || !m.mes) continue;
        const name = m.name || (m.is_user ? name1 : name2);
        parts.push(`<div class="cm-orig-msg"><div class="cm-orig-name">${escapeHtml(name)}</div><div class="cm-orig-text">${escapeHtml(m.mes)}</div></div>`);
    }
    return parts.join('') || '<div class="cm-empty">原文が見つかりませんでした</div>';
}

function encName(name) { return encodeURIComponent(name); }
function decName(v) { try { return decodeURIComponent(v || ''); } catch (e) { return v || ''; } }

// ─── Sheet rendering ─────────────────────────────────────────────────────────

function entryHtml(entry, kind, name) {
    const live = entry.end <= (getStore()?.appliedUpTo ?? -1);
    const badge = live
        ? '<span class="cm-badge cm-badge-live">✅ 反映中</span>'
        : '<span class="cm-badge cm-badge-stock">📦 記録済み</span>';
    return `
    <div class="cm-entry" data-kind="${kind}" data-id="${entry.id}" data-name="${name ? encName(name) : ''}">
        <div class="cm-entry-head">
            <span class="cm-entry-meta">msg ${entry.start}–${entry.end} · ${formatDate(entry.ts)}</span>${badge}
        </div>
        <div class="cm-entry-text mes_text">${renderMd(entry.text, name || '')}</div>
        <div class="cm-entry-btns">
            <button class="cm-btn cm-btn-small" type="button" data-act="entry-orig">原文を見る</button>
            <button class="cm-btn cm-btn-small cm-btn-danger" type="button" data-act="entry-del">この記憶を削除</button>
        </div>
        <div class="cm-orig" hidden></div>
    </div>`;
}

function renderCastView() {
    const view = cmSheetEl ? cmSheetEl.querySelector('.cm-view-cast') : null;
    if (!view) return;
    const store = getStore();
    if (!store) { view.innerHTML = '<div class="cm-empty">チャットが開かれていません</div>'; return; }

    if (cmSelectedChar && store.characters[cmSelectedChar]) {
        const name = cmSelectedChar;
        const ch = store.characters[name];
        const memHtml = ch.memories.length
            ? ch.memories.map(m => entryHtml(m, 'char', name)).join('')
            : '<div class="cm-empty">このキャラクターの記憶はまだありません</div>';
        const longTermHtml = ch.longTerm
            ? `<div class="cm-section-title">長期記憶（統合済み）</div><div class="cm-md mes_text">${renderMd(ch.longTerm, name)}</div>`
            : '';
        view.innerHTML = `
            <div class="cm-detail-head">
                <button class="cm-btn cm-btn-small" type="button" data-act="char-back">← 一覧へ</button>
                <span class="cm-detail-name">${escapeHtml(name)}</span>
                <span class="cm-badge ${ch.present ? 'cm-badge-live' : 'cm-badge-stock'}">${ch.present ? '🟢 登場中' : '⚪ 退場中'}</span>
            </div>
            <div class="cm-detail-btns">
                <button class="cm-btn cm-btn-small" type="button" data-act="presence-toggle" data-name="${encName(name)}">${ch.present ? 'ログアウトさせる' : 'ログインさせる'}</button>
                <button class="cm-btn cm-btn-small" type="button" data-act="char-rename" data-name="${encName(name)}">名前を変更</button>
                <button class="cm-btn cm-btn-small cm-btn-danger" type="button" data-act="char-del" data-name="${encName(name)}">キャラを削除</button>
            </div>
            <div class="cm-section-title">関係状態と自主性</div>
            <div class="cm-md">${escapeHtml(relationshipStateText(name, ch)).replace(/\n/g, '<br>')}</div>
            <div class="cm-state-grid">
                ${STATE_AXES.map(axis => `
                    <label>${STATE_LABELS[axis]}
                        <input class="cm-state-input text_pole" type="number" min="0" max="100" step="1" data-axis="${axis}" value="${ch.state[axis]}">
                    </label>`).join('')}
            </div>
            <div class="cm-state-texts">
                <label>関係段階<input class="cm-agenda-input text_pole" type="text" data-state-text="stage" value="${escapeHtml(ch.state.stage)}"></label>
                <label>主人公への姿勢<input class="cm-agenda-input text_pole" type="text" data-state-text="stance" value="${escapeHtml(ch.state.stance)}"></label>
                <label>現在の境界線<input class="cm-agenda-input text_pole" type="text" data-state-text="boundary" value="${escapeHtml(ch.state.boundary)}"></label>
                <label>今ほしいもの<input class="cm-agenda-input text_pole" type="text" data-agenda="want" value="${escapeHtml(ch.agenda.want)}"></label>
                <label>守りたいもの<input class="cm-agenda-input text_pole" type="text" data-agenda="protect" value="${escapeHtml(ch.agenda.protect)}"></label>
                <label>自分から進めたいこと<input class="cm-agenda-input text_pole" type="text" data-agenda="nextMove" value="${escapeHtml(ch.agenda.nextMove)}"></label>
                <label>抱えている問題<input class="cm-agenda-input text_pole" type="text" data-agenda="problem" value="${escapeHtml(ch.agenda.problem)}"></label>
            </div>
            <div class="cm-entry-btns">
                <button class="cm-btn cm-btn-small" type="button" data-act="state-save" data-name="${encName(name)}">関係状態を保存</button>
            </div>
            <div class="cm-section-title">プロフィール</div>
            <div class="cm-md mes_text">${ch.profile ? renderMd(ch.profile, name) : '<span class="cm-empty">（未登録）</span>'}</div>
            <div class="cm-editbox cm-profile-edit" hidden>
                <textarea class="cm-edit-text text_pole" rows="8">${escapeHtml(ch.profile)}</textarea>
                <div class="cm-entry-btns">
                    <button class="cm-btn cm-btn-small" type="button" data-act="profile-save" data-name="${encName(name)}">保存</button>
                    <button class="cm-btn cm-btn-small" type="button" data-act="profile-cancel">キャンセル</button>
                </div>
            </div>
            <button class="cm-btn cm-btn-small" type="button" data-act="profile-edit">プロフィールを編集</button>
            ${longTermHtml}
            <div class="cm-section-title">記憶（${ch.memories.length}件）</div>
            ${memHtml}`;
        return;
    }

    const names = characterNames(store);
    if (names.length === 0) {
        view.innerHTML = '<div class="cm-empty">まだキャラクターが登録されていません。<br>モデルがキャラクター作成ブロックを出すか、「操作」タブから手動で追加できます。</div>';
        return;
    }
    const sorted = [...names].sort((a, b) => {
        const pa = store.characters[a].present ? 0 : 1;
        const pb = store.characters[b].present ? 0 : 1;
        return pa - pb || (store.characters[b].updated || 0) - (store.characters[a].updated || 0);
    });
    view.innerHTML = sorted.map(n => {
        const ch = store.characters[n];
        const one = profileOneLiner(ch.profile);
        return `
        <div class="cm-char-row" data-act="char-open" data-name="${encName(n)}">
            <span class="cm-char-dot">${ch.present ? '🟢' : '⚪'}</span>
            <span class="cm-char-main">
                <span class="cm-char-name">${escapeHtml(n)}</span>
                <span class="cm-char-sub">${escapeHtml(ch.state?.stage || one || 'プロフィール未登録')} · 記憶 ${ch.memories.length}件${ch.longTerm ? '＋長期' : ''}</span>
            </span>
            <span class="cm-char-arrow">›</span>
        </div>`;
    }).join('');
}

function renderWorldView() {
    const view = cmSheetEl ? cmSheetEl.querySelector('.cm-view-world') : null;
    if (!view) return;
    const store = getStore();
    if (!store) { view.innerHTML = '<div class="cm-empty">チャットが開かれていません</div>'; return; }

    // Location detail view (selected from the list below).
    if (cmSelectedLoc && store.locations[cmSelectedLoc]) {
        const name = cmSelectedLoc;
        const loc = store.locations[name];
        const isCur = store.currentLocation === name;
        view.innerHTML = `
            <div class="cm-detail-head">
                <button class="cm-btn cm-btn-small" type="button" data-act="loc-back">← ワールドへ</button>
                <span class="cm-detail-name">📍 ${escapeHtml(name)}</span>
                ${isCur ? '<span class="cm-badge cm-badge-live">現在地</span>' : ''}
            </div>
            <div class="cm-detail-btns">
                <button class="cm-btn cm-btn-small" type="button" data-act="loc-here" data-name="${encName(name)}">${isCur ? '現在地を解除' : '現在地に設定'}</button>
                <button class="cm-btn cm-btn-small cm-btn-danger" type="button" data-act="loc-del" data-name="${encName(name)}">場所を削除</button>
            </div>
            <div class="cm-section-title">場所の詳細</div>
            <div class="cm-md mes_text">${loc.detail ? renderMd(loc.detail, '') : '<span class="cm-empty">（未登録）</span>'}</div>
            <div class="cm-editbox cm-loc-edit" hidden>
                <textarea class="cm-edit-text text_pole" rows="8">${escapeHtml(loc.detail)}</textarea>
                <div class="cm-entry-btns">
                    <button class="cm-btn cm-btn-small" type="button" data-act="loc-save" data-name="${encName(name)}">保存</button>
                    <button class="cm-btn cm-btn-small" type="button" data-act="loc-cancel">キャンセル</button>
                </div>
            </div>
            <button class="cm-btn cm-btn-small" type="button" data-act="loc-edit">詳細を編集</button>`;
        return;
    }

    const locNames = locationNames(store);
    const locHtml = locNames.length
        ? locNames.map(n => {
            const loc = store.locations[n];
            const one = profileOneLiner(loc.detail);
            const cur = store.currentLocation === n;
            return `<div class="cm-char-row" data-act="loc-open" data-name="${encName(n)}">
                <span class="cm-char-name">${cur ? '📍 ' : ''}${escapeHtml(n)}</span>
                ${cur ? '<span class="cm-badge cm-badge-live">現在地</span>' : ''}
                <span class="cm-char-one">${escapeHtml(one)}</span>
            </div>`;
        }).join('')
        : '<div class="cm-empty">場所はまだ登録されていません</div>';

    const entries = store.worldEntries.length
        ? store.worldEntries.map(e => entryHtml(e, 'world', '')).join('')
        : '<div class="cm-empty">ワールド記憶はまだありません</div>';
    const threadHtml = (store.threads || []).length
        ? store.threads.map(th => `
            <div class="cm-entry">
                <div class="cm-entry-head"><b>${escapeHtml(th.title)}</b><span class="cm-badge ${th.status === 'active' ? 'cm-badge-live' : 'cm-badge-stock'}">${th.status === 'active' ? `進行中・熱量${th.heat}` : '解決済み'}</span></div>
                <div class="cm-entry-text">${escapeHtml(th.detail || '')}</div>
                ${th.owner ? `<div class="cm-entry-text">関係者: ${escapeHtml(th.owner)}</div>` : ''}
                ${th.nextTrigger ? `<div class="cm-entry-text">表へ出る条件: ${escapeHtml(th.nextTrigger)}</div>` : ''}
                <div class="cm-entry-btns">
                    ${th.status === 'active' ? `<button class="cm-btn cm-btn-small" type="button" data-act="thread-resolve" data-id="${escapeHtml(th.id)}">解決済みにする</button>` : ''}
                    <button class="cm-btn cm-btn-small cm-btn-danger" type="button" data-act="thread-del" data-id="${escapeHtml(th.id)}">削除</button>
                </div>
            </div>`).join('')
        : '<div class="cm-empty">進行中の糸はまだありません</div>';
    view.innerHTML = `
        <div class="cm-section-title">進行中の糸（${(store.threads || []).length}件）</div>
        ${threadHtml}
        <div class="cm-section-title">場所（${locNames.length}件）</div>
        ${locHtml}
        <div class="cm-addchar">
            <input class="cm-addloc-name text_pole" type="text" placeholder="場所名を入力して手動追加" />
            <button class="cm-btn cm-btn-small" type="button" data-act="loc-add">追加</button>
        </div>
        <div class="cm-section-title">ワールド情報（設定）</div>
        <div class="cm-md mes_text">${store.worldSetting ? renderMd(store.worldSetting, '') : '<span class="cm-empty">（未登録）</span>'}</div>
        <div class="cm-editbox cm-world-edit" hidden>
            <textarea class="cm-edit-text text_pole" rows="8">${escapeHtml(store.worldSetting)}</textarea>
            <div class="cm-entry-btns">
                <button class="cm-btn cm-btn-small" type="button" data-act="world-save">保存</button>
                <button class="cm-btn cm-btn-small" type="button" data-act="world-cancel">キャンセル</button>
            </div>
        </div>
        <button class="cm-btn cm-btn-small" type="button" data-act="world-edit">ワールド情報を編集</button>
        ${store.worldLongTerm ? `<div class="cm-section-title">ワールド長期記憶（統合済み）</div><div class="cm-md mes_text">${renderMd(store.worldLongTerm, '')}</div>` : ''}
        <div class="cm-section-title">ワールド記憶（${store.worldEntries.length}件）</div>
        ${entries}`;
}

function setupDraftHtml(draft) {
    if (!draft) return '';
    const chars = (draft.characters || []).map(ch => `
        <div class="cm-entry">
            <div class="cm-entry-head"><b>${escapeHtml(ch.name)}</b><span class="cm-badge ${ch.present ? 'cm-badge-live' : 'cm-badge-stock'}">${ch.present ? '開始場面に登場' : '退場中'}</span></div>
            <div class="cm-entry-text">${escapeHtml(ch.state?.stage || '')}／親しさ${ch.state?.familiarity ?? '-'}・信頼${ch.state?.trust ?? '-'}・好意${ch.state?.affection ?? '-'}・欲求${ch.state?.desire ?? '-'}・警戒${ch.state?.wariness ?? '-'}・身体的距離${ch.state?.intimacy ?? '-'}</div>
            <div class="cm-entry-text">${escapeHtml(profileOneLiner(ch.profile || ''))}</div>
            ${ch.agenda?.nextMove ? `<div class="cm-entry-text">次の一手: ${escapeHtml(ch.agenda.nextMove)}</div>` : ''}
        </div>`).join('');
    const locs = (draft.locations || []).map(x => `<span class="cm-badge cm-badge-stock">${escapeHtml(x.name)}</span>`).join(' ');
    const threads = (draft.threads || []).map(x => `<div class="cm-entry-text">・${escapeHtml(x.title)}（熱量${x.heat}） ${escapeHtml(x.detail || '')}</div>`).join('');
    return `
        <div class="cm-section-title">設定の確認</div>
        <div class="cm-md">${escapeHtml(profileOneLiner(draft.worldSetting || ''))}</div>
        <div class="cm-section-title">キャラクター（${(draft.characters || []).length}人）</div>
        ${chars || '<div class="cm-empty">キャラなし</div>'}
        <div class="cm-section-title">場所</div>
        <div>${locs || '<span class="cm-empty">場所なし</span>'}</div>
        <div class="cm-section-title">進行中の糸</div>
        ${threads || '<div class="cm-empty">なし</div>'}
        <div class="cm-section-title">開始場面</div>
        <div class="cm-md">${escapeHtml(draft.openingScene || '（未設定）')}</div>
        <div class="cm-entry-btns">
            <button class="cm-btn" type="button" data-act="setup-approve">この内容で登録して開始</button>
            <button class="cm-btn" type="button" data-act="setup-discard">修正に戻る</button>
        </div>`;
}

function renderSetupArea() {
    const area = cmSheetEl ? cmSheetEl.querySelector('.cm-setup-area') : null;
    if (!area) return;
    const store = getStore();
    if (!store) { area.innerHTML = ''; return; }
    if (store.setupDraft) {
        area.innerHTML = setupDraftHtml(store.setupDraft);
        return;
    }
    if (store.phase === 'setup') {
        area.innerHTML = `
            <div class="cm-section-title">初回セットアップ</div>
            <div class="cm-ops-note">チャットで提案を修正してから、開始ボタンを押してください。</div>
            <div class="cm-entry-btns">
                <button class="cm-btn" type="button" data-act="setup-finish" ${setupBusy ? 'disabled' : ''}>${setupBusy ? '作成中…' : 'この設定で開始'}</button>
                <button class="cm-btn" type="button" data-act="setup-cancel">設定フェーズを中止</button>
            </div>`;
        return;
    }
    const canStart = !storeHasStoryData(store);
    area.innerHTML = `
        <div class="cm-section-title">初回セットアップ</div>
        <div class="cm-ops-note">${canStart ? '漠然とした案から、キャラ・場所・初期関係・進行中の糸を作ります。' : 'すでに登録データがあるため、初回セットアップは開始できません。'}</div>
        <div class="cm-entry-btns">
            ${canStart ? '<button class="cm-btn" type="button" data-act="setup-start">設定フェーズを開始</button>' : ''}
            ${store.setupHiddenRange ? '<button class="cm-btn" type="button" data-act="setup-unhide">設定会話を戻す</button>' : ''}
        </div>`;
}

function renderSheet() {
    if (!cmSheetEl) return;
    cmSheetEl.querySelectorAll('.cm-tab').forEach(t => {
        t.classList.toggle('cm-tab-active', t.dataset.tab === cmTab);
    });
    const cast = cmSheetEl.querySelector('.cm-view-cast');
    const world = cmSheetEl.querySelector('.cm-view-world');
    const ops = cmSheetEl.querySelector('.cm-view-ops');
    if (cast) cast.hidden = cmTab !== 'cast';
    if (world) world.hidden = cmTab !== 'world';
    if (ops) ops.hidden = cmTab !== 'ops';
    renderCastView();
    renderWorldView();
    renderSetupArea();
    const status = cmSheetEl.querySelector('.cm-sheet-status');
    if (status) status.textContent = statusText();
}

// ─── Sheet actions ───────────────────────────────────────────────────────────

async function onSheetClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const store = getStore();

    if (act === 'tab') {
        cmTab = btn.dataset.tab;
        renderSheet();
        return;
    }
    if (!store) return;

    switch (act) {
        case 'char-open':
            cmSelectedChar = decName(btn.dataset.name);
            renderSheet();
            break;
        case 'char-back':
            cmSelectedChar = null;
            renderSheet();
            break;
        case 'presence-toggle': {
            const name = decName(btn.dataset.name);
            const ch = store.characters[name];
            if (!ch) break;
            ch.present = !ch.present;
            ch.updated = Date.now();
            const { chat } = SillyTavern.getContext();
            store.presence.push({ index: Math.max(0, (chat?.length || 1) - 1), name, action: ch.present ? 'login' : 'logout' });
            saveStore();
            renderSheet();
            updateFloat();
            break;
        }
        case 'char-rename': {
            const name = decName(btn.dataset.name);
            const newName = (prompt(`「${name}」の新しい名前（判明した本名など）`, name) || '').trim();
            if (!newName || newName === name) break;
            if (!renameCharacter(store, name, newName)) { toastr.error('名前を変更できませんでした', 'Living Cast'); break; }
            if (cmSelectedChar === name) cmSelectedChar = newName;
            saveStore();
            renderSheet();
            toastr.success(`「${name}」→「${newName}」に変更しました`, 'Living Cast');
            break;
        }
        case 'char-del': {
            const name = decName(btn.dataset.name);
            if (!confirm(`キャラクター「${name}」とその記憶を全て削除しますか？`)) break;
            delete store.characters[name];
            store.presence = store.presence.filter(p => p.name !== name);
            if (cmSelectedChar === name) cmSelectedChar = null;
            saveStore();
            renderSheet();
            break;
        }
        case 'char-add': {
            const input = cmSheetEl.querySelector('.cm-addchar-name');
            const name = (input?.value || '').trim();
            if (!name) { toastr.warning('名前を入力してください', 'Living Cast'); break; }
            getCharacter(store, name);
            if (input) input.value = '';
            saveStore();
            cmSelectedChar = name;
            cmTab = 'cast';
            renderSheet();
            toastr.success(`「${name}」を追加しました`, 'Living Cast');
            break;
        }
        case 'profile-edit':
            cmSheetEl.querySelector('.cm-profile-edit').hidden = false;
            break;
        case 'profile-cancel':
            cmSheetEl.querySelector('.cm-profile-edit').hidden = true;
            break;
        case 'profile-save': {
            const name = decName(btn.dataset.name);
            const ta = cmSheetEl.querySelector('.cm-profile-edit .cm-edit-text');
            const ch = store.characters[name];
            if (ch && ta) {
                ch.profile = ta.value.trim();
                ch.updated = Date.now();
                saveStore();
                toastr.success('プロフィールを保存しました', 'Living Cast');
            }
            renderSheet();
            break;
        }
        case 'loc-open': {
            cmSelectedLoc = decName(btn.dataset.name);
            cmTab = 'world';
            renderSheet();
            break;
        }
        case 'loc-back':
            cmSelectedLoc = null;
            renderSheet();
            break;
        case 'loc-add': {
            const input = cmSheetEl.querySelector('.cm-addloc-name');
            const name = (input?.value || '').trim();
            if (!name) { toastr.warning('場所名を入力してください', 'Living Cast'); break; }
            getLocation(store, name);
            saveStore();
            cmSelectedLoc = name;
            updateUI();
            toastr.success(`場所「${name}」を追加しました`, 'Living Cast');
            break;
        }
        case 'loc-del': {
            const name = decName(btn.dataset.name);
            if (!confirm(`場所「${name}」を削除しますか？`)) break;
            delete store.locations[name];
            if (store.currentLocation === name) store.currentLocation = '';
            if (cmSelectedLoc === name) cmSelectedLoc = null;
            saveStore();
            updateUI();
            break;
        }
        case 'loc-here': {
            const name = decName(btn.dataset.name);
            store.currentLocation = store.currentLocation === name ? '' : name;
            saveStore();
            updateUI();
            break;
        }
        case 'loc-edit':
            cmSheetEl.querySelector('.cm-loc-edit').hidden = false;
            break;
        case 'loc-cancel':
            cmSheetEl.querySelector('.cm-loc-edit').hidden = true;
            break;
        case 'loc-save': {
            const name = decName(btn.dataset.name);
            const ta = cmSheetEl.querySelector('.cm-loc-edit .cm-edit-text');
            const loc = store.locations[name];
            if (ta && loc) {
                loc.detail = ta.value.trim();
                loc.updated = Date.now();
                saveStore();
                toastr.success('場所の詳細を保存しました', 'Living Cast');
            }
            updateUI();
            break;
        }
        case 'world-edit':
            cmSheetEl.querySelector('.cm-world-edit').hidden = false;
            break;
        case 'world-cancel':
            cmSheetEl.querySelector('.cm-world-edit').hidden = true;
            break;
        case 'world-save': {
            const ta = cmSheetEl.querySelector('.cm-world-edit .cm-edit-text');
            if (ta) {
                store.worldSetting = ta.value.trim();
                saveStore();
                toastr.success('ワールド情報を保存しました', 'Living Cast');
            }
            renderSheet();
            break;
        }
        case 'entry-orig': {
            const entryEl = btn.closest('.cm-entry');
            const orig = entryEl ? entryEl.querySelector('.cm-orig') : null;
            if (!orig) break;
            if (orig.hidden && !orig.dataset.loaded) {
                const kind = entryEl.dataset.kind;
                const id = entryEl.dataset.id;
                const name = decName(entryEl.dataset.name);
                const entry = kind === 'world'
                    ? store.worldEntries.find(x => x.id === id)
                    : store.characters[name]?.memories.find(x => x.id === id);
                if (entry) {
                    orig.innerHTML = originalHtml(entry.start, entry.end);
                    orig.dataset.loaded = '1';
                }
            }
            orig.hidden = !orig.hidden;
            break;
        }
        case 'entry-del': {
            const entryEl = btn.closest('.cm-entry');
            if (!entryEl) break;
            if (!confirm('この記憶を削除しますか？（対応する原文は既に隠れている場合、情報が失われます）')) break;
            const kind = entryEl.dataset.kind;
            const id = entryEl.dataset.id;
            const name = decName(entryEl.dataset.name);
            if (kind === 'world') {
                store.worldEntries = store.worldEntries.filter(x => x.id !== id);
            } else if (store.characters[name]) {
                store.characters[name].memories = store.characters[name].memories.filter(x => x.id !== id);
            }
            saveStore();
            renderSheet();
            break;
        }
        case 'inj-last': {
            const view = cmSheetEl.querySelector('.cm-inj-view');
            const meta = cmSheetEl.querySelector('.cm-inj-meta');
            if (!view) break;
            if (!lastInjected.text) {
                meta.textContent = 'まだ注入の記録がありません（このセッションで生成すると記録されます）';
                view.hidden = true;
                break;
            }
            const tokens = await estimateTextTokens(lastInjected.text);
            meta.textContent = `前回生成 ${formatDate(lastInjected.at)} の注入 — 約 ${tokens} tok / ${lastInjected.text.length} 字`;
            view.textContent = lastInjected.text;
            view.hidden = false;
            break;
        }
        case 'inj-preview': {
            const view = cmSheetEl.querySelector('.cm-inj-view');
            const meta = cmSheetEl.querySelector('.cm-inj-meta');
            if (!view) break;
            const s = getSettings();
            const { combined: text } = await buildInjection(store, s.memoryBudgetTokens + 800);
            if (!text) {
                meta.textContent = '現在の状態では注入される内容がありません';
                view.hidden = true;
                break;
            }
            const tokens = await estimateTextTokens(text);
            meta.textContent = `現在の状態での注入プレビュー — 約 ${tokens} tok / ${text.length} 字`;
            view.textContent = text;
            view.hidden = false;
            break;
        }
        case 'setup-start':
            startSetup();
            renderSheet();
            break;
        case 'setup-finish':
            await extractSetupDraft();
            renderSheet();
            break;
        case 'setup-approve':
            if (applySetupDraft()) renderSheet();
            break;
        case 'setup-discard':
            store.setupDraft = null;
            saveStore();
            renderSheet();
            toastr.info('設定の修正に戻りました', 'Living Cast');
            break;
        case 'setup-cancel':
            cancelSetup();
            renderSheet();
            break;
        case 'setup-unhide':
            unmarkSetupMessages();
            updateUI();
            renderSheet();
            toastr.success('設定会話をプロンプトに戻しました', 'Living Cast');
            break;
        case 'state-save': {
            const name = decName(btn.dataset.name);
            const ch = store.characters[name];
            if (!ch) break;
            ensureCharacterShape(ch);
            cmSheetEl.querySelectorAll('.cm-state-input').forEach(input => {
                ch.state[input.dataset.axis] = clampNumber(input.value, 0, 100, ch.state[input.dataset.axis]);
            });
            cmSheetEl.querySelectorAll('[data-state-text]').forEach(input => {
                ch.state[input.dataset.stateText] = input.value.trim();
            });
            cmSheetEl.querySelectorAll('[data-agenda]').forEach(input => {
                ch.agenda[input.dataset.agenda] = input.value.trim();
            });
            ch.updated = Date.now();
            saveStore();
            renderSheet();
            toastr.success('関係状態を保存しました', 'Living Cast');
            break;
        }
        case 'thread-resolve': {
            const th = (store.threads || []).find(x => x.id === btn.dataset.id);
            if (th) { th.status = 'resolved'; th.heat = 0; saveStore(); renderSheet(); }
            break;
        }
        case 'thread-del':
            store.threads = (store.threads || []).filter(x => x.id !== btn.dataset.id);
            saveStore();
            renderSheet();
            break;
        case 'scene-close': {            if (isWorking) { toastr.info('作業中です…', 'Living Cast'); break; }
            toastr.info('場面を締めて記憶を書いています…', 'Living Cast');
            const ok = await maybeWriteScene(true);
            if (ok) toastr.success('記憶を書き込みました', 'Living Cast');
            else if (lastWriterError) toastr.error(`書き込みエラー: ${lastWriterError}`, 'Living Cast');
            else toastr.info('書く対象がありませんでした', 'Living Cast');
            renderSheet();
            break;
        }
        case 'ghost-all': {
            const target = ghostTarget(store);
            if (target < 0) { toastr.info('まだ記憶に書かれた範囲がありません', 'Living Cast'); break; }
            if (target <= store.appliedUpTo) { toastr.info('書込済みの範囲はすでに全部ゴースト化されています', 'Living Cast'); break; }
            if (!confirm(`メッセージ ${target} までをゴースト化します。直近を生で残すルールより優先して、書込済みの範囲を全部隠します（記憶は注入され続けます。「反映を解除」で戻せます）。`)) break;
            const done = ghostAllNow();
            try { await SillyTavern.getContext().saveChat(); } catch (err) { /* noop */ }
            toastr.success(`メッセージ ${done} までゴースト化しました`, 'Living Cast');
            renderSheet();
            break;
        }
        case 'rewind': {
            if (isWorking) { toastr.info('作業中です…', 'Living Cast'); break; }
            const st = getStore();
            if (!st?.lastWrite) { toastr.info('取り消せる書き込みがありません', 'Living Cast'); break; }
            if (!confirm('最後の書き込み（キャラ記憶・ワールド記憶）を取り消して、同じ範囲を書き直しますか？')) break;
            toastr.info('最後の書き込みを書き直しています…', 'Living Cast');
            const ok = await rewindLastWrite();
            if (ok) toastr.success('書き直しました', 'Living Cast');
            else if (lastWriterError) toastr.error(`書き直しエラー: ${lastWriterError}`, 'Living Cast');
            else toastr.info('書き直せませんでした', 'Living Cast');
            renderSheet();
            break;
        }
        case 'unapply': {
            unapplyAll();
            try { await SillyTavern.getContext().saveChat(); } catch (err) { /* noop */ }
            toastr.success('反映を解除しました。原文が全てプロンプトに戻ります', 'Living Cast');
            renderSheet();
            break;
        }
        case 'clear': {
            if (!confirm('Living Cast の全データ（キャラ・記憶・ワールド）を消去しますか？原文は全て戻ります。')) break;
            await clearAllData();
            cmSelectedChar = null;
            renderSheet();
            break;
        }
    }
}

// ─── Status / FAB ────────────────────────────────────────────────────────────

function statusText() {
    const store = getStore();
    if (!store) return 'チャットが開かれていません';
    const names = characterNames(store);
    const present = presentNames(store).length;
    const est = tokenCountSource === 'estimate' ? '（概算）' : '';
    let tok;
    if (lastTokenEstimate >= 0 && lastInjectedTokens >= 0) {
        tok = `送信合計 ≈ ${lastTokenEstimate + lastInjectedTokens} tok${est}（履歴 ${lastTokenEstimate} ＋ 注入 ${lastInjectedTokens}）`;
    } else if (lastTokenEstimate >= 0) {
        tok = `履歴 ≈ ${lastTokenEstimate} tok${est}`;
    } else {
        tok = '履歴 ≈ ? tok';
    }
    const unwritten = lastUnwrittenEstimate >= 0 ? `未書込 ≈ ${lastUnwrittenEstimate} tok` : '';
    const gen = !lastGen.at ? '前回生成: —' : (lastGen.included ? '前回生成: 記録あり ✓' : '前回生成: 記録なし');
    const work = isWorking ? ' · 記憶を作成中…' : '';
    const err = lastWriterError ? ` · ⚠️ ${lastWriterError}` : '';
    const drop = lastDroppedNote ? ` · ⚠️ ${lastDroppedNote}` : '';
    const phaseLabel = { undecided: '未選択', setup: '設定フェーズ', active: '本編', skipped: '通常開始' }[store.phase] || store.phase;
    return `${phaseLabel} ／ ${tok}${unwritten ? ` ／ ${unwritten}` : ''} ／ キャラ ${names.length}（登場中 ${present}） ／ 書込済 msg ${store.writtenUpTo}・反映済 msg ${store.appliedUpTo} ／ ${gen}${work}${err}${drop}`;
}

function updateFloat() {
    const s = getSettings();
    const store = getStore();

    const el = document.getElementById('cm-float');
    if (el) {
        // Badge on the round button: number of characters on stage.
        const badge = el.querySelector('.cm-fab-badge');
        if (badge) {
            const present = store ? presentNames(store).length : 0;
            badge.textContent = String(present);
            badge.hidden = present === 0;
        }
        // While the sub model is writing memories, the mask becomes a spinner.
        const face = el.querySelector('.cm-fab-face');
        const spinner = el.querySelector('.cm-fab-spinner');
        if (face) face.hidden = isWorking;
        if (spinner) spinner.hidden = !isWorking;
        el.style.opacity = s.enabled ? '1' : '0.45';
    }

    // Location chip float: current place name only (no expansion).
    const chip = document.getElementById('cm-loc-float');
    if (chip) {
        const locName = chip.querySelector('.cm-loc-name');
        if (locName) locName.textContent = store?.currentLocation || '現在地未設定';
        chip.style.opacity = s.enabled ? '1' : '0.45';
    }
}

function updateUI() {
    try {
        renderSetupBanner();
        updateFloat();
        if (cmSheetEl) renderSheet();
        if (document.getElementById('cm-consult-panel')) renderConsult();
        const panelStatus = document.getElementById('cm_status');
        if (panelStatus) panelStatus.textContent = statusText();
    } catch (e) { /* UI is best-effort */ }
    applyGhostStyles();
    refreshExtensionPrompt().catch(() => {});
}

// ─── Settings panel actions ──────────────────────────────────────────────────

function bindActions() {
    $(document).on('click', '.cm-act-open', function () {
        openSheet();
    });
}

// ─── Settings panel ──────────────────────────────────────────────────────────

function populateProfiles() {
    const s = getSettings();
    try {
        const svc = SillyTavern.getContext().ConnectionManagerRequestService;
        if (!svc || typeof svc.handleDropdown !== 'function') return;
        const select = document.getElementById('cm_profile');
        if (select) {
            svc.handleDropdown(select);
            if (s.profileId) select.value = s.profileId;
        }
        const consultSelect = document.getElementById('cm_consult_profile');
        if (consultSelect) {
            svc.handleDropdown(consultSelect, s.consultProfileId || '');
            consultSelect.value = s.consultProfileId || '';
        }
    } catch (e) { warn('populateProfiles failed:', e); }
}

function syncSourcePanels() {
    const s = getSettings();
    const map = { profile: 'cm_profile_wrap', openai: 'cm_openai_wrap', ollama: 'cm_ollama_wrap' };
    for (const [key, id] of Object.entries(map)) {
        const el = document.getElementById(id);
        if (el) el.style.display = (s.connectionSource === key) ? 'block' : 'none';
    }
    if (s.connectionSource === 'profile') populateProfiles();
}

function syncSettingsForm() {
    const s = getSettings();
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    const chk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = !!v; };
    chk('cm_enabled', s.enabled);
    chk('cm_dynamic_prompts', s.dynamicPrompts);
    set('cm_setup_mode', s.setupPromptMode);
    chk('cm_ghost', s.ghostVisuals);
    set('cm_injection', s.injectionMethod);
    set('cm_tail', s.keepTailMessages);
    set('cm_threshold', s.sceneThresholdTokens);
    set('cm_turns', s.sceneTurnLimit);
    set('cm_budget', s.memoryBudgetTokens);
    set('cm_fold', s.foldCharThreshold);
    set('cm_resp_len', s.summarizerResponseLength);
    set('cm_source', s.connectionSource);
    set('cm_oai_url', s.openaiUrl);
    set('cm_oai_key', s.openaiKey);
    set('cm_oai_model', s.openaiModel);
    set('cm_ollama_url', s.ollamaUrl);
    set('cm_ollama_model', s.ollamaModel);
    set('cm_writer_sys', s.writerSystemPrompt);
    set('cm_writer_user', s.writerUserPrompt);
    set('cm_fold_user', s.foldUserPrompt);
    set('cm_wfold_user', s.worldFoldUserPrompt);
    syncSourcePanels();
    populateProfiles();
}

function bindSettings() {
    const num = (id, key) => {
        $(document).on('input', `#${id}`, function () {
            const v = parseInt($(this).val(), 10);
            if (Number.isFinite(v) && v >= 0) { getSettings()[key] = v; saveSettings(); updateUI(); }
        });
    };
    const txt = (id, key) => {
        $(document).on('input', `#${id}`, function () {
            getSettings()[key] = $(this).val();
            saveSettings();
        });
    };
    $(document).on('change', '#cm_enabled', function () {
        getSettings().enabled = $(this).prop('checked');
        saveSettings(); updateUI();
    });
    $(document).on('change', '#cm_dynamic_prompts', function () {
        getSettings().dynamicPrompts = $(this).prop('checked');
        lastRegisteredBlock = null;
        saveSettings(); updateUI();
    });
    $(document).on('change', '#cm_setup_mode', function () {
        getSettings().setupPromptMode = $(this).val();
        saveSettings(); updateUI();
    });
    $(document).on('change', '#cm_ghost', function () {
        getSettings().ghostVisuals = $(this).prop('checked');
        saveSettings(); updateUI();
    });
    $(document).on('change', '#cm_injection', function () {
        getSettings().injectionMethod = $(this).val();
        lastRegisteredBlock = null; // force re-registration under the new mode
        saveSettings(); updateUI();
        toastr.info(`注入方式を「${$(this).val() === 'extension' ? '拡張プロンプトブロック' : 'インターセプター'}」に切り替えました`, 'Living Cast');
    });
    num('cm_tail', 'keepTailMessages');
    num('cm_threshold', 'sceneThresholdTokens');
    num('cm_turns', 'sceneTurnLimit');
    num('cm_budget', 'memoryBudgetTokens');
    num('cm_fold', 'foldCharThreshold');
    num('cm_resp_len', 'summarizerResponseLength');
    txt('cm_oai_url', 'openaiUrl');
    txt('cm_oai_key', 'openaiKey');
    txt('cm_oai_model', 'openaiModel');
    txt('cm_ollama_url', 'ollamaUrl');
    txt('cm_ollama_model', 'ollamaModel');
    txt('cm_writer_sys', 'writerSystemPrompt');
    txt('cm_writer_user', 'writerUserPrompt');
    txt('cm_fold_user', 'foldUserPrompt');
    txt('cm_wfold_user', 'worldFoldUserPrompt');
    $(document).on('change', '#cm_source', function () {
        getSettings().connectionSource = $(this).val();
        saveSettings();
        syncSourcePanels();
    });
    $(document).on('change', '#cm_profile', function () {
        getSettings().profileId = $(this).val();
        saveSettings();
    });
    $(document).on('change', '#cm_consult_profile', function () {
        getSettings().consultProfileId = $(this).val();
        saveSettings();
    });
}

// ─── Init ────────────────────────────────────────────────────────────────────

function initLivingCast() {
    jQuery(async () => {
        const ctx = SillyTavern.getContext();
        try {
            const html = await ctx.renderExtensionTemplateAsync('third-party/Extension-LivingCast', 'settings');
            $('#extensions_settings2').append(html);
        } catch (e) {
            warn('settings template failed to load:', e);
        }
        try { buildFabAndSheet(); } catch (e) { noteError('buildFabAndSheet', e); }
        try { buildWandMenuEntry(); } catch (e) { noteError('buildWandMenuEntry', e); }
        // The quick bar above the send form was removed in v2.5.0; clean
        // up an element left over from an older version in this session.
        document.getElementById('cm-sendbtns')?.remove();
        try { bindSettings(); } catch (e) { noteError('bindSettings', e); }
        try { bindActions(); } catch (e) { noteError('bindActions', e); }
        try { syncSettingsForm(); } catch (e) { noteError('syncSettingsForm', e); }
        // Watchdog: recreate UI elements if ST's startup removes them.
        let cmWatchTries = 0;
        const cmWatch = setInterval(() => {
            cmWatchTries++;
            if (!document.getElementById("cm-float") || !document.getElementById("cm-loc-float")
                || !document.getElementById("cm-consult-float") || !document.getElementById("cm-consult-panel")) {
                try { buildFabAndSheet(); } catch (e) { noteError('watchdog/buildFabAndSheet', e); }
            }
            if (!document.getElementById('cm-wand-entry')) {
                try { buildWandMenuEntry(); } catch (e) { /* menu may not exist yet */ }
            }
            reportDiag();
            if (cmWatchTries >= 60) clearInterval(cmWatch);
        }, 1000);
        reportDiag();
        const et = ctx.eventTypes;
        ctx.eventSource.on(et.MESSAGE_RECEIVED, onMessageReceived);
        ctx.eventSource.on(et.CHAT_CHANGED, onChatChanged);
        if (et.CHARACTER_MESSAGE_RENDERED) ctx.eventSource.on(et.CHARACTER_MESSAGE_RENDERED, () => setTimeout(applyGhostStyles, 0));
        if (et.USER_MESSAGE_RENDERED) ctx.eventSource.on(et.USER_MESSAGE_RENDERED, () => setTimeout(applyGhostStyles, 0));
        if (et.MESSAGE_DELETED) ctx.eventSource.on(et.MESSAGE_DELETED, onChatChanged);
        if (et.MESSAGE_EDITED) ctx.eventSource.on(et.MESSAGE_EDITED, onChatChanged);
        if (et.MESSAGE_SWIPED) ctx.eventSource.on(et.MESSAGE_SWIPED, onChatChanged);
        onChatChanged();
        log('initialized');
    });
}

if (typeof jQuery !== 'undefined' && typeof window !== 'undefined') {
    initLivingCast();
}

// Node export for the logic test harness (no-op in the browser).
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        parseBlocks, stripBlocks, applyBlock, participantsForRange,
        recomputePresence, parseWriterOutput, emptyStore, getCharacter,
        presentNames, characterNames, entryBoundaries, profileOneLiner,
        cleanModelText, assembleBlock, writeMemoriesForRange, advanceApplied,
        matchCharacterName, normalizeName, extractJsonCandidates, repairJsonStrings,
        rewindLastWrite, unwrapBodyText, renameCharacter, getLocation, locationNames, matchLocationName,
        describeBlock,
        countTextsTotal, ghostTarget, ghostAllNow, refreshExtensionPrompt,
        getTokenCountSource: () => tokenCountSource,
        resetTokenCounterState: () => { tokenFailUntil = 0; tokenCountSource = 'server'; },
        getStore, getSettings, markAppliedMessages, maybeWriteScene,
        buildDynamicPrompt, buildSetupPrompt, parseSetupDraft, sanitizeSetupDraft, applySetupDraft, extractSetupDraft, startSetup, skipSetup,
        applyStateDelta, applyAgendaUpdate, applyThreadUpdates,
        relationshipBand, relationshipStateText, ensureCharacterShape, defaultCharacterState, inferInitialState,
        getLastInjected: () => lastInjected,
    };
}

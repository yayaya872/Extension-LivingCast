/**
 * Living Cast — relationship state, living-world threads and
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
const VERSION = '0.4.3';
const SETUP_PHASE_ENABLED = true; // story-outline setup phase

function log(...args) { console.log(LOG_PREFIX, ...args); }
function warn(...args) { console.warn(LOG_PREFIX, ...args); }

const lcErrors = [];
function noteError(where, e) {
    const msg = (e && e.message) ? e.message : String(e);
    lcErrors.push(`${where}: ${msg}`);
    warn(where, e);
    reportDiag();
}
function reportDiag() {
    const el = (typeof document !== 'undefined') ? document.getElementById('lc_diag') : null;
    if (!el) return;
    const fabEl = document.getElementById("lc-launcher");
    const wand = document.getElementById('lc-wand-entry') ? 'OK' : 'NG';
    let geo = '';
    try {
        if (fabEl) {
            const r = fabEl.getBoundingClientRect();
            const cs = getComputedStyle(fabEl);
            geo = ` | launcherRect=${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`
                + ` disp=${cs.display} vis=${cs.visibility} pos=${cs.position}`;
        }
        geo += ` | popup=${lcPopupOpen ? 'open' : 'closed'}`;
        geo += ` | win=${window.innerWidth}x${window.innerHeight}`;
    } catch { /* diag must never throw */ }
    el.textContent = `diag v${VERSION}: launcher=${fabEl ? 'OK' : 'NG'} app=${lcAppEl ? 'OK' : 'NG'} wand=${wand}`
        + (lcErrors.length ? ` | errors: ${lcErrors.slice(-3).join(' ; ')}` : ' | errors: none')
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

<story_outline_state>
{{story_state}}
</story_outline_state>

Write the memory records for this scene as JSON with exactly this shape:
{"world": "...", "memories": {"<participant name>": "...", ...}, "states": {"<participant name>": {"familiarity": 0, "trust": 0, "affection": 0, "desire": 0, "wariness": 0, "intimacy": 0, "stage": "...", "stance": "...", "boundary": "...", "evidence": "..."}}, "agendas": {"<participant name>": {"want": "...", "protect": "...", "nextMove": "...", "problem": "..."}}, "threads": [{"title": "...", "owner": "...", "detail": "...", "heatDelta": 0, "nextTrigger": "...", "status": "active"}], "story": {"flags": [{"label": "...", "value": "...", "detail": "...", "status": "active"}], "branchConditions": [{"label": "...", "status": "pending|met|missed"}], "chapter": {"advance": false, "status": "stay|complete|derailed", "branchTaken": "...", "result": "...", "nextChapterTitle": "...", "reviseRemaining": []}, "endings": [{"title": "...", "status": "possible|locked|reached|closed"}]}}

Rules:
- "world": objective, shared facts only — what happened, where, when; decisions and promises anyone present could know; changes to places, items or ongoing situations; unresolved threads. Short markdown lines, no dialogue quotes. If nothing world-level changed, use "".
- "memories": one entry per participant listed above, keyed by their name copied character-for-character from the participants list — do not add readings, spaces, honorifics or surnames that are not in the listed name. Write what THAT character personally experienced: what they saw, heard, were told, felt, decided, misunderstood, or are now suspicious / hopeful / afraid about. Subjective, first-person viewpoint ("I ...") in brief markdown lines. A character can only remember things they were present for — never give them knowledge from outside this scene. If a participant was present but nothing notable happened to them, use "".
- Keep every entry tight: only what would change how that character acts later. No atmosphere, no prose retelling.
- "states": relationship DELTAS for participants only, based on evidence in this scene. Each numeric delta is normally between -10 and +8. Familiarity rises with shared time; trust and affection require earned events, not compliments alone; desire can rise while wariness also rises. A first meeting must not jump to lover-level intimacy. Respectful restraint after a refusal can raise trust; pushing after a refusal raises wariness and lowers trust. "stage" is the current relationship stage in Japanese, "stance" is how they now regard the player and must not run ahead of the numeric axes (low trust/affection or high wariness cannot become seeking intimacy in one scene), "boundary" is the physical / emotional distance they currently accept, and "evidence" is the concrete reason for the change. Omit a participant from "states" when nothing changed.
- "agendas": update only when the scene changed what a participant wants, protects, plans to do next, or is troubled by. Keep each field to one short Japanese line. The nextMove must be something the character can initiate themselves.
- "threads": update or create only causal living-world threads: suspicion, promises, deadlines, third parties acting off-screen, rumors, risks. heatDelta is -20..+20. Do not invent random incidents. Mark a thread "resolved" only when this scene actually resolved it. Use [] when nothing changed.
- "story": judge the current chapter from evidence in this scene, not from affection numbers alone. Update flags and branchConditions when choices, boundaries, promises, secrets, evidence, deadlines, relationship state, or threads changed them. Set chapter.advance=true only when the chapter goal or turning point has actually resolved and a branch was taken; ordinary progress stays in the chapter. If the player derailed the outline, use status "derailed" and provide reviseRemaining as replacement upcoming chapters (title, goal, conflict, turningPoint, branchConditions, nextCandidates, holdback). Update ending status only when its condition materially changed. Omit story or use empty arrays when there is no outline or nothing changed.`,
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
    launcherLeft: null,
    launcherTop: null,
    iconLeft: null, // legacy launcher position from v0.1.0
    iconTop: null,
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
        story: emptyStory(),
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
        consult: [],            // legacy data kept for migration compatibility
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
    if (!Array.isArray(ch.aliases)) ch.aliases = [];
    ch.aliases = [...new Set(ch.aliases.map(x => String(x || '').trim()).filter(Boolean))];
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


function emptyStory() {
    return {
        title: '', premise: '', theme: '',
        chapters: [], currentChapterId: '',
        endings: [], flags: [], branchHistory: [],
        status: 'active',
    };
}

function sanitizeBranchCondition(raw) {
    if (!raw || typeof raw !== 'object') {
        const label = String(raw || '').trim();
        return label ? { id: newId(), label, condition: '', status: 'pending' } : null;
    }
    const label = String(raw.label || raw.title || raw.condition || '').trim();
    if (!label) return null;
    return {
        id: String(raw.id || newId()),
        label,
        condition: String(raw.condition || '').trim(),
        status: ['pending', 'met', 'missed'].includes(raw.status) ? raw.status : 'pending',
    };
}

function sanitizeChapter(raw, index = 0) {
    if (!raw || typeof raw !== 'object') return null;
    const title = String(raw.title || '').trim() || `第${index + 1}章`;
    return {
        id: String(raw.id || newId()),
        title,
        goal: String(raw.goal || '').trim(),
        conflict: String(raw.conflict || '').trim(),
        turningPoint: String(raw.turningPoint || raw.turning_point || '').trim(),
        branchConditions: (Array.isArray(raw.branchConditions) ? raw.branchConditions : [])
            .map(sanitizeBranchCondition).filter(Boolean).slice(0, 8),
        nextCandidates: sanitizeStringArray(raw.nextCandidates, 6),
        holdback: String(raw.holdback || '').trim(),
        status: ['upcoming', 'current', 'completed', 'skipped'].includes(raw.status) ? raw.status : 'upcoming',
        branchTaken: String(raw.branchTaken || '').trim(),
        result: String(raw.result || '').trim(),
    };
}

function sanitizeEnding(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const title = String(raw.title || raw.name || '').trim();
    if (!title) return null;
    return {
        id: String(raw.id || newId()),
        title,
        condition: String(raw.condition || '').trim(),
        requirements: String(raw.requirements || '').trim(),
        avoid: !!raw.avoid,
        epilogue: String(raw.epilogue || '').trim(),
        status: ['possible', 'locked', 'reached', 'closed'].includes(raw.status) ? raw.status : 'possible',
    };
}

function sanitizeStoryFlag(raw) {
    if (!raw || typeof raw !== 'object') {
        const label = String(raw || '').trim();
        return label ? { id: newId(), label, value: '', detail: '', status: 'active', updated: Date.now() } : null;
    }
    const label = String(raw.label || raw.title || raw.name || '').trim();
    if (!label) return null;
    return {
        id: String(raw.id || newId()),
        label,
        value: String(raw.value ?? '').trim(),
        detail: String(raw.detail || '').trim(),
        status: raw.status === 'resolved' ? 'resolved' : 'active',
        updated: Number(raw.updated) || Date.now(),
    };
}

function sanitizeStory(raw) {
    const story = { ...emptyStory(), ...(raw && typeof raw === 'object' ? raw : {}) };
    story.title = String(story.title || '').trim();
    story.premise = String(story.premise || '').trim();
    story.theme = String(story.theme || '').trim();
    story.chapters = (Array.isArray(story.chapters) ? story.chapters : [])
        .map((ch, i) => sanitizeChapter(ch, i)).filter(Boolean).slice(0, 12);
    story.endings = (Array.isArray(story.endings) ? story.endings : [])
        .map(sanitizeEnding).filter(Boolean).slice(0, 8);
    story.flags = (Array.isArray(story.flags) ? story.flags : [])
        .map(sanitizeStoryFlag).filter(Boolean).slice(0, 30);
    story.branchHistory = (Array.isArray(story.branchHistory) ? story.branchHistory : [])
        .filter(x => x && typeof x === 'object')
        .map(x => ({
            chapterId: String(x.chapterId || ''),
            chapterTitle: String(x.chapterTitle || ''),
            branch: String(x.branch || ''),
            result: String(x.result || ''),
            ts: Number(x.ts) || Date.now(),
        })).slice(-30);
    story.status = story.status === 'completed' ? 'completed' : 'active';
    let current = story.chapters.find(ch => ch.id === story.currentChapterId && ch.status === 'current')
        || story.chapters.find(ch => ch.status === 'current');
    if (!current && story.status !== 'completed') {
        current = story.chapters.find(ch => ch.status === 'upcoming') || null;
        if (current) current.status = 'current';
    }
    for (const ch of story.chapters) {
        if (current && ch.id !== current.id && ch.status === 'current') ch.status = 'upcoming';
    }
    story.currentChapterId = current ? current.id : '';
    return story;
}

function ensureStoryShape(store) {
    if (!store) return emptyStory();
    store.story = sanitizeStory(store.story);
    return store.story;
}

function currentChapter(store) {
    const story = ensureStoryShape(store);
    return story.chapters.find(ch => ch.id === story.currentChapterId) || null;
}

function storyProgressText(store) {
    const story = ensureStoryShape(store);
    if (!story.chapters.length) return '章立てなし';
    const done = story.chapters.filter(ch => ch.status === 'completed').length;
    const current = currentChapter(store);
    return current ? `${current.title}（${done + 1}/${story.chapters.length}）` : `完了（${done}/${story.chapters.length}）`;
}

function applyStoryUpdate(store, update) {
    if (!store || !update || typeof update !== 'object') return false;
    const story = ensureStoryShape(store);
    if (!story.chapters.length && !story.endings.length) return false;
    let changed = false;

    for (const rawFlag of (Array.isArray(update.flags) ? update.flags : [])) {
        const incoming = sanitizeStoryFlag(rawFlag);
        if (!incoming) continue;
        const existing = story.flags.find(f => f.id === incoming.id || f.label === incoming.label);
        if (existing) {
            existing.value = incoming.value || existing.value;
            existing.detail = incoming.detail || existing.detail;
            existing.status = incoming.status;
            existing.updated = Date.now();
        } else {
            story.flags.push(incoming);
        }
        changed = true;
    }

    const chapter = story.chapters.find(ch => ch.id === story.currentChapterId) || null;
    const conditionUpdates = Array.isArray(update.branchConditions) ? update.branchConditions : [];
    if (chapter) {
        for (const raw of conditionUpdates) {
            if (!raw || typeof raw !== 'object') continue;
            const target = chapter.branchConditions.find(c =>
                (raw.id && c.id === raw.id) || (raw.label && c.label === raw.label));
            if (target && ['pending', 'met', 'missed'].includes(raw.status)) {
                target.status = raw.status;
                changed = true;
            }
        }
    }

    for (const rawEnding of (Array.isArray(update.endings) ? update.endings : [])) {
        if (!rawEnding || typeof rawEnding !== 'object') continue;
        const ending = story.endings.find(e =>
            (rawEnding.id && e.id === rawEnding.id) || (rawEnding.title && e.title === rawEnding.title));
        if (ending && ['possible', 'locked', 'reached', 'closed'].includes(rawEnding.status)) {
            ending.status = rawEnding.status;
            changed = true;
            if (ending.status === 'reached') story.status = 'completed';
        }
    }

    const chapterUpdate = (update.chapter && typeof update.chapter === 'object') ? update.chapter : {};
    const shouldAdvance = chapter && (chapterUpdate.advance === true
        || chapterUpdate.status === 'complete' || chapterUpdate.status === 'completed'
        || chapterUpdate.status === 'derailed');
    if (shouldAdvance) {
        chapter.status = 'completed';
        chapter.branchTaken = String(chapterUpdate.branchTaken || chapterUpdate.branch || '').trim() || chapter.branchTaken;
        chapter.result = String(chapterUpdate.result || '').trim() || chapter.result;
        story.branchHistory.push({
            chapterId: chapter.id,
            chapterTitle: chapter.title,
            branch: chapter.branchTaken,
            result: chapter.result,
            ts: Date.now(),
        });
        changed = true;

        if (Array.isArray(chapterUpdate.reviseRemaining) && chapterUpdate.reviseRemaining.length) {
            const kept = story.chapters.filter(ch => ch.status === 'completed' || ch.status === 'skipped');
            const revised = chapterUpdate.reviseRemaining
                .map((ch, i) => sanitizeChapter({ ...ch, status: 'upcoming' }, kept.length + i))
                .filter(Boolean).slice(0, 10);
            if (revised.length) story.chapters = [...kept, ...revised];
        }

        let next = null;
        if (story.status !== 'completed') {
            next = story.chapters.find(ch => ch.status === 'upcoming'
                && ((chapterUpdate.nextChapterId && ch.id === chapterUpdate.nextChapterId)
                    || (chapterUpdate.nextChapterTitle && ch.title === chapterUpdate.nextChapterTitle)))
                || story.chapters.find(ch => ch.status === 'upcoming'
                    && chapter.nextCandidates.includes(ch.title))
                || story.chapters.find(ch => ch.status === 'upcoming')
                || null;
        }
        if (next) {
            next.status = 'current';
            story.currentChapterId = next.id;
        } else {
            story.currentChapterId = '';
            if (!story.chapters.some(ch => ch.status === 'upcoming')) story.status = 'completed';
        }
    } else if (chapter && typeof chapterUpdate.result === 'string' && chapterUpdate.result.trim()) {
        chapter.result = chapterUpdate.result.trim();
        changed = true;
    }

    if (changed) store.story = sanitizeStory(story);
    return changed;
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


function establishedIntimacy(ch) {
    ensureCharacterShape(ch);
    const s = ch.state;
    return /夫婦|恋人|婚約者/.test(s.stage || '')
        && /成立している|受け入れている/.test(s.boundary || '')
        && s.intimacy >= 45;
}

function intimacyGate(ch) {
    ensureCharacterShape(ch);
    const s = ch.state;
    if (establishedIntimacy(ch)) return 'open';
    if (s.intimacy < 20 || s.trust < 25 || s.affection < 15 || s.wariness >= 40) return 'closed';
    if (s.intimacy < 45 || s.trust < 45 || s.wariness >= 30) return 'hesitant';
    return 'open';
}

function intimacyGateText(ch) {
    const gate = intimacyGate(ch);
    if (gate === 'closed') {
        return '現在の受容判定: 身体的・性的な接近はまだ受け入れない。強く抱き寄せられたり迫られたりしたら、固まる・押し返す・距離を取る・理由を言って止めるのが自然。内心が少し揺れたり相手を意識したりするのはよいが、身を委ねる、もっと強く求める、性的に同意する反応にはならない。拒否や保留の理由と、次の交流へつながる糸は残す。';
    }
    if (gate === 'hesitant') {
        return '現在の受容判定: 軽い接触は状況次第だが、性的な接近にはまだ迷い・条件・保留が先に立つ。欲求があっても、信頼・家庭・立場・発覚リスクへの計算が反応を止めたり遅らせたりする。';
    }
    return '現在の受容判定: 身体的親密さは関係として成立し始めている。ただし、その場の事情や体調で「今はだめ」と言うことはある。成立した距離を毎回ゼロから交渉し直さない。';
}

function stanceContradictsState(ch, stance) {
    if (!stance) return false;
    if (intimacyGate(ch) !== 'closed') return false;
    return /親密さを求め|寄り添ってほしい|身を委ね|求めている|安心し、|安心して|甘えたい|抱かれたい|受け入れたい/.test(stance);
}

function sanitizeRelationshipText(ch) {
    ensureCharacterShape(ch);
    let changed = false;
    if (stanceContradictsState(ch, ch.state.stance)) {
        ch.state.stance = 'まだ距離を測っている。安心しきってはおらず、私的な接近には慎重';
        changed = true;
    }
    if (intimacyGate(ch) === 'closed' && /親密|恋人|愛人|身体を許/.test(ch.state.stage || '') && !establishedIntimacy(ch)) {
        ch.state.stage = ch.state.familiarity >= 20 ? '顔見知り' : '初対面';
        changed = true;
    }
    return changed;
}

function relationshipStateText(name, ch) {
    ensureCharacterShape(ch);
    sanitizeRelationshipText(ch);
    const s = ch.state;
    const lines = [
        `関係段階: ${s.stage || '未設定'}`,
        `親しさ: ${relationshipBand('familiarity', s.familiarity)}／信頼: ${relationshipBand('trust', s.trust)}／好意: ${relationshipBand('affection', s.affection)}`,
        `欲求: ${relationshipBand('desire', s.desire)}／警戒: ${relationshipBand('wariness', s.wariness)}／身体的距離: ${relationshipBand('intimacy', s.intimacy)}`,
    ];
    if (s.stance) lines.push(`主人公への姿勢: ${s.stance}`);
    if (s.boundary) lines.push(`現在の境界線: ${s.boundary}`);
    lines.push(intimacyGateText(ch));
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
    if (sanitizeRelationshipText(ch)) changed = true;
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

function hasOpenChat() {
    try {
        const ctx = SillyTavern.getContext();
        if (!ctx || !Array.isArray(ctx.chat)) return false;
        if (ctx.chatId !== undefined && ctx.chatId !== null && String(ctx.chatId) !== '') return true;
        if (ctx.groupId !== undefined && ctx.groupId !== null && String(ctx.groupId) !== '') return true;
        // Older contexts may not expose chatId; a loaded chat has messages
        // and a selected character, while the no-chat screen has neither.
        return ctx.chat.length > 0 && (ctx.characterId !== undefined && ctx.characterId !== null || !!ctx.name2);
    } catch (e) { return false; }
}

function peekStore() {
    try {
        const ctx = SillyTavern.getContext();
        const store = ctx?.chatMetadata?.[MODULE];
        return store && typeof store === 'object' ? store : null;
    } catch (e) { return null; }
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
    ensureStoryShape(store);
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
    for (const ch of Object.values(store.characters)) { ensureCharacterShape(ch); sanitizeRelationshipText(ch); }
    mergeDuplicateCharacters(store);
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
            boundaries: [], milestones: [], aliases: [],
            present: false, created: Date.now(), updated: Date.now(),
        };
    }
    return store.characters[name];
}


function isNameVariant(shortName, longName) {
    const short = normalizeName(shortName);
    const long = normalizeName(longName);
    return short.length >= 2 && long.length > short.length && long.endsWith(short);
}

function canonicalCharacterName(store, name, profile = '') {
    if (!store?.characters || !name) return null;
    if (store.characters[name]) return name;
    const normalized = normalizeName(name);
    const names = characterNames(store);
    for (const existing of names) {
        const ch = store.characters[existing];
        ensureCharacterShape(ch);
        if (normalizeName(existing) === normalized) return existing;
        if (ch.aliases.some(alias => normalizeName(alias) === normalized)) return existing;
    }
    const variants = names.filter(existing =>
        isNameVariant(existing, name) || isNameVariant(name, existing)
        || (profile && normalizeName(profile).includes(normalizeName(existing)) && isNameVariant(existing, name)));
    if (variants.length === 1) return variants[0];
    if (variants.length > 1) {
        // Prefer an exact given-name suffix match with the longest record;
        // ambiguous same-given-name families are not merged by guesswork.
        const suffix = variants.filter(existing => isNameVariant(existing, name) || isNameVariant(name, existing));
        if (suffix.length === 1) return suffix[0];
    }
    return null;
}

function resolveCharacter(store, name, options = {}) {
    const rawName = String(name || '').trim();
    if (!rawName) return null;
    const existingName = canonicalCharacterName(store, rawName, options.profile || '');
    if (!existingName) {
        if (options.create === false) return null;
        getCharacter(store, rawName);
        return rawName;
    }
    if (existingName === rawName) return existingName;
    const existing = store.characters[existingName];
    ensureCharacterShape(existing);
    if (!existing.aliases.includes(rawName)) existing.aliases.push(rawName);
    // Prefer the full name as the canonical record: 恵美 -> 佐山恵美.
    if (isNameVariant(existingName, rawName)) {
        renameCharacter(store, existingName, rawName);
        const merged = store.characters[rawName];
        ensureCharacterShape(merged);
        if (!merged.aliases.includes(existingName)) merged.aliases.push(existingName);
        return rawName;
    }
    return existingName;
}

function mergeDuplicateCharacters(store) {
    if (!store?.characters) return false;
    let changed = false;
    let guard = 0;
    while (guard++ < 50) {
        const names = characterNames(store);
        let pair = null;
        for (const shortName of names) {
            const matches = names.filter(longName => longName !== shortName && isNameVariant(shortName, longName));
            if (matches.length === 1) {
                pair = [shortName, matches[0]];
                break;
            }
        }
        if (!pair) break;
        const [shortName, longName] = pair;
        renameCharacter(store, shortName, longName);
        const merged = store.characters[longName];
        if (merged) {
            ensureCharacterShape(merged);
            if (!merged.aliases.includes(shortName)) merged.aliases.push(shortName);
        }
        changed = true;
    }
    return changed;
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
        if (!dst.profile || src.profile.length > dst.profile.length) dst.profile = src.profile;
        ensureCharacterShape(dst); ensureCharacterShape(src);
        const development = (ch) => STATE_AXES.reduce((sum, axis) => sum + (axis === 'wariness' ? 0 : ch.state[axis]), 0)
            + ch.memories.length * 20 + (ch.state.stage && ch.state.stage !== '初対面' ? 30 : 0);
        if (development(src) > development(dst)) dst.state = src.state;
        for (const key of Object.keys(defaultAgenda())) {
            if (!dst.agenda[key] && src.agenda[key]) dst.agenda[key] = src.agenda[key];
        }
        dst.aliases = [...new Set([...dst.aliases, ...src.aliases, oldName])].filter(x => x !== newName);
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
            const canonical = resolveCharacter(store, block.name);
            const ch = getCharacter(store, canonical);
            if (!ch.present) {
                ch.present = true;
                ch.updated = Date.now();
            }
            store.presence.push({ index, name: canonical, action: 'login' });
            return true;
        }
        case 'logout': {
            if (!block.name) return false;
            const canonical = resolveCharacter(store, block.name);
            const ch = getCharacter(store, canonical);
            if (ch.present) {
                ch.present = false;
                ch.updated = Date.now();
            }
            store.presence.push({ index, name: canonical, action: 'logout' });
            return true;
        }
        case 'character': {
            if (!block.name) return false;
            const canonical = resolveCharacter(store, block.name, { profile: block.profile || '' });
            const ch = getCharacter(store, canonical);
            ch.profile = block.profile || ch.profile;
            ensureCharacterShape(ch);
            ch.state = inferInitialState(ch.profile, ch.state);
            ch.updated = Date.now();
            // Being introduced means being on stage.
            if (!ch.present) {
                ch.present = true;
                store.presence.push({ index, name: canonical, action: 'login' });
            }
            return true;
        }
        case 'rename': {
            if (!block.name || !block.newName) return false;
            const canonical = canonicalCharacterName(store, block.name) || block.name;
            return renameCharacter(store, canonical, block.newName);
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
            const canonical = resolveCharacter(store, block.name);
            const ch = getCharacter(store, canonical);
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
    const canonical = canonicalCharacterName(store, key);
    if (canonical) return canonical;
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

async function callSubModelOnce(systemPrompt, userPrompt, maxTokens) {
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
                    max_tokens: maxTokens || s.summarizerResponseLength || undefined,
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
                responseLength: maxTokens || s.summarizerResponseLength || undefined,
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

async function callSubModel(systemPrompt, userPrompt, maxTokens) {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const raw = await callSubModelOnce(systemPrompt, userPrompt, maxTokens);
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
                const story = (obj.story && typeof obj.story === 'object' && !Array.isArray(obj.story)) ? obj.story : null;
                if (!world && Object.keys(memories).length === 0 && Object.keys(states).length === 0 && threads.length === 0 && !story) continue;
                return { world, memories, states, agendas, threads, story };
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
function storyJudgeText(store) {
    const story = ensureStoryShape(store);
    if (!story.chapters.length && !story.endings.length) return '(no story outline)';
    const chapter = currentChapter(store);
    const lines = [];
    if (story.title) lines.push(`Story: ${story.title}`);
    if (story.premise) lines.push(`Premise: ${story.premise}`);
    if (story.theme) lines.push(`Theme: ${story.theme}`);
    if (chapter) {
        lines.push(`Current chapter: ${chapter.title}`);
        if (chapter.goal) lines.push(`Goal: ${chapter.goal}`);
        if (chapter.conflict) lines.push(`Conflict: ${chapter.conflict}`);
        if (chapter.turningPoint) lines.push(`Turning point: ${chapter.turningPoint}`);
        if (chapter.holdback) lines.push(`Holdback: ${chapter.holdback}`);
        if (chapter.branchConditions.length) {
            lines.push('Branch conditions: ' + chapter.branchConditions.map(c => `${c.label} [${c.status}]${c.condition ? ` (${c.condition})` : ''}`).join(' | '));
        }
        if (chapter.nextCandidates.length) lines.push(`Next candidates: ${chapter.nextCandidates.join(' | ')}`);
    }
    const upcoming = story.chapters.filter(ch => ch.status === 'upcoming').map(ch => ch.title);
    if (upcoming.length) lines.push(`Upcoming chapters: ${upcoming.join(' | ')}`);
    if (story.flags.length) {
        lines.push('Flags: ' + story.flags.map(f => `${f.label}=${f.value || f.status}${f.detail ? ` (${f.detail})` : ''}`).join(' | '));
    }
    if (story.endings.length) {
        lines.push('Endings: ' + story.endings.map(e => `${e.title} [${e.status}] condition=${e.condition} requirements=${e.requirements}`).join(' | '));
    }
    return lines.join('\n');
}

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

    let userPrompt = s.writerUserPrompt
        .replaceAll('{{player_name}}', playerName())
        .replaceAll('{{participants}}', participants.length ? participants.join(', ') : '(no named participants — write world memory only, with an empty memories object)')
        .replaceAll('{{world_so_far}}', worldSoFarText(store) || '(none yet)')
        .replaceAll('{{current_state}}', currentStateText(store, participants))
        .replaceAll('{{story_state}}', storyJudgeText(store))
        .replaceAll('{{story_txt}}', passage);
    if (!s.writerUserPrompt.includes('{{story_state}}') && ensureStoryShape(store).chapters.length) {
        userPrompt += `\n\n<story_outline_state>\n${storyJudgeText(store)}\n</story_outline_state>\nAlso include a "story" object in the JSON: {"flags":[{"label":"...","value":"...","detail":"...","status":"active"}],"branchConditions":[{"label":"...","status":"pending|met|missed"}],"chapter":{"advance":false,"status":"stay|complete|derailed","branchTaken":"...","result":"...","nextChapterTitle":"...","reviseRemaining":[]},"endings":[{"title":"...","status":"possible|locked|reached|closed"}]}. Advance the chapter only when its goal or turning point actually resolved in this scene. If derailed, provide replacement upcoming chapters in reviseRemaining.`;
    }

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
        applyStoryUpdate(store, parsed.story);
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
    if (!store || isWorking || (SETUP_PHASE_ENABLED && store.phase === 'setup')) return false;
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
    updateLauncher();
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
            el.classList.toggle('lc-ghost', on);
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
    if (!store || (SETUP_PHASE_ENABLED && store.phase === 'setup')) return false;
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
- 物語の骨格として5〜8章の章立てを作る。各章には章題、目的、中心の葛藤、転換点、分岐条件、次章候補、早すぎる解決を防ぐ条件を持たせる。
- 結末候補を3〜5本作る。各結末には到達条件、必要な関係状態やフラグ、避けたい結末かどうか、エピローグの方向を持たせる。
- 章立ては台本ではなく羅針盤にする。会話や選択の過程は固定せず、拒否・失敗・想定外も別ルートとして前進できる分岐にする。
- 分岐は好感度の数値だけで決めず、選択、信頼、警戒、境界、約束、秘密、証拠、期限、進行中の糸を材料にする。
- 開始場面を1つ提案する。主人公が自然に動き出せて、主要キャラの自主性が見える場面にする。
- 提案は読みやすい日本語で、世界／主人公／キャラ／場所／章立て／各章の分岐／結末候補／進行中の糸／開始場面に分ける。
- 登録用ブロックやJSONは出さない。確定登録は拡張の「この設定で開始」ボタンが行う。
- ユーザーが修正を出したら、変更点だけでなく、影響を受ける関係・場所・開始場面も整合させる。`;
}


function buildIntimacyGatePrompt(store) {
    const lines = [];
    for (const name of presentNames(store)) {
        const ch = store.characters[name];
        ensureCharacterShape(ch);
        sanitizeRelationshipText(ch);
        const gate = intimacyGate(ch);
        if (gate === 'open') continue;
        const s = ch.state;
        const values = `好意${s.affection}・信頼${s.trust}・警戒${s.wariness}・身体的距離${s.intimacy}`;
        if (gate === 'closed') {
            lines.push(`- ${name}（${values}）: 身体的・性的な接近はまだ受け入れない。抱き寄せる、迫る、触れるなどの行動には、固まる／押し返す／距離を取る／理由を言って止める反応を必ず入れる。内心の揺れや意識はよいが、身を委ねる、甘い声で求める、「もっと」と言う、性的に同意する描写は禁止。`);
        } else {
            lines.push(`- ${name}（${values}）: 軽い接触は状況次第。性的な接近には迷い・条件・保留を先に出し、欲求だけで即同意させない。`);
        }
    }
    if (!lines.length) return '';
    return `[Living Cast — acceptance gate, highest priority for this reply]
次の判定は、場面のエロさ、主人公の力強さ、キャラの姿勢文、過去の溶けた描写より優先する。判定に反する受容描写を書かないこと。
${lines.join('\n')}
拒否・保留でも場面は止めない。理由をキャラらしく言わせ、次の交流につながる糸や代替案を残すこと。`;
}

function buildDynamicPrompt(store) {
    if (!store) return '';
    if (SETUP_PHASE_ENABLED && store.phase === 'setup') return buildSetupPrompt();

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
Use exact registered names. A short name and full name for the same person are one character: if the roster has 恵美 and the full name 佐山恵美 becomes known, use 佐山恵美 thereafter and never register them separately. A day change, time skip, or move ends the scene: in the first reply of the new scene, log out everyone absent and log in everyone newly present. Do not narrate or mention these blocks.`);

    if (!store.worldSetting) {
        parts.push(`[World registration]
The world concept is not registered yet. When the premise is clear, emit it once, keeping it to the concept and initial setup only:
<!-- livingcast world start
...world concept in Japanese markdown...
livingcast world end -->`);
    }

    if (names.length === 0 || present.length === 0) {
        parts.push(`[Character registration]
When a named character first actually appears and participates, emit their profile before their first lines. This also logs them in. Write the profile in Japanese markdown with: full name and called name, age and position, appearance, personality, speech, life and background, relationship to {{user}}, current goal, what they protect, boundary or inner conflict, and secret/problem. The Name line contains the full name when known; otherwise only the name normally used in chat. Never create a second profile for a short/full-name variant of a registered character.
<!-- livingcast character start
Name: Character Name
...profile...
livingcast character end -->
Never recreate a profile for a registered character. If a lasting change is revealed, emit the full updated profile again.`);
    } else {
        parts.push(`[Character registration — compact]
If a genuinely new named character first participates, emit a profile block before their first lines: <!-- livingcast character start / Name: full name when known, otherwise called name / Japanese profile covering age, position, appearance, personality, speech, life, relationship to {{user}}, goal, protected thing, boundary/conflict, secret/problem / livingcast character end -->. Never recreate a registered character.`);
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
- The per-character acceptance judgment in <living_cast> overrides erotic tone, physical strength, and any stance sentence. When it says physical/sexual approach is not yet accepted, the character must freeze, push back, create distance, refuse, or set a clear condition; inner wavering or awareness is allowed, but melting, asking for more, or sexual consent is not. A forceful embrace does not create desire or consent. If {{user}}'s narration presumes the character melts, correct it through the character's actual reaction.
- A stranger or lightly acquainted character does not suddenly accept intimate escalation merely because the scene is erotic in tone, unless the established premise says that relationship already exists. Conversely, once intimacy or a boundary is established, do not renegotiate it from zero every time; only present circumstances can make them say "not now".
- If {{user}} pushes after a clear refusal, wariness and consequences rise. If {{user}} respects it, trust can grow. Acceptance should come from the character's own desire, trust, or decision, not passive compliance.
- Characters have their own wants, protected things, problems, and next moves. When the scene allows, let them initiate, invite, probe, refuse, leave, contact someone, or solve part of a problem themselves instead of only reacting or handing the problem back. Do not force an agenda beat into every reply.
- Do not end every reply by asking {{user}} to choose between two actions. End in dialogue or action unless a real branch point needs a question.`);

    const chapter = currentChapter(store);
    if (chapter) {
        parts.push(`[Story outline — current chapter]
The chapter outline is a compass, not a script. Move the scene naturally toward the current chapter goal and turning point through character autonomy, choices, relationship state, flags, and living-world threads. Watch the branch conditions in <living_cast>; let refusal, failure, and derailment become valid routes instead of forcing the planned route. Do not resolve the holdback early, do not explain the outline, and do not present branches as a binary menu. A chapter ends only when its goal or turning point actually resolves; ordinary progress stays in the chapter.`);
    }

    if (ripeThreads.length) {
        parts.push(`[Living world — ripe thread]
One causal thread is ripe. Let it surface only through a natural trace when the scene timing fits: a message, a visit, evidence, a changed plan, a deadline, or someone acting on what they know. Surface at most one thread, do not invent a random incident, and do not force it into an intimate or unrelated beat if a scene transition is the natural place. Suspicion and risk accumulate; a good excuse cools the moment but does not reset the baseline.`);
    }

    const gatePrompt = buildIntimacyGatePrompt(store);
    if (gatePrompt) parts.push(gatePrompt);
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
            const gate = ch.present ? intimacyGate(ch) : '';
            return `- ${n} — ${ch.present ? 'ON STAGE' : 'off stage'}${gate && gate !== 'open' ? ` — acceptance:${gate}` : ''}${one ? ` — ${one}` : ''}`;
        }).join('\n');
        sections.push({ key: 'roster', text: `## Cast roster\n${roster}`, priority: 0 });
    }

    // World setting from blocks — static reference, always included.
    if (store.worldSetting) {
        sections.push({ key: 'worldSetting', text: `## World\n${store.worldSetting}`, priority: 1 });
    }

    const story = ensureStoryShape(store);
    const chapter = currentChapter(store);
    if (chapter) {
        const lines = [`## Current chapter: ${chapter.title}`];
        if (story.title) lines.push(`Story: ${story.title}`);
        if (chapter.goal) lines.push(`Goal: ${chapter.goal}`);
        if (chapter.conflict) lines.push(`Conflict: ${chapter.conflict}`);
        if (chapter.turningPoint) lines.push(`Turning point approaching: ${chapter.turningPoint}`);
        if (chapter.branchConditions.length) {
            lines.push('Branch conditions to watch:');
            for (const c of chapter.branchConditions) {
                lines.push(`- [${c.status}] ${c.label}${c.condition ? `: ${c.condition}` : ''}`);
            }
        }
        if (chapter.holdback) lines.push(`Do not resolve yet: ${chapter.holdback}`);
        const activeFlags = story.flags.filter(f => f.status === 'active');
        if (activeFlags.length) {
            lines.push('Route flags: ' + activeFlags.map(f => `${f.label}${f.value ? `=${f.value}` : ''}`).join(' | '));
        }
        const isFinalChapter = !story.chapters.some(ch => ch.status === 'upcoming');
        if (isFinalChapter && story.endings.length) {
            lines.push('Possible endings now in reach:');
            for (const e of story.endings.filter(x => x.status === 'possible' || x.status === 'locked')) {
                lines.push(`- ${e.title}: ${e.condition}${e.requirements ? ` / ${e.requirements}` : ''}`);
            }
        }
        sections.push({ key: 'storyChapter', text: lines.join('\n'), priority: 1 });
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

    // On-stage relationship state is structural and must survive budget
    // truncation; profiles and memories are the expendable part.
    for (const name of presentNames(store)) {
        const ch = store.characters[name];
        sections.push({
            key: `relationship:${name}`,
            text: `### ${name} — relationship and acceptance\n${relationshipStateText(name, ch)}`,
            priority: 0,
        });
        const parts = [`### ${name}`];
        if (ch.profile) parts.push(ch.profile);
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
    const data = (SETUP_PHASE_ENABLED && store.phase === 'setup') ? '' : await assembleBlock(store, budgetTokens);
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
        // One-shot GM instruction armed by setup or another feature: rides
        // on this generation only, appended at the very end of the
        // prompt, and never becomes a chat message.
        if (store.pendingInstruction && !(SETUP_PHASE_ENABLED && store.phase === 'setup')) {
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
    if (!hasOpenChat() || !store || store.phase !== 'undecided' || storeHasStoryData(store)) return false;
    try {
        const { chat } = SillyTavern.getContext();
        return Array.isArray(chat) && chat.length <= 2;
    } catch (e) { return false; }
}

function startSetup() {
    if (!SETUP_PHASE_ENABLED || !hasOpenChat()) return false;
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
    const story = sanitizeStory(obj.story || {
        title: obj.storyTitle, premise: obj.premise, theme: obj.theme,
        chapters: obj.chapters, endings: obj.endings, flags: obj.flags,
    });
    const draft = {
        story,
        worldSetting: String(obj.worldSetting || '').trim().slice(0, 6000),
        currentLocation: String(obj.currentLocation || '').trim(),
        openingScene: String(obj.openingScene || '').trim().slice(0, 3000),
        characters, locations, threads,
        createdAt: Date.now(),
    };
    if (!draft.worldSetting && characters.length === 0 && locations.length === 0 && story.chapters.length === 0) return null;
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
        const res = await ctx.generateRaw({ prompt: userPrompt, systemPrompt, responseLength: 9000 });
        return extractText(res);
    }
    return callSubModel(systemPrompt, userPrompt, 9000);
}

async function extractSetupDraft() {
    if (!SETUP_PHASE_ENABLED) return false;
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
{"story":{"title":"...","premise":"...","theme":"...","chapters":[{"title":"第1章 ...","goal":"...","conflict":"...","turningPoint":"...","branchConditions":[{"label":"...","condition":"...","status":"pending"}],"nextCandidates":["第2章 ..."],"holdback":"...","status":"upcoming"}],"endings":[{"title":"...","condition":"...","requirements":"...","avoid":false,"epilogue":"...","status":"possible"}],"flags":[{"label":"...","value":"...","detail":"...","status":"active"}]},"worldSetting":"...","currentLocation":"...","openingScene":"...","characters":[{"name":"called name","profile":"Japanese markdown profile","present":true,"state":{"familiarity":0,"trust":0,"affection":0,"desire":0,"wariness":0,"intimacy":0,"stage":"...","stance":"...","boundary":"...","evidence":"..."},"agenda":{"want":"...","protect":"...","nextMove":"...","problem":"..."},"boundaries":["..."],"milestones":["..."]}],"locations":[{"name":"...","detail":"Japanese markdown detail"}],"threads":[{"title":"...","owner":"...","detail":"...","heat":0,"nextTrigger":"...","status":"active"}]}

Rules:
- Use the latest corrected version when the conversation revised an earlier proposal.
- Fill reasonable details that the proposal established; do not invent a different story.
- 2-4 main characters and 3-6 locations unless the user explicitly asked otherwise.
- Character name is only the name normally used in chat. Profile includes age/position, appearance, personality, speech, life/background, relationship to the player, goal, protected thing, boundary/conflict, and secret/problem.
- State numbers are 0-100. For a first meeting, familiarity/trust/affection/intimacy stay low and wariness is normally 45-70. For an established lover/spouse/premise relationship, set the numbers to that premise instead. Desire may differ from affection and intimacy.
- present=true only for characters in the opening scene.
- Threads are causal living-world threads already in motion, heat 0-100. Do not add random incidents.
- Story outline: 5-8 chapters unless the user asked otherwise. Each chapter needs goal, conflict, turningPoint, 1-4 branchConditions, nextCandidates using exact later chapter titles, and holdback (what must not resolve too early).
- Endings: 3-5 candidates with condition, requirements, avoid flag, and epilogue direction. Do not make one ending mandatory; branches must remain reachable through choices, relationship state, flags, and threads.
- The outline is a compass, not a script. Preserve refusal, failure, and derailment as valid routes.
- openingScene is a concrete instruction for the first story reply, in Japanese.`;
        const raw = await callSetupExtractor(systemPrompt, userPrompt);
        const draft = parseSetupDraft(raw);
        if (!draft) {
            toastr.error(`設定データを作れませんでした${lastWriterError ? `: ${lastWriterError}` : ''}`, 'Living Cast');
            return false;
        }
        store.setupDraft = draft;
        saveStore();
        openLivingCast('setup');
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
    if (!SETUP_PHASE_ENABLED) return false;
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
        const canonical = resolveCharacter(store, item.name, { profile: item.profile || '' });
        const ch = getCharacter(store, canonical);
        ch.profile = item.profile || ch.profile;
        ch.present = !!item.present;
        ch.state = item.state;
        sanitizeRelationshipText(ch);
        ch.agenda = item.agenda;
        ch.boundaries = item.boundaries || [];
        ch.milestones = item.milestones || [];
        ensureCharacterShape(ch);
        ch.updated = Date.now();
        if (ch.present) store.presence.push({ index: end, name: canonical, action: 'login' });
    }
    store.threads = (draft.threads || []).map(sanitizeThread).filter(Boolean);
    store.story = sanitizeStory(draft.story || emptyStory());
    store.openingScene = draft.openingScene || '';
    store.phase = 'active';
    store.setupRange = { start: Math.max(0, store.setupRange?.start || 0), end };
    store.setupHiddenRange = { ...store.setupRange };
    store.setupDraft = null;
    store.parsedUpTo = Math.max(store.parsedUpTo, end);
    store.writtenUpTo = Math.max(store.writtenUpTo, end);
    store.appliedUpTo = Math.max(store.appliedUpTo, end);
    if (store.openingScene) {
        store.pendingInstruction = `Begin the story now with this opening scene. Do not explain the setup or outline. Follow the current chapter as a compass, not a script. Declare the current place and any entering characters with Living Cast blocks.\n${store.openingScene}`;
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
        if (lcPopupInstance && typeof lcPopupInstance.complete === 'function') lcPopupInstance.complete(1);
        else if (lcPopupInstance && typeof lcPopupInstance.close === 'function') lcPopupInstance.close();
    } catch (e) { /* user can close the sheet manually */ }
    toastr.success('設定を登録しました。送信すると開始場面が始まります', 'Living Cast');
    return true;
}

function renderSetupBanner() {
    if (!SETUP_PHASE_ENABLED) {
        if (typeof document !== 'undefined') document.getElementById('lc-setup-banner')?.remove();
        return;
    }
    if (typeof document === 'undefined') return;
    const s = getSettings();
    const store = hasOpenChat() ? peekStore() : null;
    let el = document.getElementById('lc-setup-banner');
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
        el.id = 'lc-setup-banner';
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
    const signature = `${SillyTavern.getContext().chatId || ''}:${inSetup ? `setup:${setupBusy ? 'busy' : 'ready'}` : 'ask'}`;
    if (el.dataset.signature === signature) return;
    el.dataset.signature = signature;
    if (inSetup) {
        el.innerHTML = `
            <span class="lc-setup-label">設定中</span>
            <div class="lc-setup-btns">
                <button type="button" class="lc-setup-primary" data-setup-act="finish" ${setupBusy ? 'disabled' : ''}>${setupBusy ? '作成中…' : 'この設定で開始'}</button>
                <button type="button" data-setup-act="cancel">中止</button>
            </div>`;
    } else {
        el.innerHTML = `
            <span class="lc-setup-label">章立てを作る？</span>
            <div class="lc-setup-btns">
                <button type="button" class="lc-setup-primary" data-setup-act="start">設定</button>
                <button type="button" data-setup-act="skip" aria-label="通常開始">通常</button>
                <button type="button" data-setup-act="never" aria-label="このカードでは聞かない">×</button>
            </div>`;
    }
}

// ─── Dedicated UI ────────────────────────────────────────────────────────────
// One launcher, one app sheet, five tabs. The memory/state/world logic above
// is the engine; everything from here down is Living Cast's own interface.

let lcAppEl = null;
let lcPopupOpen = false;
let lcPopupInstance = null;
let lcTab = 'story'; // 'story' | 'cast' | 'memory' | 'world' | 'settings'
let storyBusy = false;
let lcSelectedChar = null;
let lcSelectedLoc = null;
let lcMemoryFilter = 'world';
let lcInjectionView = null;

const LC_TABS = [
    ['story', '物語'],
    ['cast', 'キャラ'],
    ['memory', '記憶'],
    ['world', '世界'],
    ['settings', '設定'],
];

function phaseLabel(phase) {
    return { undecided: '未開始', setup: '設定中', active: '本編', skipped: '本編' }[phase] || '本編';
}

function statusText() {
    const store = hasOpenChat() ? peekStore() : null;
    if (!store) return 'チャットが開かれていません';
    const names = characterNames(store);
    const present = presentNames(store).length;
    const est = tokenCountSource === 'estimate' ? '（概算）' : '';
    let tok;
    if (lastTokenEstimate >= 0 && lastInjectedTokens >= 0) {
        tok = `送信 ≈ ${lastTokenEstimate + lastInjectedTokens} tok${est}`;
    } else if (lastTokenEstimate >= 0) {
        tok = `履歴 ≈ ${lastTokenEstimate} tok${est}`;
    } else {
        tok = '履歴 ≈ ? tok';
    }
    const unwritten = lastUnwrittenEstimate >= 0 ? `未書込 ≈ ${lastUnwrittenEstimate} tok` : '';
    const work = isWorking ? ' · 記憶を作成中…' : setupBusy ? ' · 設定を作成中…' : storyBusy ? ' · 章立てを組み替え中…' : '';
    const err = lastWriterError ? ` · ⚠️ ${lastWriterError}` : '';
    const drop = lastDroppedNote ? ` · ⚠️ ${lastDroppedNote}` : '';
    return `${storyProgressText(store)} ／ ${tok}${unwritten ? ` ／ ${unwritten}` : ''} ／ 登場中 ${present}/${names.length} ／ 書込 ${store.writtenUpTo}・反映 ${store.appliedUpTo}${work}${err}${drop}`;
}

function buildLauncherAndApp() {
    buildAppContent();
    buildLauncher();
}

function buildLauncher() {
    if (document.getElementById('lc-launcher')) return;
    const el = document.createElement('div');
    el.id = 'lc-launcher';
    el.innerHTML = `
        <button class="lc-launcher-btn" type="button" title="Living Cast を開く" aria-label="Living Cast を開く">
            <span class="lc-launcher-face">📖</span>
            <span class="lc-launcher-spinner" hidden></span>
            <span class="lc-launcher-badge" hidden>0</span>
        </button>`;
    document.body.appendChild(el);
    applyLauncherPosition(el);
    bindLauncherDrag(el);
    updateLauncher();
}

function applyLauncherPosition(el) {
    const s = getSettings();
    const left = Number.isFinite(s.launcherLeft) ? s.launcherLeft : s.iconLeft;
    const top = Number.isFinite(s.launcherTop) ? s.launcherTop : s.iconTop;
    if (Number.isFinite(left) && Number.isFinite(top)
        && left > -40 && left < window.innerWidth - 16
        && top >= 0 && top < window.innerHeight - 16) {
        el.style.left = `${left}px`;
        el.style.top = `${top}px`;
        return;
    }
    el.style.left = '10px';
    el.style.top = '54px';
}

function bindLauncherDrag(el) {
    let startX = 0, startY = 0, origLeft = 0, origTop = 0, dragging = false, moved = false;
    el.addEventListener('pointerdown', (e) => {
        const rect = el.getBoundingClientRect();
        startX = e.clientX; startY = e.clientY;
        origLeft = rect.left; origTop = rect.top;
        dragging = true; moved = false;
        try { el.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
    });
    el.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const dx = e.clientX - startX, dy = e.clientY - startY;
        if (Math.abs(dx) + Math.abs(dy) > 6) moved = true;
        if (!moved) return;
        const left = Math.max(0, Math.min(window.innerWidth - 56, origLeft + dx));
        const top = Math.max(0, Math.min(window.innerHeight - 56, origTop + dy));
        el.style.left = `${left}px`;
        el.style.top = `${top}px`;
    });
    const finish = () => {
        if (!dragging) return;
        dragging = false;
        if (moved) {
            const rect = el.getBoundingClientRect();
            const s = getSettings();
            s.launcherLeft = Math.round(rect.left);
            s.launcherTop = Math.round(rect.top);
            saveSettings();
        } else {
            openLivingCast();
        }
    };
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', () => { dragging = false; });
}

function updateLauncher() {
    const s = getSettings();
    const store = hasOpenChat() ? peekStore() : null;
    const el = document.getElementById('lc-launcher');
    if (!el) return;
    const badge = el.querySelector('.lc-launcher-badge');
    if (badge) {
        if (SETUP_PHASE_ENABLED && store?.phase === 'setup') {
            badge.textContent = '!';
            badge.hidden = false;
        } else {
            const present = store ? presentNames(store).length : 0;
            badge.textContent = String(present);
            badge.hidden = present === 0;
        }
    }
    const face = el.querySelector('.lc-launcher-face');
    const spinner = el.querySelector('.lc-launcher-spinner');
    if (face) face.hidden = isWorking || setupBusy || storyBusy;
    if (spinner) spinner.hidden = !(isWorking || setupBusy || storyBusy);
    el.style.opacity = s.enabled ? '1' : '0.45';
}

function buildWandMenuEntry() {
    if (document.getElementById('lc-wand-entry')) return;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;
    const entry = document.createElement('div');
    entry.id = 'lc-wand-entry';
    entry.className = 'list-group-item flex-container flexGap5 interactable';
    entry.innerHTML = '<div class="fa-solid fa-masks-theater extensionsMenuExtensionButton"></div><span>Living Cast</span>';
    entry.addEventListener('click', () => {
        openLivingCast();
        const btn = document.getElementById('extensionsMenuButton');
        if (btn) btn.click();
    });
    menu.appendChild(entry);
}

function buildAppContent() {
    if (lcAppEl) return lcAppEl;
    const el = document.createElement('div');
    el.className = 'lc-app';
    el.addEventListener('click', onAppClick);
    el.addEventListener('input', onAppInput);
    el.addEventListener('change', onAppChange);
    lcAppEl = el;
    return el;
}

function openLivingCast(tab) {
    if (tab === 'ops' || tab === 'setup') tab = 'story';
    if (tab && LC_TABS.some(([key]) => key === tab)) lcTab = tab;
    const el = buildAppContent();
    renderApp(true);
    if (lcPopupOpen) return;
    try {
        const ctx = SillyTavern.getContext();
        lcPopupOpen = true;
        const popup = new ctx.Popup(el, ctx.POPUP_TYPE.TEXT, '', {
            wide: true,
            large: true,
            okButton: '閉じる',
            allowVerticalScrolling: true,
            onClose: () => { lcPopupOpen = false; lcPopupInstance = null; },
        });
        lcPopupInstance = popup;
        popup.show();
    } catch (e) {
        lcPopupOpen = false;
        noteError('openLivingCast/popup', e);
        toastr.error('Living Cast: ポップアップを開けませんでした。');
    }
}

// Compatibility name used by setup extraction.
function openSheet(tab) { openLivingCast(tab); }

function encName(name) { return encodeURIComponent(name); }
function decName(v) { try { return decodeURIComponent(v || ''); } catch (e) { return v || ''; } }
function formatDate(ts) {
    try {
        const d = new Date(ts);
        return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    } catch (e) { return ''; }
}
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
        parts.push(`<div class="lc-orig-msg"><div class="lc-orig-name">${escapeHtml(name)}</div><div class="lc-orig-text">${escapeHtml(m.mes)}</div></div>`);
    }
    return parts.join('') || '<div class="lc-empty">原文が見つかりませんでした</div>';
}

function miniBar(label, value, color) {
    const v = clampNumber(value, 0, 100, 0);
    return `
        <div class="lc-mini">
            <span>${label}</span>
            <span class="lc-mini-track"><span class="lc-mini-fill" style="width:${v}%;background:${color}"></span></span>
            <b>${v}</b>
        </div>`;
}

function entryHtml(entry, kind, name) {
    const live = entry.end <= (getStore()?.appliedUpTo ?? -1);
    return `
    <article class="lc-card lc-entry" data-kind="${kind}" data-id="${entry.id}" data-name="${name ? encName(name) : ''}">
        <div class="lc-entry-head">
            <span>msg ${entry.start}–${entry.end} · ${formatDate(entry.ts)}</span>
            <span class="lc-pill ${live ? 'lc-pill-mint' : 'lc-pill-amber'}">${live ? '反映中' : '記録済み'}</span>
        </div>
        <div class="lc-entry-text mes_text">${renderMd(entry.text, name || '')}</div>
        <div class="lc-actions">
            <button class="lc-btn lc-btn-quiet" type="button" data-act="entry-orig">原文を見る</button>
            <button class="lc-btn lc-btn-danger" type="button" data-act="entry-del">削除</button>
        </div>
        <div class="lc-orig" hidden></div>
    </article>`;
}

function setupDraftHtml(store) {
    const d = store.setupDraft;
    if (!d) return '';
    const chars = d.characters.map((c) => {
        const st = c.state || {};
        return `<div class="lc-draft-row"><b>${escapeHtml(c.name)}</b><span>${escapeHtml(st.stage || '初対面')}</span><small>親${st.familiarity ?? 0} 信${st.trust ?? 0} 好${st.affection ?? 0} 欲${st.desire ?? 0} 警${st.wariness ?? 0} 距${st.intimacy ?? 0}</small></div>`;
    }).join('');
    const locs = d.locations.map((l) => `<span class="lc-chip">${escapeHtml(l.name)}</span>`).join('');
    const threads = d.threads.map((t) => `<div class="lc-draft-row"><b>${escapeHtml(t.title)}</b><span>熱量 ${t.heat}</span></div>`).join('');
    const story = sanitizeStory(d.story || emptyStory());
    const chapters = story.chapters.map((ch, i) => `
        <div class="lc-draft-chapter">
            <b>${escapeHtml(ch.title)}</b>
            ${ch.goal ? `<span>目的: ${escapeHtml(ch.goal)}</span>` : ''}
            ${ch.conflict ? `<span>葛藤: ${escapeHtml(ch.conflict)}</span>` : ''}
            ${ch.branchConditions.length ? `<small>分岐: ${ch.branchConditions.map(c => escapeHtml(c.label)).join('／')}</small>` : ''}
        </div>`).join('');
    const endings = story.endings.map((e) => `<div class="lc-draft-row"><b>${escapeHtml(e.title)}</b><span>${e.avoid ? '避けたい結末' : '結末候補'}</span><small>${escapeHtml(e.condition || '')}</small></div>`).join('');
    return `
    <section class="lc-card lc-card-accent">
        <div class="lc-section-head"><h3>登録内容の確認</h3><span class="lc-pill lc-pill-mint">未登録</span></div>
        <p class="lc-copy">${escapeHtml(d.worldSetting || '世界設定なし')}</p>
        <h4>キャラクター</h4>${chars || '<p class="lc-empty">なし</p>'}
        <h4>場所</h4><div class="lc-chips">${locs || '<span class="lc-empty">なし</span>'}</div>
        <h4>章立て</h4>${chapters || '<p class="lc-empty">なし</p>'}
        <h4>結末候補</h4>${endings || '<p class="lc-empty">なし</p>'}
        <h4>進行中の糸</h4>${threads || '<p class="lc-empty">なし</p>'}
        <h4>開始場面</h4><p class="lc-copy">${escapeHtml(d.openingScene || 'なし')}</p>
        <div class="lc-actions lc-actions-stack">
            <button class="lc-btn lc-btn-primary" type="button" data-act="setup-apply">この内容で登録して開始</button>
            <button class="lc-btn" type="button" data-act="setup-revise">修正に戻る</button>
        </div>
    </section>`;
}


function chapterStatusLabel(status) {
    return { current: '現在章', upcoming: '予定', completed: '完了', skipped: '見送り' }[status] || status;
}
function conditionStatusLabel(status) {
    return { pending: '未判定', met: '成立', missed: '不成立' }[status] || status;
}
function endingStatusLabel(status) {
    return { possible: '候補', locked: '接近中', reached: '到達', closed: '閉じた' }[status] || status;
}

function storyViewHtml(store) {
    const story = ensureStoryShape(store);
    const chapter = currentChapter(store);
    const hasData = storeHasStoryData(store);
    let setupHero = '';
    if (store.phase === 'setup') {
        setupHero = `
        <section class="lc-hero">
            <span class="lc-pill lc-pill-violet">設定フェーズ中</span>
            <h2>構想から、章立てと分岐を作る。</h2>
            <p>チャットで希望を送ると、世界・キャラ・場所・章立て・各章の分岐・結末候補・開始場面を提案します。直したい所はそのまま返信してください。</p>
            <button class="lc-btn lc-btn-primary lc-btn-large" type="button" data-act="setup-finish" ${setupBusy ? 'disabled' : ''}>${setupBusy ? '登録内容を作成中…' : 'この設定で開始'}</button>
            <button class="lc-btn lc-btn-quiet" type="button" data-act="setup-cancel">設定フェーズを中止</button>
        </section>`;
    } else if (!story.chapters.length && !hasData) {
        setupHero = `
        <section class="lc-hero">
            <span class="lc-pill lc-pill-amber">新規チャット</span>
            <h2>設定フェーズに入りますか？</h2>
            <p>漠然とした構想から、キャラ・場所・5〜8章の章立て・分岐・結末候補まで作ります。過程は自由で、章立ては羅針盤として使います。</p>
            <button class="lc-btn lc-btn-primary lc-btn-large" type="button" data-act="setup-start">設定を始める</button>
            <div class="lc-actions">
                <button class="lc-btn" type="button" data-act="setup-skip">通常開始</button>
                <button class="lc-btn lc-btn-quiet" type="button" data-act="setup-never">このカードでは聞かない</button>
            </div>
        </section>`;
    }

    const done = story.chapters.filter(ch => ch.status === 'completed').length;
    const progress = story.chapters.length ? Math.round((done / story.chapters.length) * 100) : 0;
    const currentHtml = chapter ? `
    <section class="lc-card lc-card-accent lc-current-chapter">
        <div class="lc-section-head">
            <div><span class="lc-pill lc-pill-mint">現在章</span><h2>${escapeHtml(chapter.title)}</h2></div>
            <b>${done + 1}/${story.chapters.length}</b>
        </div>
        <div class="lc-progress"><span style="width:${progress}%"></span></div>
        ${chapter.goal ? `<p class="lc-copy"><b>目的</b><br>${escapeHtml(chapter.goal)}</p>` : ''}
        ${chapter.conflict ? `<p class="lc-copy"><b>葛藤</b><br>${escapeHtml(chapter.conflict)}</p>` : ''}
        ${chapter.turningPoint ? `<p class="lc-copy"><b>転換点</b><br>${escapeHtml(chapter.turningPoint)}</p>` : ''}
        ${chapter.holdback ? `<p class="lc-copy lc-holdback"><b>まだ解決しない</b><br>${escapeHtml(chapter.holdback)}</p>` : ''}
        <h4>分岐条件</h4>
        <div class="lc-condition-list">
            ${chapter.branchConditions.map(c => `
            <button class="lc-condition is-${c.status}" type="button" data-act="story-condition" data-id="${escapeHtml(c.id)}">
                <span><b>${escapeHtml(c.label)}</b>${c.condition ? `<small>${escapeHtml(c.condition)}</small>` : ''}</span>
                <em>${conditionStatusLabel(c.status)}</em>
            </button>`).join('') || '<p class="lc-empty">分岐条件はありません</p>'}
        </div>
        <details class="lc-details">
            <summary>現在章を編集</summary>
            <label class="lc-field"><span>章題</span><input class="lc-input" id="lc-chapter-title" value="${escapeHtml(chapter.title)}"></label>
            <label class="lc-field"><span>目的</span><textarea class="lc-textarea" id="lc-chapter-goal" rows="2">${escapeHtml(chapter.goal)}</textarea></label>
            <label class="lc-field"><span>葛藤</span><textarea class="lc-textarea" id="lc-chapter-conflict" rows="2">${escapeHtml(chapter.conflict)}</textarea></label>
            <label class="lc-field"><span>転換点</span><textarea class="lc-textarea" id="lc-chapter-turning" rows="2">${escapeHtml(chapter.turningPoint)}</textarea></label>
            <label class="lc-field"><span>まだ解決しないこと</span><textarea class="lc-textarea" id="lc-chapter-holdback" rows="2">${escapeHtml(chapter.holdback)}</textarea></label>
            <button class="lc-btn lc-btn-primary" type="button" data-act="story-chapter-save">現在章を保存</button>
        </details>
        <div class="lc-actions lc-actions-stack">
            <button class="lc-btn" type="button" data-act="story-advance">この章を終えて次へ</button>
            <button class="lc-btn" type="button" data-act="story-revise" ${storyBusy ? 'disabled' : ''}>${storyBusy ? '組み替え中…' : '残りの章立てを組み替える'}</button>
        </div>
    </section>` : (story.chapters.length ? `
    <section class="lc-card lc-card-accent"><span class="lc-pill lc-pill-mint">物語完了</span><h2>${escapeHtml(story.title || '章立てを終えました')}</h2><p class="lc-copy">結末候補と分岐履歴を確認できます。</p></section>` : '');

    const chaptersHtml = story.chapters.length ? `
    <section class="lc-card">
        <div class="lc-section-head"><h3>章立て</h3><span class="lc-pill">${done}/${story.chapters.length} 完了</span></div>
        <div class="lc-chapter-list">
        ${story.chapters.map(ch => `
            <article class="lc-chapter is-${ch.status}">
                <div class="lc-chapter-head"><b>${escapeHtml(ch.title)}</b><span class="lc-pill ${ch.status === 'current' ? 'lc-pill-mint' : ch.status === 'completed' ? 'lc-pill-violet' : ''}">${chapterStatusLabel(ch.status)}</span></div>
                ${ch.goal ? `<p>${escapeHtml(ch.goal)}</p>` : ''}
                ${ch.branchTaken ? `<small>分岐: ${escapeHtml(ch.branchTaken)}</small>` : ''}
                ${ch.result ? `<small>${escapeHtml(ch.result)}</small>` : ''}
                ${ch.status === 'upcoming' ? `<button class="lc-btn lc-btn-quiet" type="button" data-act="story-chapter-delete" data-id="${escapeHtml(ch.id)}">この予定章を削除</button>` : ''}
            </article>`).join('')}
        </div>
        <details class="lc-details">
            <summary>章を追加</summary>
            <label class="lc-field"><span>章題</span><input class="lc-input" id="lc-new-chapter-title" placeholder="第${story.chapters.length + 1}章 ..."></label>
            <label class="lc-field"><span>目的</span><textarea class="lc-textarea" id="lc-new-chapter-goal" rows="2"></textarea></label>
            <label class="lc-field"><span>葛藤</span><textarea class="lc-textarea" id="lc-new-chapter-conflict" rows="2"></textarea></label>
            <button class="lc-btn lc-btn-primary" type="button" data-act="story-chapter-add">章を追加</button>
        </details>
    </section>` : `
    <section class="lc-card">
        <h3>章立てはまだありません</h3>
        <p class="lc-copy">通常開始でも遊べます。あとから章を手動で追加することもできます。</p>
        <label class="lc-field"><span>最初の章題</span><input class="lc-input" id="lc-new-chapter-title" placeholder="第1章 ..."></label>
        <label class="lc-field"><span>目的</span><textarea class="lc-textarea" id="lc-new-chapter-goal" rows="2"></textarea></label>
        <label class="lc-field"><span>葛藤</span><textarea class="lc-textarea" id="lc-new-chapter-conflict" rows="2"></textarea></label>
        <button class="lc-btn lc-btn-primary" type="button" data-act="story-chapter-add">章を追加</button>
    </section>`;

    const flagsHtml = `
    <section class="lc-card">
        <h3>ルートフラグ</h3>
        <div class="lc-flag-list">
        ${story.flags.map(f => `
            <div class="lc-flag ${f.status === 'resolved' ? 'is-resolved' : ''}">
                <span><b>${escapeHtml(f.label)}</b>${f.value ? `<small>${escapeHtml(f.value)}</small>` : ''}${f.detail ? `<small>${escapeHtml(f.detail)}</small>` : ''}</span>
                <button class="lc-btn lc-btn-quiet" type="button" data-act="story-flag-toggle" data-id="${escapeHtml(f.id)}">${f.status === 'resolved' ? '再開' : '解決'}</button>
                <button class="lc-btn lc-btn-danger" type="button" data-act="story-flag-delete" data-id="${escapeHtml(f.id)}">削除</button>
            </div>`).join('') || '<p class="lc-empty">フラグはありません</p>'}
        </div>
        <div class="lc-inline-form">
            <input class="lc-input" id="lc-new-flag-label" placeholder="フラグ名">
            <input class="lc-input" id="lc-new-flag-value" placeholder="値・状態">
            <button class="lc-btn lc-btn-primary" type="button" data-act="story-flag-add">追加</button>
        </div>
    </section>`;

    const endingsHtml = `
    <section class="lc-card">
        <h3>結末候補</h3>
        <div class="lc-ending-list">
        ${story.endings.map(e => `
            <article class="lc-ending is-${e.status}">
                <div class="lc-chapter-head"><b>${escapeHtml(e.title)}</b><span class="lc-pill ${e.status === 'reached' ? 'lc-pill-mint' : e.avoid ? 'lc-pill-amber' : ''}">${e.avoid ? '避けたい · ' : ''}${endingStatusLabel(e.status)}</span></div>
                ${e.condition ? `<p>${escapeHtml(e.condition)}</p>` : ''}
                ${e.requirements ? `<small>条件: ${escapeHtml(e.requirements)}</small>` : ''}
                ${e.epilogue ? `<small>エピローグ: ${escapeHtml(e.epilogue)}</small>` : ''}
                <label class="lc-field"><span>状態</span>
                    <select class="lc-input" data-ending-status="${escapeHtml(e.id)}">
                        ${['possible', 'locked', 'reached', 'closed'].map(v => `<option value="${v}" ${e.status === v ? 'selected' : ''}>${endingStatusLabel(v)}</option>`).join('')}
                    </select>
                </label>
            </article>`).join('') || '<p class="lc-empty">結末候補はありません</p>'}
        </div>
        <details class="lc-details">
            <summary>結末候補を追加</summary>
            <label class="lc-field"><span>結末名</span><input class="lc-input" id="lc-new-ending-title"></label>
            <label class="lc-field"><span>到達条件</span><textarea class="lc-textarea" id="lc-new-ending-condition" rows="2"></textarea></label>
            <button class="lc-btn lc-btn-primary" type="button" data-act="story-ending-add">結末候補を追加</button>
        </details>
    </section>`;

    const historyHtml = story.branchHistory.length ? `
    <section class="lc-card">
        <h3>分岐履歴</h3>
        ${story.branchHistory.slice().reverse().map(h => `<div class="lc-draft-row"><b>${escapeHtml(h.chapterTitle)}</b><span>${escapeHtml(h.branch || '分岐未記録')}</span><small>${escapeHtml(h.result || '')}</small></div>`).join('')}
    </section>` : '';

    return `
        ${setupHero}
        ${setupDraftHtml(store)}
        ${story.title || story.premise || story.theme ? `<section class="lc-card"><span class="lc-pill lc-pill-violet">物語</span><h2>${escapeHtml(story.title || '無題')}</h2>${story.premise ? `<p class="lc-copy">${escapeHtml(story.premise)}</p>` : ''}${story.theme ? `<p class="lc-copy"><b>主題</b><br>${escapeHtml(story.theme)}</p>` : ''}</section>` : ''}
        ${currentHtml}
        ${chaptersHtml}
        ${flagsHtml}
        ${endingsHtml}
        ${historyHtml}
        ${store.setupHiddenRange ? '<section class="lc-card"><button class="lc-btn" type="button" data-act="setup-unhide">隠した設定会話を戻す</button></section>' : ''}`;
}

async function reviseStoryOutline() {
    const store = getStore();
    if (!store || storyBusy) return false;
    const story = ensureStoryShape(store);
    if (!story.chapters.length) return false;
    storyBusy = true;
    updateUI();
    renderApp(true);
    try {
        const completed = story.chapters.filter(ch => ch.status === 'completed')
            .map(ch => `${ch.title}: ${ch.branchTaken || ch.result || '完了'}`).join('\n') || '(none)';
        const cast = characterNames(store).map(name => {
            const ch = store.characters[name];
            return `${name}: ${profileOneLiner(ch.profile)} state=${JSON.stringify(ch.state)} agenda=${JSON.stringify(ch.agenda)}`;
        }).join('\n') || '(none)';
        const systemPrompt = 'You revise the remaining chapters of a fictional roleplay outline. Output ONLY strict JSON. No preamble, no commentary, no code fences.';
        const userPrompt = `<story>\nTitle: ${story.title}\nPremise: ${story.premise}\nTheme: ${story.theme}\n</story>\n\n<completed_chapters>\n${completed}\n</completed_chapters>\n\n<current_outline_state>\n${storyJudgeText(store)}\n</current_outline_state>\n\n<cast>\n${cast}\n</cast>\n\n<world>\n${store.worldSetting}\n${worldSoFarText(store)}\n</world>\n\n<threads>\n${(store.threads || []).map(x => `${x.title} heat=${x.heat} ${x.detail}`).join('\n')}\n</threads>\n\nRevise only the chapters after the current chapter, based on what has actually happened. Keep the current chapter unchanged. Return JSON exactly as {"chapters":[{"title":"...","goal":"...","conflict":"...","turningPoint":"...","branchConditions":[{"label":"...","condition":"...","status":"pending"}],"nextCandidates":["..."],"holdback":"..."}],"endings":[{"title":"...","condition":"...","requirements":"...","avoid":false,"epilogue":"...","status":"possible"}]}. Use 2-7 remaining chapters and 3-5 endings. The outline is a compass, not a script; refusal, failure, and derailment remain valid routes.`;
        const raw = await callSetupExtractor(systemPrompt, userPrompt);
        const text = cleanModelText(raw).replace(/```(?:json)?/gi, '');
        let parsed = null;
        for (const candidate of extractJsonCandidates(text).reverse()) {
            try { parsed = JSON.parse(repairJsonStrings(candidate)); break; } catch { /* next */ }
        }
        const revised = (Array.isArray(parsed?.chapters) ? parsed.chapters : [])
            .map((ch, i) => sanitizeChapter({ ...ch, status: 'upcoming' }, i)).filter(Boolean);
        if (!revised.length) throw new Error('組み替え結果を読めませんでした');
        const kept = story.chapters.filter(ch => ch.status !== 'upcoming');
        story.chapters = [...kept, ...revised];
        const endings = (Array.isArray(parsed?.endings) ? parsed.endings : []).map(sanitizeEnding).filter(Boolean);
        if (endings.length) story.endings = endings;
        store.story = sanitizeStory(story);
        saveStore();
        toastr.success('残りの章立てを組み替えました', 'Living Cast');
        return true;
    } catch (e) {
        warn('story revision failed:', e);
        toastr.error(`章立ての組み替えエラー: ${e?.message || e}`, 'Living Cast');
        return false;
    } finally {
        storyBusy = false;
        updateUI();
        renderApp(true);
    }
}

function setupViewHtml(store) {
    const hasData = storeHasStoryData(store);
    let hero = '';
    if (store.phase === 'setup') {
        hero = `
        <section class="lc-hero">
            <span class="lc-pill lc-pill-violet">設定フェーズ中</span>
            <h2>漠然とした案を、遊べる設定に。</h2>
            <p>チャットで希望を送ると、世界・キャラ・場所・初期関係・進行中の糸・開始場面を提案します。直したい所はそのまま返信してください。</p>
            <button class="lc-btn lc-btn-primary lc-btn-large" type="button" data-act="setup-finish" ${setupBusy ? 'disabled' : ''}>${setupBusy ? '登録内容を作成中…' : 'この設定で開始'}</button>
            <button class="lc-btn lc-btn-quiet" type="button" data-act="setup-cancel">設定フェーズを中止</button>
        </section>`;
    } else if (store.phase === 'active' || hasData) {
        hero = `
        <section class="lc-hero">
            <span class="lc-pill lc-pill-mint">本編</span>
            <h2>設定は登録済みです。</h2>
            <p>キャラの関係は「キャラ」、世界の糸は「世界」で確認・調整できます。</p>
            <div class="lc-actions">
                <button class="lc-btn lc-btn-primary" type="button" data-act="tab" data-tab="cast">キャラを見る</button>
                <button class="lc-btn" type="button" data-act="tab" data-tab="world">世界を見る</button>
            </div>
        </section>`;
    } else {
        hero = `
        <section class="lc-hero">
            <span class="lc-pill lc-pill-amber">新規チャット</span>
            <h2>設定フェーズに入りますか？</h2>
            <p>「人妻の隣人と少しずつ仲良くなる話」くらいの案から、キャラと場所と初期関係まで補完します。</p>
            <button class="lc-btn lc-btn-primary lc-btn-large" type="button" data-act="setup-start">設定を始める</button>
            <div class="lc-actions">
                <button class="lc-btn" type="button" data-act="setup-skip">通常開始</button>
                <button class="lc-btn lc-btn-quiet" type="button" data-act="setup-never">このカードでは聞かない</button>
            </div>
        </section>`;
    }
    return `
        ${hero}
        ${setupDraftHtml(store)}
        <section class="lc-card">
            <h3>進め方</h3>
            <ol class="lc-steps">
                <li><b>提案</b><span>希望を送ると完成案が返る</span></li>
                <li><b>修正</b><span>年齢・性格・関係・場所をチャットで直す</span></li>
                <li><b>開始</b><span>確認画面で登録し、設定会話を本編から隠す</span></li>
            </ol>
            ${store.setupHiddenRange ? '<button class="lc-btn" type="button" data-act="setup-unhide">隠した設定会話を戻す</button>' : ''}
        </section>`;
}

const LC_AXES = [
    ['familiarity', '親しさ', '#55d6be'],
    ['trust', '信頼', '#9a8cff'],
    ['affection', '好意', '#ff7a6b'],
    ['desire', '欲求', '#f06a8a'],
    ['wariness', '警戒', '#f4bd62'],
    ['intimacy', '身体的距離', '#7cc7ff'],
];

function axisControlHtml(ch, axis, label, color) {
    const value = clampNumber(ch.state?.[axis], 0, 100, 0);
    return `
    <label class="lc-axis" style="--lc-axis:${color}">
        <span class="lc-axis-head"><b>${label}</b><span data-axis-band>${escapeHtml(relationshipBand(axis, value))}</span><output data-axis-value>${value}</output></span>
        <input type="range" min="0" max="100" step="1" value="${value}" data-axis="${axis}" aria-label="${label}">
    </label>`;
}

function castViewHtml(store) {
    const names = characterNames(store);
    if (lcSelectedChar && store.characters[lcSelectedChar]) {
        return characterDetailHtml(store, lcSelectedChar);
    }
    lcSelectedChar = null;
    const cards = names.map((name) => {
        const ch = store.characters[name];
        ensureCharacterShape(ch);
        return `
        <button class="lc-card lc-char-card" type="button" data-act="char-open" data-name="${encName(name)}">
            <span class="lc-char-head">
                <b>${escapeHtml(name)}</b>
                <span class="lc-pill ${ch.present ? 'lc-pill-mint' : ''}">${ch.present ? '登場中' : '退場中'}</span>
            </span>
            <span class="lc-char-stage">${escapeHtml(ch.state.stage || '初対面')} · ${escapeHtml(ch.state.stance || '様子見')}</span>
            ${miniBar('好意', ch.state.affection, '#ff7a6b')}
            ${miniBar('信頼', ch.state.trust, '#9a8cff')}
            ${miniBar('警戒', ch.state.wariness, '#f4bd62')}
        </button>`;
    }).join('');
    return `
        <section class="lc-section-head"><div><h2>キャラクター</h2><p>数値は調整用。本編モデルには言葉と境界で渡します。</p></div><span class="lc-pill">${names.length}人</span></section>
        ${cards || '<section class="lc-card lc-empty">まだキャラクターがいません。セットアップか本編の登場で登録されます。</section>'}
        <section class="lc-card">
            <h3>手動で追加</h3>
            <div class="lc-inline-form">
                <input class="lc-input" id="lc-new-char" type="text" placeholder="名前">
                <button class="lc-btn lc-btn-primary" type="button" data-act="char-add">追加</button>
            </div>
        </section>`;
}

function characterDetailHtml(store, name) {
    const ch = store.characters[name];
    ensureCharacterShape(ch);
    const boundaries = ch.boundaries.length
        ? ch.boundaries.map((b) => `<li>${escapeHtml(b)}</li>`).join('')
        : '<li class="lc-empty">まだありません</li>';
    const milestones = ch.milestones.length
        ? ch.milestones.map((m) => `<li>${escapeHtml(m)}</li>`).join('')
        : '<li class="lc-empty">まだありません</li>';
    return `
    <button class="lc-btn lc-btn-quiet lc-back" type="button" data-act="char-back">← キャラ一覧</button>
    <section class="lc-hero lc-hero-compact">
        <span class="lc-pill ${ch.present ? 'lc-pill-mint' : ''}">${ch.present ? '登場中' : '退場中'}</span>
        <h2>${escapeHtml(name)}</h2>
        <p>${escapeHtml(ch.state.stage || '初対面')} · ${escapeHtml(ch.state.stance || '様子見')}</p>
        <div class="lc-actions">
            <button class="lc-btn" type="button" data-act="char-presence">${ch.present ? '退場にする' : '登場中にする'}</button>
            <button class="lc-btn" type="button" data-act="char-memory">このキャラの記憶</button>
        </div>
    </section>
    <section class="lc-card">
        <div class="lc-section-head"><h3>関係パラメータ</h3><span class="lc-pill">0–100</span></div>
        ${LC_AXES.map(([axis, label, color]) => axisControlHtml(ch, axis, label, color)).join('')}
        <label class="lc-field"><span>関係段階</span><input class="lc-input" type="text" value="${escapeHtml(ch.state.stage || '')}" data-state-text="stage"></label>
        <label class="lc-field"><span>主人公への構え</span><input class="lc-input" type="text" value="${escapeHtml(ch.state.stance || '')}" data-state-text="stance"></label>
        <label class="lc-field"><span>いま越えられない境界</span><textarea class="lc-textarea" rows="2" data-state-text="boundary">${escapeHtml(ch.state.boundary || '')}</textarea></label>
        <label class="lc-field"><span>直近の変化の根拠</span><textarea class="lc-textarea" rows="2" data-state-text="evidence">${escapeHtml(ch.state.evidence || '')}</textarea></label>
    </section>
    <section class="lc-card">
        <h3>自主性</h3>
        <label class="lc-field"><span>いま欲しいもの</span><input class="lc-input" type="text" value="${escapeHtml(ch.agenda.want || '')}" data-agenda="want"></label>
        <label class="lc-field"><span>守りたいもの</span><input class="lc-input" type="text" value="${escapeHtml(ch.agenda.protect || '')}" data-agenda="protect"></label>
        <label class="lc-field"><span>自分からできる次の一手</span><input class="lc-input" type="text" value="${escapeHtml(ch.agenda.nextMove || '')}" data-agenda="nextMove"></label>
        <label class="lc-field"><span>抱えている問題</span><input class="lc-input" type="text" value="${escapeHtml(ch.agenda.problem || '')}" data-agenda="problem"></label>
    </section>
    <section class="lc-card">
        <h3>成立した境界</h3><ul class="lc-list">${boundaries}</ul>
        <h3>関係の節目</h3><ul class="lc-list">${milestones}</ul>
    </section>
    <section class="lc-card">
        <h3>プロフィール</h3>
        <textarea class="lc-textarea" id="lc-char-profile" rows="7">${escapeHtml(ch.profile || '')}</textarea>
        <button class="lc-btn lc-btn-primary" type="button" data-act="char-profile-save">プロフィールを保存</button>
    </section>
    <section class="lc-card">
        <h3>名前と削除</h3>
        <div class="lc-inline-form">
            <input class="lc-input" id="lc-char-rename" type="text" value="${escapeHtml(name)}">
            <button class="lc-btn" type="button" data-act="char-rename">改名</button>
        </div>
        <button class="lc-btn lc-btn-danger" type="button" data-act="char-delete">このキャラを削除</button>
    </section>`;
}

function memoryViewHtml(store) {
    const names = characterNames(store);
    if (lcMemoryFilter !== 'world' && !store.characters[lcMemoryFilter]) lcMemoryFilter = 'world';
    const chips = [
        `<button class="lc-chip-btn ${lcMemoryFilter === 'world' ? 'is-active' : ''}" type="button" data-act="memory-filter" data-name="world">ワールド</button>`,
        ...names.map((name) => `<button class="lc-chip-btn ${lcMemoryFilter === name ? 'is-active' : ''}" type="button" data-act="memory-filter" data-name="${encName(name)}">${escapeHtml(name)}</button>`),
    ].join('');
    let entries = '';
    let longTerm = '';
    if (lcMemoryFilter === 'world') {
        longTerm = store.worldLongTerm || '';
        entries = store.worldEntries.slice().reverse().map((e) => entryHtml(e, 'world', '')).join('');
    } else {
        const ch = store.characters[lcMemoryFilter];
        longTerm = ch.longTerm || '';
        entries = ch.memories.slice().reverse().map((e) => entryHtml(e, 'char', lcMemoryFilter)).join('');
    }
    return `
    <section class="lc-section-head"><div><h2>記憶</h2><p>場面が閉じると主観記憶とワールド記憶を書き分けます。</p></div></section>
    <section class="lc-stat-grid">
        <div class="lc-stat"><b>${store.writtenUpTo}</b><span>書込済み</span></div>
        <div class="lc-stat"><b>${store.appliedUpTo}</b><span>反映済み</span></div>
        <div class="lc-stat"><b>${presentNames(store).length}</b><span>登場中</span></div>
    </section>
    <section class="lc-card">
        <h3>いまの操作</h3>
        <div class="lc-actions lc-actions-stack">
            <button class="lc-btn lc-btn-primary" type="button" data-act="memory-close" ${isWorking ? 'disabled' : ''}>${isWorking ? '記憶を作成中…' : '場面を閉じて記憶を書く'}</button>
            <button class="lc-btn" type="button" data-act="memory-preview">次に注入される内容を見る</button>
            <button class="lc-btn" type="button" data-act="memory-last">最後に注入した内容</button>
        </div>
        ${lcInjectionView ? `<div class="lc-injection"><div class="lc-section-head"><h4>${escapeHtml(lcInjectionView.title)}</h4><button class="lc-btn lc-btn-quiet" type="button" data-act="memory-preview-close">閉じる</button></div><pre>${escapeHtml(lcInjectionView.text)}</pre></div>` : ''}
        <details class="lc-details">
            <summary>履歴の表示を戻す</summary>
            <div class="lc-actions lc-actions-stack">
                <button class="lc-btn" type="button" data-act="memory-unapply">反映を解除して履歴を戻す</button>
                <button class="lc-btn" type="button" data-act="memory-ghost-all">反映済み範囲をすべて表示</button>
                <button class="lc-btn lc-btn-danger" type="button" data-act="memory-rewind">書込位置を巻き戻す</button>
            </div>
        </details>
    </section>
    <div class="lc-chips lc-chips-scroll">${chips}</div>
    ${longTerm ? `<section class="lc-card"><h3>長期記憶</h3><div class="lc-entry-text mes_text">${renderMd(longTerm, lcMemoryFilter === 'world' ? '' : lcMemoryFilter)}</div></section>` : ''}
    ${entries || '<section class="lc-card lc-empty">この対象の記憶はまだありません。</section>'}`;
}

function threadHtml(thread) {
    const heat = clampNumber(thread.heat, 0, 100, 0);
    return `
    <article class="lc-card lc-thread ${thread.status === 'resolved' ? 'is-resolved' : ''}">
        <div class="lc-section-head">
            <h3>${escapeHtml(thread.title)}</h3>
            <span class="lc-pill ${thread.status === 'resolved' ? '' : heat >= 70 ? 'lc-pill-rose' : 'lc-pill-amber'}">${thread.status === 'resolved' ? '解決済み' : `熱量 ${heat}`}</span>
        </div>
        <div class="lc-heat"><span style="width:${heat}%"></span></div>
        ${thread.owner ? `<p class="lc-meta">関係者：${escapeHtml(thread.owner)}</p>` : ''}
        ${thread.detail ? `<p class="lc-copy">${escapeHtml(thread.detail)}</p>` : ''}
        ${thread.nextTrigger ? `<p class="lc-meta">表へ出る条件：${escapeHtml(thread.nextTrigger)}</p>` : ''}
        <div class="lc-actions">
            ${thread.status === 'resolved'
                ? `<button class="lc-btn" type="button" data-act="thread-reopen" data-id="${escapeHtml(thread.id)}">再開</button>`
                : `<button class="lc-btn" type="button" data-act="thread-resolve" data-id="${escapeHtml(thread.id)}">解決にする</button>`}
            <button class="lc-btn lc-btn-danger" type="button" data-act="thread-delete" data-id="${escapeHtml(thread.id)}">削除</button>
        </div>
    </article>`;
}

function worldViewHtml(store) {
    const threads = (store.threads || []).slice().sort((a, b) => (b.heat || 0) - (a.heat || 0));
    const locNames = Object.keys(store.locations || {}).sort((a, b) => a.localeCompare(b, 'ja'));
    if (lcSelectedLoc && !store.locations[lcSelectedLoc]) lcSelectedLoc = null;
    const selected = lcSelectedLoc ? store.locations[lcSelectedLoc] : null;
    return `
    <section class="lc-section-head"><div><h2>リビングワールド</h2><p>疑い・約束・期限・第三者の動きを、因果のある糸として進めます。</p></div><span class="lc-pill">${threads.filter((t) => t.status !== 'resolved').length}本</span></section>
    ${threads.map(threadHtml).join('') || '<section class="lc-card lc-empty">進行中の糸はまだありません。</section>'}
    <section class="lc-card">
        <h3>糸を追加</h3>
        <label class="lc-field"><span>題名</span><input class="lc-input" id="lc-thread-title" type="text" placeholder="夫が帰宅時刻の変化に気づく"></label>
        <label class="lc-field"><span>関係者</span><input class="lc-input" id="lc-thread-owner" type="text" placeholder="真希、夫"></label>
        <label class="lc-field"><span>内容</span><textarea class="lc-textarea" id="lc-thread-detail" rows="3"></textarea></label>
        <label class="lc-field"><span>表へ出る条件</span><input class="lc-input" id="lc-thread-trigger" type="text" placeholder="次に夫と顔を合わせた時"></label>
        <label class="lc-field"><span>熱量</span><input class="lc-input" id="lc-thread-heat" type="number" min="0" max="100" value="30"></label>
        <button class="lc-btn lc-btn-primary" type="button" data-act="thread-add">糸を追加</button>
    </section>
    <section class="lc-card">
        <div class="lc-section-head"><h3>場所</h3><span class="lc-pill">${store.currentLocation ? `現在地：${escapeHtml(store.currentLocation)}` : '現在地未設定'}</span></div>
        <div class="lc-chips">
            ${locNames.map((name) => `<button class="lc-chip-btn ${lcSelectedLoc === name ? 'is-active' : ''}" type="button" data-act="loc-open" data-name="${encName(name)}">${name === store.currentLocation ? '📍 ' : ''}${escapeHtml(name)}</button>`).join('') || '<span class="lc-empty">場所はまだありません</span>'}
        </div>
        ${selected ? `
            <h4>${escapeHtml(lcSelectedLoc)}</h4>
            <textarea class="lc-textarea" id="lc-loc-detail" rows="5">${escapeHtml(selected.detail || '')}</textarea>
            <div class="lc-actions">
                <button class="lc-btn lc-btn-primary" type="button" data-act="loc-save">保存</button>
                <button class="lc-btn" type="button" data-act="loc-current">現在地にする</button>
                <button class="lc-btn lc-btn-danger" type="button" data-act="loc-delete">削除</button>
            </div>` : ''}
        <div class="lc-inline-form">
            <input class="lc-input" id="lc-new-loc" type="text" placeholder="新しい場所">
            <button class="lc-btn" type="button" data-act="loc-add">追加</button>
        </div>
    </section>
    <section class="lc-card">
        <h3>世界設定</h3>
        <textarea class="lc-textarea" id="lc-world-setting" rows="6">${escapeHtml(store.worldSetting || '')}</textarea>
        <button class="lc-btn lc-btn-primary" type="button" data-act="world-save">世界設定を保存</button>
    </section>`;
}

function settingToggle(key, label, hint) {
    const s = getSettings();
    return `
    <label class="lc-setting-row">
        <span><b>${label}</b>${hint ? `<small>${hint}</small>` : ''}</span>
        <input type="checkbox" data-setting="${key}" ${s[key] ? 'checked' : ''}>
    </label>`;
}
function settingNumber(key, label, min, max, step = 1) {
    const s = getSettings();
    return `<label class="lc-field"><span>${label}</span><input class="lc-input" type="number" min="${min}" max="${max}" step="${step}" value="${escapeHtml(s[key])}" data-setting="${key}" data-setting-type="number"></label>`;
}
function settingSelect(key, label, options) {
    const s = getSettings();
    return `<label class="lc-field"><span>${label}</span><select class="lc-input" data-setting="${key}">${options.map(([v, text]) => `<option value="${v}" ${s[key] === v ? 'selected' : ''}>${text}</option>`).join('')}</select></label>`;
}

function settingsViewHtml() {
    const s = getSettings();
    return `
    <section class="lc-section-head"><div><h2>設定</h2><p>変更はその場で保存されます。</p></div></section>
    <section class="lc-card">
        <h3>基本</h3>
        ${settingToggle('enabled', 'Living Castを有効にする')}
        ${settingSelect('setupPromptMode', '新規チャットの設定フェーズ', [['ask', '毎回聞く'], ['always', '常に対象にする'], ['never', '聞かない']])}
        ${settingToggle('dynamicPrompts', '宣言ルールを動的に注入', 'ONならプリセットへ宣言ルールを貼る必要はありません')}
        ${settingSelect('injectionMethod', '記憶の注入方法', [['interceptor', '生成直前に差し込む'], ['extension', '拡張プロンプトとして登録']])}
        ${settingToggle('ghostVisuals', '記憶済みメッセージを薄く表示')}
        ${settingNumber('memoryBudgetTokens', '記憶の予算（トークン）', 500, 20000, 100)}
        ${settingNumber('keepTailMessages', '常に生で残す直近メッセージ', 0, 50)}
    </section>
    <section class="lc-card">
        <h3>記憶を書くタイミング</h3>
        ${settingNumber('sceneThresholdTokens', '未書込トークンの目安', 500, 30000, 100)}
        ${settingNumber('sceneTurnLimit', '未書込の返答数', 1, 50)}
        ${settingNumber('foldCharThreshold', '長期記憶へ圧縮する文字数', 500, 30000, 100)}
        ${settingNumber('summarizerResponseLength', '記憶作成の出力上限', 256, 16000, 128)}
    </section>
    <section class="lc-card">
        <h3>記憶を書くモデル</h3>
        ${settingSelect('connectionSource', '接続方法', [['default', 'メインAPI'], ['profile', '接続プロファイル'], ['openai', 'OpenAI互換'], ['ollama', 'Ollama']])}
        ${s.connectionSource === 'profile' ? '<label class="lc-field"><span>プロファイル</span><select class="lc-input" id="lc-profile-select" data-setting="profileId"><option value="">接続プロファイルを選択</option></select></label>' : ''}
        ${s.connectionSource === 'openai' ? `
            <label class="lc-field"><span>ベースURL</span><input class="lc-input" type="text" value="${escapeHtml(s.openaiUrl || '')}" data-setting="openaiUrl"></label>
            <label class="lc-field"><span>APIキー</span><input class="lc-input" type="password" value="${escapeHtml(s.openaiKey || '')}" data-setting="openaiKey" autocomplete="off"></label>
            <label class="lc-field"><span>モデル</span><input class="lc-input" type="text" value="${escapeHtml(s.openaiModel || '')}" data-setting="openaiModel"></label>` : ''}
        ${s.connectionSource === 'ollama' ? `
            <label class="lc-field"><span>Ollama URL</span><input class="lc-input" type="text" value="${escapeHtml(s.ollamaUrl || '')}" data-setting="ollamaUrl"></label>
            <label class="lc-field"><span>モデル</span><input class="lc-input" type="text" value="${escapeHtml(s.ollamaModel || '')}" data-setting="ollamaModel"></label>` : ''}
        <details class="lc-details">
            <summary>記憶作成プロンプト</summary>
            <label class="lc-field"><span>システム</span><textarea class="lc-textarea" rows="7" data-setting="writerSystemPrompt">${escapeHtml(s.writerSystemPrompt || '')}</textarea></label>
            <label class="lc-field"><span>ユーザー</span><textarea class="lc-textarea" rows="10" data-setting="writerUserPrompt">${escapeHtml(s.writerUserPrompt || '')}</textarea></label>
            <button class="lc-btn" type="button" data-act="settings-reset-prompts">プロンプトを初期値に戻す</button>
        </details>
    </section>
    <section class="lc-card">
        <h3>データ</h3>
        <p class="lc-copy">このチャットのLiving Castデータを消去します。Cast Memory側の旧データは残ります。</p>
        <button class="lc-btn lc-btn-danger" type="button" data-act="data-clear">このチャットのデータを全消去</button>
    </section>`;
}

function renderApp(force = false) {
    const el = buildAppContent();
    const store = hasOpenChat() ? getStore() : null;
    if (!store) {
        el.innerHTML = '<div class="lc-empty">チャットが開かれていません。</div>';
        return;
    }
    const active = document.activeElement;
    if (!force && active && el.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) {
        const status = el.querySelector('.lc-status');
        if (status) status.textContent = statusText();
        return;
    }
    const views = {
        story: storyViewHtml,
        cast: castViewHtml,
        memory: memoryViewHtml,
        world: worldViewHtml,
        settings: settingsViewHtml,
    };
    el.innerHTML = `
        <header class="lc-header">
            <div>
                <span class="lc-eyebrow">物語日誌</span><h1>Living Cast</h1>
                <p class="lc-status">${escapeHtml(statusText())}</p>
            </div>
            <span class="lc-pill ${store.phase === 'setup' ? 'lc-pill-violet' : store.phase === 'active' ? 'lc-pill-mint' : 'lc-pill-amber'}">${phaseLabel(store.phase)}</span>
        </header>
        <nav class="lc-tabs" aria-label="Living Cast">
            ${LC_TABS.map(([key, label]) => `<button type="button" class="${lcTab === key ? 'is-active' : ''}" data-act="tab" data-tab="${key}">${label}</button>`).join('')}
        </nav>
        <main class="lc-scroll">${(views[lcTab] || storyViewHtml)(store)}</main>`;
    populateProfileSelect();
}

function populateProfileSelect() {
    const select = lcAppEl?.querySelector('#lc-profile-select');
    if (!select) return;
    const s = getSettings();
    try {
        const ctx = SillyTavern.getContext();
        const svc = ctx.ConnectionManagerRequestService;
        if (svc && typeof svc.handleDropdown === 'function') {
            svc.handleDropdown('#lc-profile-select', s.profileId || '', (profile) => {
                s.profileId = profile ? profile.id : '';
                saveSettings();
            });
            if (s.profileId) select.value = s.profileId;
            return;
        }
        // Fallback for ST versions without the request service helper:
        // populate directly from Connection Manager's saved profiles.
        const profiles = ctx.extensionSettings?.connectionManager?.profiles;
        select.innerHTML = '<option value="">接続プロファイルを選択</option>';
        if (Array.isArray(profiles)) {
            for (const profile of profiles) {
                if (!profile?.id) continue;
                const option = document.createElement('option');
                option.value = profile.id;
                option.textContent = profile.name || profile.id;
                select.appendChild(option);
            }
        }
        select.value = s.profileId || '';
    } catch (e) {
        noteError('populateProfileSelect', e);
    }
}

async function onAppClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    const store = getStore();
    if (act === 'tab') {
        lcTab = btn.dataset.tab;
        renderApp(true);
        return;
    }
    if (!store) return;
    const value = (selector) => lcAppEl.querySelector(selector)?.value?.trim() || '';

    switch (act) {
        case 'setup-start': startSetup(); renderApp(true); break;
        case 'setup-skip': skipSetup(false); renderApp(true); break;
        case 'setup-never': skipSetup(true); renderApp(true); break;
        case 'setup-cancel': cancelSetup(); renderApp(true); break;
        case 'setup-finish': await extractSetupDraft(); renderApp(true); break;
        case 'setup-apply': if (applySetupDraft()) renderApp(true); break;
        case 'setup-revise':
            store.setupDraft = null;
            saveStore();
            renderApp(true);
            toastr.info('設定の修正に戻りました', 'Living Cast');
            break;
        case 'setup-unhide':
            unmarkSetupMessages();
            updateUI();
            renderApp(true);
            toastr.success('設定会話をプロンプトに戻しました', 'Living Cast');
            break;

        case 'story-condition': {
            const chapter = currentChapter(store);
            const condition = chapter?.branchConditions.find(c => c.id === btn.dataset.id);
            if (!condition) break;
            condition.status = condition.status === 'pending' ? 'met' : condition.status === 'met' ? 'missed' : 'pending';
            saveStore();
            renderApp(true);
            break;
        }
        case 'story-chapter-save': {
            const chapter = currentChapter(store);
            if (!chapter) break;
            chapter.title = value('#lc-chapter-title') || chapter.title;
            chapter.goal = value('#lc-chapter-goal');
            chapter.conflict = value('#lc-chapter-conflict');
            chapter.turningPoint = value('#lc-chapter-turning');
            chapter.holdback = value('#lc-chapter-holdback');
            saveStore();
            renderApp(true);
            toastr.success('現在章を保存しました', 'Living Cast');
            break;
        }
        case 'story-advance': {
            const chapter = currentChapter(store);
            if (!chapter) break;
            if (!confirm(`「${chapter.title}」を終えて次の章へ進みますか？`)) break;
            applyStoryUpdate(store, { chapter: { advance: true, status: 'complete', branchTaken: '手動で進行', result: 'ユーザーが章を進めた' } });
            saveStore();
            renderApp(true);
            break;
        }
        case 'story-revise':
            if (confirm('現在の進行に合わせて、残りの章立てと結末候補を組み替えますか？')) await reviseStoryOutline();
            break;
        case 'story-chapter-add': {
            const story = ensureStoryShape(store);
            const title = value('#lc-new-chapter-title') || `第${story.chapters.length + 1}章`;
            const chapter = sanitizeChapter({
                title,
                goal: value('#lc-new-chapter-goal'),
                conflict: value('#lc-new-chapter-conflict'),
                status: story.chapters.length ? 'upcoming' : 'current',
            }, story.chapters.length);
            story.chapters.push(chapter);
            store.story = sanitizeStory(story);
            if (store.phase === 'undecided' || store.phase === 'skipped') store.phase = 'active';
            saveStore();
            renderApp(true);
            break;
        }
        case 'story-chapter-delete': {
            const story = ensureStoryShape(store);
            const chapter = story.chapters.find(ch => ch.id === btn.dataset.id);
            if (!chapter || chapter.status !== 'upcoming') break;
            if (!confirm(`予定章「${chapter.title}」を削除しますか？`)) break;
            story.chapters = story.chapters.filter(ch => ch.id !== chapter.id);
            store.story = sanitizeStory(story);
            saveStore();
            renderApp(true);
            break;
        }
        case 'story-flag-add': {
            const label = value('#lc-new-flag-label');
            if (!label) { toastr.warning('フラグ名を入力してください', 'Living Cast'); break; }
            const story = ensureStoryShape(store);
            story.flags.push(sanitizeStoryFlag({ label, value: value('#lc-new-flag-value'), status: 'active' }));
            store.story = sanitizeStory(story);
            saveStore();
            renderApp(true);
            break;
        }
        case 'story-flag-toggle': {
            const flag = ensureStoryShape(store).flags.find(f => f.id === btn.dataset.id);
            if (!flag) break;
            flag.status = flag.status === 'resolved' ? 'active' : 'resolved';
            flag.updated = Date.now();
            saveStore();
            renderApp(true);
            break;
        }
        case 'story-flag-delete': {
            const story = ensureStoryShape(store);
            story.flags = story.flags.filter(f => f.id !== btn.dataset.id);
            store.story = sanitizeStory(story);
            saveStore();
            renderApp(true);
            break;
        }
        case 'story-ending-add': {
            const title = value('#lc-new-ending-title');
            if (!title) { toastr.warning('結末名を入力してください', 'Living Cast'); break; }
            const story = ensureStoryShape(store);
            story.endings.push(sanitizeEnding({ title, condition: value('#lc-new-ending-condition'), status: 'possible' }));
            store.story = sanitizeStory(story);
            saveStore();
            renderApp(true);
            break;
        }

        case 'char-open': lcSelectedChar = decName(btn.dataset.name); renderApp(true); break;
        case 'char-back': lcSelectedChar = null; renderApp(true); break;
        case 'char-add': {
            const name = value('#lc-new-char');
            if (!name) { toastr.warning('名前を入力してください', 'Living Cast'); break; }
            lcSelectedChar = resolveCharacter(store, name);
            saveStore();
            renderApp(true);
            break;
        }
        case 'char-presence': {
            const ch = store.characters[lcSelectedChar];
            if (!ch) break;
            ch.present = !ch.present;
            ch.updated = Date.now();
            const { chat } = SillyTavern.getContext();
            store.presence.push({ index: Math.max(0, (chat?.length || 1) - 1), name: lcSelectedChar, action: ch.present ? 'login' : 'logout' });
            saveStore();
            renderApp(true);
            updateLauncher();
            break;
        }
        case 'char-memory':
            lcMemoryFilter = lcSelectedChar || 'world';
            lcTab = 'memory';
            renderApp(true);
            break;
        case 'char-profile-save': {
            const ch = store.characters[lcSelectedChar];
            if (!ch) break;
            ch.profile = value('#lc-char-profile');
            ch.updated = Date.now();
            saveStore();
            toastr.success('プロフィールを保存しました', 'Living Cast');
            break;
        }
        case 'char-rename': {
            const oldName = lcSelectedChar;
            const newName = value('#lc-char-rename');
            if (!oldName || !newName || newName === oldName) break;
            if (!renameCharacter(store, oldName, newName)) { toastr.error('名前を変更できませんでした', 'Living Cast'); break; }
            lcSelectedChar = newName;
            if (lcMemoryFilter === oldName) lcMemoryFilter = newName;
            saveStore();
            renderApp(true);
            break;
        }
        case 'char-delete': {
            const name = lcSelectedChar;
            if (!name || !confirm(`キャラクター「${name}」とその記憶をすべて削除しますか？`)) break;
            delete store.characters[name];
            store.presence = store.presence.filter((p) => p.name !== name);
            lcSelectedChar = null;
            saveStore();
            renderApp(true);
            break;
        }

        case 'memory-filter':
            lcMemoryFilter = btn.dataset.name === 'world' ? 'world' : decName(btn.dataset.name);
            renderApp(true);
            break;
        case 'memory-close': {
            if (isWorking) break;
            toastr.info('場面を閉じて記憶を書いています…', 'Living Cast');
            const ok = await maybeWriteScene(true);
            if (ok) toastr.success('記憶を書き込みました', 'Living Cast');
            else if (lastWriterError) toastr.error(`書き込みエラー: ${lastWriterError}`, 'Living Cast');
            else toastr.info('書く対象がありませんでした', 'Living Cast');
            renderApp(true);
            break;
        }
        case 'memory-preview': {
            const s = getSettings();
            const { combined } = await buildInjection(store, s.memoryBudgetTokens + 800);
            const tokens = combined ? await estimateTextTokens(combined) : 0;
            lcInjectionView = { title: `注入プレビュー（約${tokens} tok）`, text: combined || '現在の状態では注入される内容がありません' };
            renderApp(true);
            break;
        }
        case 'memory-last': {
            const tokens = lastInjected.text ? await estimateTextTokens(lastInjected.text) : 0;
            lcInjectionView = {
                title: lastInjected.text ? `最後の注入（${formatDate(lastInjected.at)}・約${tokens} tok）` : '最後の注入',
                text: lastInjected.text || 'まだ注入の記録がありません。このセッションで生成すると記録されます。',
            };
            renderApp(true);
            break;
        }
        case 'memory-preview-close': lcInjectionView = null; renderApp(true); break;
        case 'memory-unapply':
            unapplyAll();
            try { await SillyTavern.getContext().saveChat(); } catch (err) { /* noop */ }
            toastr.success('反映を解除しました', 'Living Cast');
            renderApp(true);
            break;
        case 'memory-ghost-all': {
            const target = ghostTarget(store);
            if (target < 0) { toastr.info('まだ記憶に書かれた範囲がありません', 'Living Cast'); break; }
            if (target <= store.appliedUpTo) { toastr.info('書込済みの範囲はすでに隠れています', 'Living Cast'); break; }
            if (!confirm(`メッセージ${target}までを隠します。記憶は注入され続け、「反映を解除」で戻せます。`)) break;
            const done = ghostAllNow();
            try { await SillyTavern.getContext().saveChat(); } catch (err) { /* noop */ }
            toastr.success(`メッセージ${done}まで隠しました`, 'Living Cast');
            renderApp(true);
            break;
        }
        case 'memory-rewind': {
            if (isWorking || !store.lastWrite) { toastr.info('取り消せる書き込みがありません', 'Living Cast'); break; }
            if (!confirm('最後の書き込みを取り消して、同じ範囲を書き直しますか？')) break;
            const ok = await rewindLastWrite();
            if (ok) toastr.success('書き直しました', 'Living Cast');
            else if (lastWriterError) toastr.error(`書き直しエラー: ${lastWriterError}`, 'Living Cast');
            renderApp(true);
            break;
        }
        case 'entry-orig': {
            const entryEl = btn.closest('.lc-entry');
            const orig = entryEl?.querySelector('.lc-orig');
            if (!entryEl || !orig) break;
            if (orig.hidden && !orig.dataset.loaded) {
                const name = decName(entryEl.dataset.name);
                const entry = entryEl.dataset.kind === 'world'
                    ? store.worldEntries.find((x) => x.id === entryEl.dataset.id)
                    : store.characters[name]?.memories.find((x) => x.id === entryEl.dataset.id);
                if (entry) {
                    orig.innerHTML = originalHtml(entry.start, entry.end);
                    orig.dataset.loaded = '1';
                }
            }
            orig.hidden = !orig.hidden;
            btn.textContent = orig.hidden ? '原文を見る' : '原文を閉じる';
            break;
        }
        case 'entry-del': {
            const entryEl = btn.closest('.lc-entry');
            if (!entryEl || !confirm('この記憶を削除しますか？')) break;
            const name = decName(entryEl.dataset.name);
            if (entryEl.dataset.kind === 'world') {
                store.worldEntries = store.worldEntries.filter((x) => x.id !== entryEl.dataset.id);
            } else if (store.characters[name]) {
                store.characters[name].memories = store.characters[name].memories.filter((x) => x.id !== entryEl.dataset.id);
            }
            saveStore();
            renderApp(true);
            break;
        }

        case 'thread-add': {
            const title = value('#lc-thread-title');
            if (!title) { toastr.warning('糸の題名を入力してください', 'Living Cast'); break; }
            store.threads = Array.isArray(store.threads) ? store.threads : [];
            store.threads.push({
                id: newId(),
                title,
                owner: value('#lc-thread-owner'),
                detail: value('#lc-thread-detail'),
                nextTrigger: value('#lc-thread-trigger'),
                heat: clampNumber(value('#lc-thread-heat'), 0, 100, 30),
                status: 'active',
                updated: Date.now(),
            });
            saveStore();
            renderApp(true);
            break;
        }
        case 'thread-resolve': {
            const thread = (store.threads || []).find((x) => x.id === btn.dataset.id);
            if (thread) { thread.status = 'resolved'; thread.heat = 0; thread.updated = Date.now(); saveStore(); renderApp(true); }
            break;
        }
        case 'thread-reopen': {
            const thread = (store.threads || []).find((x) => x.id === btn.dataset.id);
            if (thread) { thread.status = 'active'; thread.heat = Math.max(20, thread.heat || 0); thread.updated = Date.now(); saveStore(); renderApp(true); }
            break;
        }
        case 'thread-delete':
            store.threads = (store.threads || []).filter((x) => x.id !== btn.dataset.id);
            saveStore();
            renderApp(true);
            break;
        case 'loc-open': lcSelectedLoc = decName(btn.dataset.name); renderApp(true); break;
        case 'loc-add': {
            const name = value('#lc-new-loc');
            if (!name) { toastr.warning('場所名を入力してください', 'Living Cast'); break; }
            getLocation(store, name);
            lcSelectedLoc = name;
            saveStore();
            renderApp(true);
            break;
        }
        case 'loc-save': {
            const loc = store.locations[lcSelectedLoc];
            if (!loc) break;
            loc.detail = value('#lc-loc-detail');
            loc.updated = Date.now();
            saveStore();
            toastr.success('場所を保存しました', 'Living Cast');
            break;
        }
        case 'loc-current':
            store.currentLocation = store.currentLocation === lcSelectedLoc ? '' : lcSelectedLoc;
            saveStore();
            renderApp(true);
            break;
        case 'loc-delete': {
            const name = lcSelectedLoc;
            if (!name || !confirm(`場所「${name}」を削除しますか？`)) break;
            delete store.locations[name];
            if (store.currentLocation === name) store.currentLocation = '';
            lcSelectedLoc = null;
            saveStore();
            renderApp(true);
            break;
        }
        case 'world-save':
            store.worldSetting = value('#lc-world-setting');
            saveStore();
            toastr.success('世界設定を保存しました', 'Living Cast');
            break;

        case 'settings-reset-prompts': {
            const s = getSettings();
            s.writerSystemPrompt = defaultSettings.writerSystemPrompt;
            s.writerUserPrompt = defaultSettings.writerUserPrompt;
            saveSettings();
            renderApp(true);
            break;
        }
        case 'data-clear':
            if (!confirm('このチャットのLiving Castデータをすべて消去しますか？原文は戻ります。')) break;
            await clearAllData();
            lcSelectedChar = null;
            lcSelectedLoc = null;
            lcMemoryFilter = 'world';
            lcTab = 'story';
            renderApp(true);
            break;
    }
}

function onAppInput(e) {
    const target = e.target;
    const store = getStore();
    if (target.matches('[data-axis]') && store && lcSelectedChar) {
        const ch = store.characters[lcSelectedChar];
        if (!ch) return;
        ensureCharacterShape(ch);
        const axis = target.dataset.axis;
        const value = clampNumber(target.value, 0, 100, 0);
        ch.state[axis] = value;
        ch.updated = Date.now();
        const wrap = target.closest('.lc-axis');
        const output = wrap?.querySelector('[data-axis-value]');
        const band = wrap?.querySelector('[data-axis-band]');
        if (output) output.textContent = String(value);
        if (band) band.textContent = relationshipBand(axis, value);
        saveStore();
        return;
    }
    if (target.matches('[data-setting]')) {
        updateSettingFromInput(target, false);
    }
}

function onAppChange(e) {
    const target = e.target;
    const store = getStore();
    if (!store) return;
    if (target.matches('[data-setting]')) {
        updateSettingFromInput(target, true);
        if (['connectionSource', 'dynamicPrompts', 'injectionMethod', 'enabled'].includes(target.dataset.setting)) {
            renderApp(true);
            renderSetupBanner();
            updateLauncher();
            syncSettingsDrawer();
        }
        return;
    }
    if (target.matches('[data-ending-status]')) {
        const ending = ensureStoryShape(store).endings.find(e => e.id === target.dataset.endingStatus);
        if (ending && ['possible', 'locked', 'reached', 'closed'].includes(target.value)) {
            ending.status = target.value;
            if (ending.status === 'reached') ensureStoryShape(store).status = 'completed';
            saveStore();
            renderApp(true);
        }
        return;
    }
    const ch = lcSelectedChar ? store.characters[lcSelectedChar] : null;
    if (!ch) return;
    ensureCharacterShape(ch);
    if (target.matches('[data-state-text]')) {
        ch.state[target.dataset.stateText] = target.value.trim();
    } else if (target.matches('[data-agenda]')) {
        ch.agenda[target.dataset.agenda] = target.value.trim();
    } else {
        return;
    }
    ch.updated = Date.now();
    saveStore();
    toastr.success('保存しました', 'Living Cast');
}

function updateSettingFromInput(target, final) {
    const s = getSettings();
    const key = target.dataset.setting;
    if (target.type === 'checkbox') {
        s[key] = target.checked;
    } else if (target.dataset.settingType === 'number') {
        const parsed = Number(target.value);
        if (Number.isFinite(parsed)) s[key] = parsed;
        else if (final) target.value = s[key];
    } else {
        s[key] = target.value;
    }
    saveSettings();
}

function updateUI() {
    updateLauncher();
    renderSetupBanner();
    if (lcPopupOpen) renderApp(false);
    syncSettingsDrawer();
}

function syncSettingsDrawer() {
    const enabled = document.getElementById('lc_drawer_enabled');
    if (enabled) enabled.checked = getSettings().enabled;
    const diag = document.getElementById('lc_diag');
    if (diag) reportDiag();
}

function bindSettingsDrawer() {
    if (typeof jQuery === 'undefined') return;
    $(document).off('click.lcDrawer', '#lc_drawer_open').on('click.lcDrawer', '#lc_drawer_open', () => openLivingCast());
    $(document).off('change.lcDrawer', '#lc_drawer_enabled').on('change.lcDrawer', '#lc_drawer_enabled', function () {
        getSettings().enabled = this.checked;
        saveSettings();
        updateUI();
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
        try { buildLauncherAndApp(); } catch (e) { noteError('buildLauncherAndApp', e); }
        try { buildWandMenuEntry(); } catch (e) { noteError('buildWandMenuEntry', e); }
        // Remove v0.1.0 fork-era UI if this session loaded it before updating.
        for (const id of ['cm-float', 'cm-loc-float', 'cm-consult-float', 'cm-consult-panel', 'cm-setup-banner', 'cm-wand-entry', 'cm-sendbtns']) {
            document.getElementById(id)?.remove();
        }
        try { bindSettingsDrawer(); } catch (e) { noteError('bindSettingsDrawer', e); }
        try { syncSettingsDrawer(); } catch (e) { noteError('syncSettingsDrawer', e); }
        let lcWatchTries = 0;
        const lcWatch = setInterval(() => {
            lcWatchTries++;
            if (!document.getElementById('lc-launcher')) {
                try { buildLauncherAndApp(); } catch (e) { noteError('watchdog/buildLauncherAndApp', e); }
            }
            if (!document.getElementById('lc-wand-entry')) {
                try { buildWandMenuEntry(); } catch (e) { /* menu may not exist yet */ }
            }
            reportDiag();
            if (lcWatchTries >= 60) clearInterval(lcWatch);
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
        countTextsTotal, ghostTarget, ghostAllNow, refreshExtensionPrompt,
        getTokenCountSource: () => tokenCountSource,
        resetTokenCounterState: () => { tokenFailUntil = 0; tokenCountSource = 'server'; },
        getStore, getSettings, markAppliedMessages, maybeWriteScene, processNewBlocks, writeMemoriesForRange, SETUP_PHASE_ENABLED, emptyStory, sanitizeStory, currentChapter, applyStoryUpdate, storyJudgeText, parseSetupDraft,
        buildDynamicPrompt, buildSetupPrompt, parseSetupDraft, sanitizeSetupDraft, applySetupDraft, extractSetupDraft, startSetup, skipSetup, hasOpenChat, peekStore, isFreshSetupCandidate, renderSetupBanner,
        applyStateDelta, applyAgendaUpdate, applyThreadUpdates, canonicalCharacterName, resolveCharacter, mergeDuplicateCharacters,
        relationshipBand, relationshipStateText, intimacyGate, intimacyGateText, sanitizeRelationshipText, ensureCharacterShape, defaultCharacterState, inferInitialState,
        getLastInjected: () => lastInjected,
    };
}

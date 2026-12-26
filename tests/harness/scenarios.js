// Scenarios run inside the harness page. Each receives the harness handles (see boot.js) and returns plain data.
import { mulberry32 } from './needle-fuzz.js';

/** Regex placements (SillyTavern's regex_placement). */
export const P = { USER: 1, AI: 2, SLASH: 3, WI: 5, REASONING: 6 };

let ids = 0;
/** A regex script with SillyTavern's defaults for every field. */
export function script(props) {
    return {
        id: `s${++ids}`,
        scriptName: `script ${ids}`,
        findRegex: '',
        replaceString: '',
        trimStrings: [],
        placement: [P.AI],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        runOnEdit: true,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
        ...props,
    };
}

/** Installs global scripts the way SillyTavern does before rendering: settings change, then the chat (re)loads. */
export async function useScripts(h, scripts) {
    h.extension_settings.regex = scripts;
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
}

/** A chat message as SillyTavern stores it (a character's, unless props say otherwise). */
const msg = (mes, props = {}) => ({ name: 'Char', is_user: false, is_system: false, mes, extra: {}, ...props });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * A generation as SillyTavern's Generate() starts one: GENERATION_STARTED, its slash commands, GENERATION_AFTER_COMMANDS,
 * then (not for a dry run) deactivateSendButtons() marks the page with body[data-generating].
 */
export async function generationStart(h, type = 'normal', dryRun = false) {
    await h.eventSource.emit(h.event_types.GENERATION_STARTED, type, {}, dryRun);
    await h.eventSource.emit(h.event_types.GENERATION_AFTER_COMMANDS, type, { quiet_prompt: undefined }, dryRun);
    if (!dryRun) document.body.dataset.generating = 'true';
}
/** Its end: GENERATION_ENDED (or GENERATION_STOPPED), and activateSendButtons() takes the mark off the page. */
export async function generationEnd(h, event = 'GENERATION_ENDED', ...args) {
    const emitted = h.eventSource.emit(h.event_types[event], ...args);
    delete document.body.dataset.generating;
    await emitted;
}

/** The extension's panel (null without the extension), refreshed first when asked, so it shows the current stats. */
function panel(refresh = false) {
    const root = document.getElementById('regex_perf_kit');
    if (refresh) root?.querySelector('#rpk_refresh').click();
    return root;
}
/** A table row's script name; in the baseline's table the cell holds the name and the badges side by side. */
const nameIn = (tr) => (tr.querySelector('.rpk-name')?.firstElementChild ?? tr.querySelector('.rpk-col-name').firstChild).textContent.trim();
/** The table row of the script called name. */
const rowOf = (root, name) => [...root?.querySelectorAll('#rpk_table tbody tr') ?? []].find(tr => tr.querySelector('.rpk-col-name') && nameIn(tr) === name);
/** Edits a panel control as a user would (a checkbox by boolean, else the value) and fires change; false if it is missing. */
function setControl(root, id, value) {
    const el = root.querySelector('#' + id);
    if (!el) return false;
    if (typeof value === 'boolean') el.checked = value;
    else el.value = String(value);
    el.dispatchEvent(new Event('change'));
    return true;
}

/** Extension settings per test profile (applied on top of the extension's defaults). */
const PROFILES = {
    default: {},
    allOn: { profiler: true, prefilter: true, memo: true, streamingSkip: true, persist: true },
    allOff: { profiler: false, prefilter: false, memo: false, streamingSkip: false, persist: false },
    tinyMemo: { memoMaxEntries: 5, memoMaxLen: 60, persist: true },
    compromise: { streamingThrottle: true, streamingThrottleMs: 0, persist: true },
};

/** Applies a profile to whichever extension variant is loaded (no-op for "none"). */
export function applyProfile(h, profile) {
    const rpk = h.extension_settings.regex_perf_kit;
    if (rpk) Object.assign(rpk, PROFILES[profile] ?? profile);
    return rpk;
}

/** Depth of chat[i] as messageFormatting() computes it (non-system messages after it). */
const depthOf = (chat, i) => (chat[i].is_system ? undefined : chat.slice(i + 1).filter(m => !m.is_system).length);

/** Every getRegexedString() mode SillyTavern uses, plus the display pipeline, for every message. */
function renderAll(h, rec, tag) {
    const { chat } = h.st;
    chat.forEach((m, i) => {
        const depth = depthOf(chat, i);
        const modes = { save: {}, md: { isMarkdown: true }, prompt: { isPrompt: true }, mdDepth: { isMarkdown: true, depth }, promptDepth: { isPrompt: true, depth }, edit: { isEdit: true } };
        for (const placement of Object.values(P)) {
            for (const [mode, opts] of Object.entries(modes)) rec(`${tag} #${i} p${placement} ${mode}`, h.engine.getRegexedString(m.mes, placement, opts));
        }
        rec(`${tag} #${i} display`, h.st.messageFormatting(m.mes, m.name, m.is_system, m.is_user, i));
        if (m.extra?.reasoning) rec(`${tag} #${i} reasoning`, h.st.messageFormatting(m.extra.reasoning, '', false, false, i, {}, true));
    });
}

/**
 * The broad equivalence workload: cold and warm renders, setting toggles, a cache clear and a streamed message.
 * Labels containing "live" are renders while a stream is running.
 */
export async function equivalence(h, { profile }) {
    const corpus = await import('./corpus.js');
    const rpk = applyProfile(h, profile);
    h.st.setState({ name1: 'User', name2: 'Dr. A (B)', chat: corpus.CHAT() });
    // the baseline is an old version whose ⑤ keeps the first roll of a {{random}} display script
    await useScripts(h, corpus.SCRIPTS().filter(s => !(PROFILES[profile].persist && s.scriptName === 'Dice')));
    const out = [];
    const rec = (label, value) => out.push([label, value]);
    const toggle = (key) => { if (rpk) rpk[key] = !rpk[key]; };
    const counted = countNativeReplaces();

    renderAll(h, rec, 'cold');
    renderAll(h, rec, 'warm');
    for (const key of ['memo', 'prefilter', 'profiler']) {
        toggle(key);
        renderAll(h, rec, `${key} toggled`);
        toggle(key);
        renderAll(h, rec, `${key} restored`);
    }
    h.engine.RegexProvider.instance.clear();
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    renderAll(h, rec, 'after clear');
    // "Measure on this chat" re-renders the chat with the features off and on: nothing it leaves behind may change
    // the output
    document.querySelector('#rpk_measure')?.click();
    await sleep(60);
    await until(() => !document.querySelector('.rpk-measuring'));
    h.st.reseed(); // its renders also rolled {{random}}, as any re-render does
    renderAll(h, rec, 'after measure');

    // A swipe streams into the last message, as StreamingProcessor does: GENERATION_STARTED, live renders, the
    // final render once isFinished is set, then GENERATION_ENDED.
    const { chat } = h.st;
    const last = chat.length - 1;
    const full = chat[last].mes;
    const sp = { messageId: last, isFinished: false, isStopped: false };
    await generationStart(h, 'swipe');
    h.st.setState({ streamingProcessor: sp });
    for (let n = 7; n < full.length; n += 13) {
        chat[last].mes = full.slice(0, n);
        rec(`live display ${n}`, h.st.messageFormatting(chat[last].mes, chat[last].name, false, false, last));
        rec(`live save ${n}`, h.engine.getRegexedString(chat[last].mes, P.AI));
    }
    sp.isFinished = true;
    chat[last].mes = full;
    rec('stream final', h.st.messageFormatting(full, chat[last].name, false, false, last));
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h, 'GENERATION_ENDED', chat.length);
    renderAll(h, rec, 'after stream');
    return { records: out, nativeReplaces: counted.stop() };
}

/** Counts regex executions (RegExp.prototype[Symbol.replace] calls) per pattern source; stop() returns the total. */
function countNativeReplaces() {
    const orig = RegExp.prototype[Symbol.replace];
    const bySource = {};
    let total = 0;
    RegExp.prototype[Symbol.replace] = function (...args) {
        total++;
        bySource[this.source] = (bySource[this.source] ?? 0) + 1;
        return orig.apply(this, args);
    };
    return { bySource, stop: () => { RegExp.prototype[Symbol.replace] = orig; return total; } };
}

export async function smoke(h) {
    h.extension_settings.regex = [script({ findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '[b]$1[/b]' })];
    const out = h.engine.getRegexedString('Hello **world**!', P.AI);
    const re = h.engine.RegexProvider.instance.get('/x/g');
    return { out, wrapped: Object.getPrototypeOf(re) !== RegExp.prototype };
}

/** Runs fn while counting regex executions per pattern source. */
function executionsBySource(fn) {
    const counter = countNativeReplaces();
    try {
        fn();
    } finally {
        counter.stop();
    }
    return counter.bySource;
}

/** The extension's text report (the /regexperf text command), or '' without the extension. */
async function report(h) {
    return h.commands.regexperf ? String(await h.commands.regexperf.callback({}, 'text')) : '';
}

/** Item 1. Case-insensitive patterns whose matches need Unicode case folding (σ/Σ/ς, µ/μ, ſ/s). */
export async function caseFold(h) {
    await useScripts(h, [
        script({ findRegex: '/ΣΟΦΙΑ/gi', replaceString: '[sophia]' }),
        script({ findRegex: '/σ/gi', replaceString: '[sigma]' }),
        script({ findRegex: '/μm/gi', replaceString: '[micrometre]' }),
        script({ findRegex: '/ſun/giu', replaceString: '[sun]' }),
    ]);
    return ['ΟΔΟΣ', 'οδος', 'a 5µm grain', 'Sunday', 'σοφια'].map(s => h.engine.getRegexedString(s, P.AI));
}

/** Item 2. A script's replacement is edited, then the chat reloads (or a preset switches) without RegexProvider.clear(). */
export async function staleEdit(h) {
    const out = [];
    await useScripts(h, [script({ findRegex: '/hello/g', replaceString: 'A' })]);
    out.push(h.engine.getRegexedString('hello there', P.AI));
    // The regex editor saves a new object for the same id, then reloads the chat.
    h.extension_settings.regex = [{ ...h.extension_settings.regex[0], replaceString: 'B' }];
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    out.push(h.engine.getRegexedString('hello there', P.AI));
    // Switching to a preset whose scripts reuse the pattern: PRESET_CHANGED, no clear, no reload.
    h.extension_settings.preset_allowed_regex = { [h.preset.apiId]: [h.preset.name] };
    h.extension_settings.regex = [];
    h.preset.scripts = [script({ findRegex: '/hello/g', replaceString: 'C', markdownOnly: true })];
    await h.eventSource.emit(h.event_types.PRESET_CHANGED, { apiId: h.preset.apiId, name: h.preset.name });
    out.push(h.engine.getRegexedString('hello there', P.AI, { isMarkdown: true }));
    return out;
}

/** Item 3. Matched text that contains macros: SillyTavern substitutes them again after inserting the groups. */
export async function macroInMatch(h) {
    await useScripts(h, [
        script({ findRegex: '/\\[(.*?)\\]/g', replaceString: '($1)' }),
        // a group reference that completes a legacy marker: {user} -> <user>
        script({ findRegex: '/\\{(\\w+)\\}/g', replaceString: '<$1>' }),
        // a trim string with a legacy marker
        script({ findRegex: '/~(.+?)~/g', replaceString: '$1', trimStrings: ['<CHAR>'] }),
    ]);
    const out = [];
    for (const [user, char] of [['Ann', 'Cat'], ['Bob', 'Kit']]) {
        h.st.setState({ name1: user, name2: char });
        out.push(h.engine.getRegexedString('Hi [{{user}}] and [<USER>]', P.AI));
        out.push(h.engine.getRegexedString('Hi {user}', P.AI));
        out.push(h.engine.getRegexedString('~Cat waves~', P.AI));
    }
    out.push(h.engine.getRegexedString('Roll [{{random::1::2::3}}]', P.AI));
    out.push(h.engine.getRegexedString('Roll [{{random::1::2::3}}]', P.AI));
    return out;
}

/** Item 4. ⑤ keeps display output per message; renaming the persona or the character must refresh it. */
export async function persistNames(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [
        script({ findRegex: '/\\bme\\b/g', replaceString: '{{user}}', markdownOnly: true }),
        script({ findRegex: '/\\bthem\\b/g', replaceString: '{{char}}', markdownOnly: true }),
        script({ findRegex: '/\\[(.*?)\\]/g', replaceString: '$1', trimStrings: ['{{char}}'], markdownOnly: true }),
    ]);
    h.st.setState({ name1: 'Ann', name2: 'Cat', chat: [{ name: 'Cat', is_user: false, is_system: false, mes: 'me and them [Cat waves]', extra: {} }] });
    const render = () => h.st.messageFormatting(h.st.chat[0].mes, h.st.chat[0].name, false, false, 0);
    const out = [render(), render()];
    h.st.setState({ name1: 'Bob' });
    out.push(render());
    h.st.chat[0].name = 'Kit'; // the author name SillyTavern passes as ch_name
    h.st.setState({ name2: 'Kit' });
    out.push(render());
    return out;
}

/** Item 5. substituteRegex = 2 (ESCAPED): recognized as its script, memoized, and skipped while streaming. */
export async function escapedSubst(h) {
    h.st.setState({ name1: 'User', name2: 'Dr. A (B)' });
    const s = script({ scriptName: 'Escaped char', findRegex: '/{{char}}: (.+)/g', replaceString: '<b>$1</b>', substituteRegex: 2, markdownOnly: true });
    await useScripts(h, [s]);
    const mes = 'Dr. A (B): hello';
    h.st.setState({ chat: [msg('first'), msg(mes)] });
    const source = h.st.substituteParamsExtended('{{char}}: (.+)', {}, (x) => x.replace(/[.^$*+?{}[\]\\/|()]/g, '\\$&'));
    const display = () => h.engine.getRegexedString(mes, P.AI, { isMarkdown: true });
    const first = display();
    const second = executionsBySource(display)[source] ?? 0;
    // Unknown patterns (compiled outside any script) still get a needle; the literal column must show it.
    'xx abc yy'.replace(h.engine.RegexProvider.instance.get('/abc/g'), 'z');
    await generationStart(h);
    h.st.setState({ streamingProcessor: { messageId: 1, isFinished: false, isStopped: false } });
    const live = h.st.messageFormatting(mes, 'Dr. A (B)', false, false, 1);
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h, 'GENERATION_ENDED', 2);
    return { first, second, live, report: await report(h) };
}

/** Item 8. The hand-checked cases and the fuzzer, in Chrome, against the loaded extension's extractNeedle(). */
export async function needleFuzz(h, { seed, patterns }) {
    const { extractNeedle, buildTemplate, analyzeRedos } = await import(`/scripts/extensions/third-party/${h.variant}/index.js`);
    const f = await import('/harness/needle-fuzz.js');
    return { cases: f.runCases(extractNeedle, buildTemplate, analyzeRedos), fuzz: f.fuzz(extractNeedle, { seed, patterns }) };
}

/** Item 8. Literals inside groups and alternations prefilter; an optional astral character under u is not a needle. */
export async function needleCoverage(h) {
    const group = script({ findRegex: '/(?:<summary>)([\\s\\S]*?)(?:<\\/summary>)/g', replaceString: '$1' });
    const alt = script({ findRegex: '/<thinking>[\\s\\S]*?<\\/thinking>|<think>[\\s\\S]*?<\\/think>/g', replaceString: '' });
    const astral = script({ findRegex: '/💬?"(.+?)"/gu', replaceString: '<q>$1</q>' });
    await useScripts(h, [group, alt, astral]);
    const plain = 'He said "hi" and left.';
    const runs = executionsBySource(() => h.engine.getRegexedString(plain, P.AI));
    const src = (s) => h.engine.RegexProvider.instance.get(s.findRegex).source;
    return {
        out: [plain, 'a <summary>b</summary> <think>c</think>'].map(s => h.engine.getRegexedString(s, P.AI)),
        groupRuns: runs[src(group)] ?? 0,
        altRuns: runs[src(alt)] ?? 0,
    };
}

/** AND prefilter and minimum length: every mandatory literal must be present, shorter messages than the least match skip. */
export async function needleAnd(h) {
    const both = script({ scriptName: 'Both', findRegex: '/x(?:ab)+y/g', replaceString: '!' }); // "xab" & "aby"
    const five = script({ scriptName: 'Five', findRegex: '/\\d{5}/g', replaceString: '#' }); // no literal, at least 5 characters
    const tag = script({ scriptName: 'Tag', findRegex: '/<status>([\\s\\S]*?)<\\/status>/g', replaceString: '$1' }); // "</status>" & "<status>"
    await useScripts(h, [both, five, tag]);
    const src = (s) => h.engine.RegexProvider.instance.get(s.findRegex).source;
    const inputs = ['xab aby', 'xab only', 'xababy', '123', '12345', 'has </status> only', '<status>ok</status>'];
    const out = [];
    const runs = inputs.map(str => executionsBySource(() => out.push(h.engine.getRegexedString(str, P.AI))));
    const per = (s) => runs.map(r => r[src(s)] ?? 0);
    return { out, both: per(both), five: per(five), tag: per(tag), report: await report(h) };
}

/**
 * Shared literal check: each literal is scanned once per input however many scripts look for it; a displayed message
 * (display: true) keeps its answers for its re-renders, a save-time input does not.
 */
export async function litMemo(h, { display }) {
    await useScripts(h, [
        script({ scriptName: 'A1', findRegex: '/<a>\\d/g', replaceString: '1', markdownOnly: display }), // "<a>" twice
        script({ scriptName: 'A2', findRegex: '/<a>\\w/g', replaceString: '2', markdownOnly: display }),
        script({ scriptName: 'B', findRegex: '/<b>/g', replaceString: '3', markdownOnly: display }),
        script({ scriptName: 'C', findRegex: '/<c>/gi', replaceString: '4', markdownOnly: display }), // case-insensitive: a RegExp check, not includes()
        script({ scriptName: 'D', findRegex: '/<d>/g', replaceString: '{{user}}', markdownOnly: display }), // impure: never memoized by ③, still prefiltered
    ]);
    const mes = 'no tags here but <a>y and <D> ' + 'words '.repeat(50);
    const orig = String.prototype.includes;
    const scans = {};
    String.prototype.includes = function (lit, ...rest) {
        if (lit[0] === '<') scans[lit] = (scans[lit] ?? 0) + 1; // the literals (flags.includes('u') and such are not counted)
        return orig.call(this, lit, ...rest);
    };
    const out = [];
    const perRender = [];
    try {
        for (let k = 0; k < 3; k++) {
            const before = Object.values(scans).reduce((a, b) => a + b, 0);
            out.push(h.engine.getRegexedString(mes, P.AI, display ? { isMarkdown: true } : {}));
            perRender.push(Object.values(scans).reduce((a, b) => a + b, 0) - before);
        }
    } finally {
        String.prototype.includes = orig;
    }
    return { out, scans, perRender };
}

/** Item 6. Memo memory budget: with a 1 MB budget, old large entries are evicted (LRU) well before the entry cap; one stretch of calls that is larger than it keeps what fits. */
export async function memoBudget(h) {
    applyProfile(h, { memoMaxMB: 1, memoMaxLen: 20000 });
    const s = script({ findRegex: '/x/g', replaceString: 'y' });
    await useScripts(h, [s]);
    const inputs = Array.from({ length: 100 }, (_, i) => `${i} ` + 'x'.repeat(10000));
    const outs = [];
    for (const str of inputs) {
        outs.push(h.engine.getRegexedString(str, P.AI));
        await sleep(0); // a stretch of its own each
    }
    const source = h.engine.RegexProvider.instance.get(s.findRegex).source;
    const runs = (texts) => executionsBySource(() => texts.forEach(str => h.engine.getRegexedString(str, P.AI)))[source] ?? 0;
    const [runsFirst, runsLast] = [runs([inputs[0]]), runs([inputs[99]])];
    await sleep(0);
    const prompt = Array.from({ length: 100 }, (_, i) => `p${i} ` + 'x'.repeat(10000));
    const whole = [];
    for (let k = 0; k < 3; k++) {
        whole.push(runs(prompt));
        await sleep(0);
    }
    return { ok: outs.every((o, i) => o === `${i} ` + 'y'.repeat(10000)), runsFirst, runsLast, whole };
}

/** Item 7. Display scripts outside a generation do not build getContext(); during one, the exact check still decides. */
export async function streamingCheck(h) {
    await useScripts(h, [
        script({ findRegex: '/a/g', replaceString: 'A', markdownOnly: true }),
        script({ findRegex: '/b/g', replaceString: 'B', markdownOnly: true }),
    ]);
    h.st.setState({ chat: [msg('ab')] });
    const display = () => h.engine.getRegexedString('ab', P.AI, { isMarkdown: true });
    const contexts = (fn) => {
        const before = h.calls.getContext;
        const out = fn();
        return [out, h.calls.getContext - before];
    };
    const r = {};
    display(); // builds the script info once after the chat change
    [r.idle, r.idleContexts] = contexts(display);
    await generationStart(h, 'normal', true); // a dry run never streams
    [r.dryRun, r.dryRunContexts] = contexts(display);
    await generationStart(h);
    h.st.setState({ streamingProcessor: { messageId: 0, isFinished: false, isStopped: false } });
    r.live = display();
    h.st.streamingProcessor.isFinished = true;
    r.finished = display();
    // a processor that is neither finished nor stopped, but whose request was aborted, is no stream any more
    Object.assign(h.st.streamingProcessor, { isFinished: false, abortController: { signal: { aborted: true } } });
    await generationEnd(h, 'GENERATION_STOPPED');
    r.afterStop = display();
    return r;
}

/** Two scripts with the same pattern: each must get its own output (memo) and only display scripts stream-skip. */
export async function sharedPattern(h) {
    const thinking = '/<thinking>[\\s\\S]*?<\\/thinking>/g';
    await useScripts(h, [
        script({ scriptName: 'Hide thinking', findRegex: thinking, replaceString: '', promptOnly: true }),
        script({ scriptName: 'Fold thinking', findRegex: thinking, replaceString: '<details>{{match}}</details>', markdownOnly: true }),
        script({ scriptName: 'Save-time', findRegex: '/foo/g', replaceString: 'bar' }),
        script({ scriptName: 'Display', findRegex: '/foo/g', replaceString: 'baz', markdownOnly: true }),
    ]);
    const mes = 'A <thinking>x</thinking> B';
    const out = [h.engine.getRegexedString(mes, P.AI, { isPrompt: true }), h.engine.getRegexedString(mes, P.AI, { isMarkdown: true })];
    await generationStart(h);
    h.st.setState({ streamingProcessor: { messageId: 0, isFinished: false, isStopped: false } });
    out.push(h.engine.getRegexedString('foo', P.AI)); // what cleanUpMessage() runs on every streamed chunk
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h, 'GENERATION_ENDED', 1);
    return out;
}

/** ⑤ The persisted display output also depends on the message depth and on each script's placement. */
export async function persistDepth(h) {
    applyProfile(h, { persist: true });
    const hp = script({ findRegex: '/\\[HP\\]/g', replaceString: '<meter>', markdownOnly: true, maxDepth: 0 });
    const shout = script({ findRegex: '/!/g', replaceString: '!!', markdownOnly: true, placement: [P.AI] });
    await useScripts(h, [hp, shout]);
    const m = (isUser, mes) => ({ name: isUser ? 'User' : 'Char', is_user: isUser, is_system: false, mes, extra: {} });
    h.st.setState({ chat: [m(false, 'Hi [HP]')] });
    const render = (i) => h.st.messageFormatting(h.st.chat[i].mes, h.st.chat[i].name, false, h.st.chat[i].is_user, i);
    const out = [render(0)]; // depth 0
    h.st.chat.push(m(true, 'Yo!'));
    out.push(render(1), render(0)); // message 0 is now at depth 1
    h.st.chat.push(m(false, 'Next [HP]'));
    out.push(render(2));
    shout.placement = [P.AI, P.USER]; // the regex editor saves, then reloads the chat
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    out.push(render(1));
    return out;
}

/** Item 17. Everything the panel, the report, the slash command and the toasts show, after some activity. */
export async function uiTexts(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [
        script({ scriptName: 'Status card', findRegex: '/<status>([\\s\\S]*?)<\\/status>/g', replaceString: '<b>$1</b>', markdownOnly: true }),
        script({ scriptName: 'Greedy', findRegex: '/x.*y/g', replaceString: 'z' }),
        script({ scriptName: 'Nobody', findRegex: '/nothing-here/g', replaceString: '' }),
        script({ scriptName: 'Digits', findRegex: '/\\d+/g', replaceString: '#' }), // no literal: shows "none"
    ]);
    h.st.setState({ chat: [msg('x <status>ok</status> y')] });
    for (let i = 0; i < 3; i++) {
        h.engine.getRegexedString(h.st.chat[0].mes, P.AI);
        h.st.messageFormatting(h.st.chat[0].mes, 'Char', false, false, 0);
    }
    const root = panel(true);
    if (!root) return null;
    const texts = new Set();
    const walk = (el) => {
        for (const node of el.childNodes) {
            if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) texts.add(node.textContent.trim());
            if (node.nodeType === Node.ELEMENT_NODE) {
                if (node.title) texts.add(node.title);
                walk(node);
            }
        }
    };
    walk(root);
    const litTitles = Object.fromEntries([...root.querySelectorAll('#rpk_table tbody tr')].map(tr => [nameIn(tr), tr.querySelector('.rpk-col-lit').title]));
    const reportText = await report(h); // with the table rows, before the stats reset below
    root.querySelector('#rpk_reset').click();
    return {
        texts: [...texts],
        all: root.innerText + '\n' + [...root.querySelectorAll('[title]')].map(e => e.title).join('\n'),
        report: reportText,
        help: h.commands.regexperf.helpString,
        toasts: h.toasts.map(([, msg]) => msg),
        litTitles,
    };
}

/** The panel's headline numbers as shown: the summary's key figures by key, the table rows and the empty-table text. */
function panelNumbers() {
    const root = panel(true);
    const figures = Object.fromEntries([...root.querySelectorAll('#rpk_summary [data-k]')].map(el => [el.dataset.k, el.textContent]));
    const rows = [...root.querySelectorAll('#rpk_table tbody tr[data-i]')];
    return {
        figures,
        summary: root.querySelector('#rpk_summary').textContent,
        rows: rows.length,
        skipped: rows[0]?.querySelector('.rpk-col-skips')?.textContent,
        empty: root.querySelector('#rpk_table tbody .rpk-empty')?.textContent ?? '',
        panel: root.querySelector('#rpk_summary').textContent + root.querySelector('#rpk_table').textContent,
    };
}

/** Numbers that used to mislead: an estimate of 0.00 ms before anything ran, and rows for patterns that never ran. */
export async function numbers(h) {
    await useScripts(h, [script({ scriptName: 'Tagged', findRegex: '/<tag>/g', replaceString: '' })]);
    h.engine.getRegexedString('', P.USER); // compiles (wraps) the pattern without running it on anything
    const before = panelNumbers();
    for (let i = 0; i < 3; i++) h.engine.getRegexedString(`no tag here ${i}`, P.AI); // prefiltered: skipped, never run
    const skippedOnly = panelNumbers();
    for (let i = 0; i < 2; i++) h.engine.getRegexedString(`<tag> ${i}`, P.AI);
    const few = panelNumbers();
    for (let i = 2; i < 6; i++) h.engine.getRegexedString(`<tag> ${i}`, P.AI);
    const after = panelNumbers();
    return { before, skippedOnly, few, after };
}

/** Item 17. Keys whose translation in this locale is not the expected value (e.g. SillyTavern already translates them). */
export function translations(h, entries) {
    return entries.filter(([key, value]) => h.i18n.translate(key) !== value);
}

const slowRegex = '/[\\s\\S]*?ZZZ/g'; // no match in the chat below: quadratic scan, prefiltered by "ZZZ"

/** Item 9. "Measure on this chat": renders the chat with the features off and on; stats are left as they were. */
export async function measure(h) {
    await useScripts(h, [script({ scriptName: 'Slow', findRegex: slowRegex, replaceString: '', markdownOnly: true }),
        script({ scriptName: 'Bold', findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true })]);
    const long = 'word **bold** '.repeat(400);
    const mes = (i) => `${i} ${i === 5 ? long.repeat(6) : long}`; // message 5 is six times longer: the slowest
    h.st.setState({ chat: Array.from({ length: 8 }, (_, i) => msg(mes(i))) });
    h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
    const table = async () => (await report(h)).split('\n\n')[1]; // the per-script rows
    const before = await table();
    const root = panel();
    const button = root?.querySelector('#rpk_measure');
    if (!button) return null;
    button.click();
    await until(() => root.querySelector('#rpk_measure_result').textContent);
    return {
        text: root.querySelector('#rpk_measure_result p')?.textContent ?? root.querySelector('#rpk_measure_result').textContent,
        slowest: root.querySelector('#rpk_measure_result p.rpk-dim')?.textContent ?? '',
        report: await report(h),
        statsUnchanged: (await table()) === before,
        chatUnchanged: h.st.chat.every((m, i) => m.mes === mes(i)),
    };
}

/** Per-row stopwatch: re-renders the chat without one script and shows the time it costs in the row; stats untouched. */
export async function rowMeasure(h) {
    applyProfile(h, { prefilter: false, boost: false }); // the stopwatch keeps ② and ⑩ as set: off, so the slow script really runs, and slowly
    await useScripts(h, [
        script({ scriptName: 'Slow', findRegex: slowRegex, replaceString: '', markdownOnly: true }),
        script({ scriptName: 'Bold', findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true }),
    ]);
    const long = 'word **bold** '.repeat(900); // the quadratic script dominates by far
    h.st.setState({ chat: Array.from({ length: 8 }, (_, i) => msg(`${i} ${long}`)) });
    h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
    const table = async () => (await report(h)).split('\n\n')[1];
    const before = await table();
    const root = panel(true);
    const watch = rowOf(root, 'Slow')?.querySelector('.rpk-measure-row');
    if (!watch) return null;
    watch.click();
    await until(() => rowOf(root, 'Slow').querySelector('.rpk-row-ms'));
    const cell = rowOf(root, 'Slow').querySelector('.rpk-row-ms');
    return {
        text: cell?.textContent ?? '',
        title: cell?.title ?? '',
        boldHas: !!rowOf(root, 'Bold').querySelector('.rpk-row-ms'),
        toasts: h.toasts.map(([, m]) => m),
        statsUnchanged: (await table()) === before,
        chatUnchanged: h.st.chat.every((m, i) => m.mes === `${i} ${long}`),
    };
}

/** Order conflicts: an earlier script removes what a later one would have matched; unrelated pairs are not flagged. */
export async function orderConflict(h, { long = false } = {}) {
    await useScripts(h, [
        script({ scriptName: 'Strip tag', findRegex: '/<x>/g', replaceString: '' }), // removes "<x>", which Tagged needs
        script({ scriptName: 'Tagged', findRegex: '/<x>y/g', replaceString: 'Z' }),
        script({ scriptName: 'Quiet', findRegex: '/<q>/g', replaceString: '' }), // never matches: changes nothing
        script({ scriptName: 'After quiet', findRegex: '/<r>/g', replaceString: 'R' }),
    ]);
    const pad = long ? 'p'.repeat(5000) : '';
    const out = [];
    for (let i = 0; i < 3; i++) out.push(h.engine.getRegexedString(`a <x>y b ${i} ${pad}`, P.AI)); // the conflict, three times
    out.push(h.engine.getRegexedString('plain <r> text', P.AI)); // Quiet did not change the text: no conflict
    out.push(h.engine.getRegexedString('no y: <x> here', P.AI)); // Tagged would not have matched anyway
    const root = panel(true);
    const badge = (name) => rowOf(root, name)?.querySelector('.rpk-badge[title*="runs first"]');
    return {
        out,
        summary: root?.querySelector('#rpk_summary').textContent ?? '',
        taggedBadge: badge('Tagged')?.title ?? null,
        otherBadges: ['Strip tag', 'Quiet', 'After quiet'].map(n => badge(n)?.title ?? null),
        report: await report(h),
    };
}

/** Items 10–13. Report columns and warnings: estimate, changed count, replacer time, nested quantifiers, spikes. */
export async function insights(h, arg) {
    const longHead = !!arg?.longHead;
    await useScripts(h, [
        script({ scriptName: 'Changes', findRegex: '/\\bcat\\b/g', replaceString: 'dog' }),
        script({ scriptName: 'Never changes', findRegex: '/\\d{5}/g', replaceString: 'N' }), // never matches either
        script({ scriptName: 'Same', findRegex: '/\\bsat\\b/g', replaceString: 'sat' }), // matches, leaves the text as it is
        script({ scriptName: 'Rarely runs', findRegex: '/\\d{6}/g', replaceString: 'N', placement: [P.USER] }),
        script({ scriptName: 'Slow regex', findRegex: '/x[\\s\\S]*?\\d{3}/g', replaceString: '' }), // needle "x": each one scans to the end
        script({ scriptName: 'Slow macro', findRegex: '/@/g', replaceString: '{{slow}}' }), // 2 ms per match
        script({ scriptName: 'Nested', findRegex: '/(?:\\w+\\s?)+!/g', replaceString: '!' }), // never runs: no "!"
    ]);
    const long = 'lorem ipsum x '.repeat(500);
    for (let i = 0; i < 25; i++) {
        const mes = `msg ${i}: the cat sat ${long}`;
        h.engine.getRegexedString(mes, P.AI);
        h.engine.getRegexedString(mes, P.AI); // memo hits for the pure scripts
    }
    for (let i = 0; i < 3; i++) h.engine.getRegexedString(`user ${i}`, P.USER);
    for (let i = 0; i < 3; i++) h.engine.getRegexedString('@'.repeat(longHead ? 100 : 30) + i, P.AI); // ~60 ms per call (200 ms with longHead)
    const root = panel(true);
    const badges = Object.fromEntries([...root?.querySelectorAll('#rpk_table tbody tr[data-i]') ?? []].map(tr => [
        nameIn(tr),
        Object.fromEntries([...tr.querySelectorAll('.rpk-badge')].map(b => [b.textContent, b.title])),
    ]));
    return { text: await report(h), badges, rows: (await json(h))?.rows };
}

/** Exports and slash verbs: JSON and CSV copies and commands, /regexperf measure, /regexperf off <name>. */
export async function exports(h) {
    const scripts = [
        script({ scriptName: 'Alpha, "quoted"', findRegex: '/alpha/g', replaceString: 'A' }),
        script({ scriptName: 'Beta', findRegex: '/beta/g', replaceString: 'B', markdownOnly: true }),
        script({ scriptName: 'Betamax', findRegex: '/max/g', replaceString: 'M' }),
    ];
    await useScripts(h, scripts);
    const template = await (await fetch('/scripts/extensions/regex/scriptTemplate.html')).text();
    for (const s of scripts) { // SillyTavern's script list, as in rowActions()
        const row = $(template).attr('id', s.id);
        row.find('.disable_regex').prop('checked', !!s.disabled).on('input', function () { s.disabled = !!$(this).prop('checked'); });
        row.find('.regex-toggle-on').on('click', () => row.find('.disable_regex').prop('checked', true).trigger('input'));
        $('#saved_regex_scripts').append(row);
    }
    h.st.setState({ chat: [msg('alpha beta max')] });
    for (let i = 0; i < 3; i++) h.engine.getRegexedString(`alpha beta ${i}`, P.AI);
    const cmd = h.commands.regexperf;
    const run = (arg) => cmd.callback({}, arg);
    const copied = [];
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { copied.push(text); } }, configurable: true });
    const root = panel();
    for (const id of ['rpk_copy_json', 'rpk_copy_csv']) root.querySelector('#' + id)?.click();
    await sleep(0);
    return {
        text: await run('text'),
        json: await run('json'),
        csv: await run('csv'),
        copied,
        measure: await run('measure'),
        measureShown: root.querySelector('#rpk_measure_result').textContent,
        offMissing: await run('off nope'),
        offAmbiguous: await run('off beta'), // Beta and Betamax contain it...
        offExact: await run('off BETA'), // ...but an exact (case-insensitive) name wins
        offPartial: await run('off max'),
        offNone: await run('off'),
        disabled: h.extension_settings.regex.map(s => !!s.disabled), // saved through the engine: new script objects
        help: cmd.helpString,
    };
}

/** Auto-measure after a chat opens (option, default off) and the one-time "# Messages to Load" hint. */
export async function chatOpen(h) {
    const root = panel();
    const box = root.querySelector('#rpk_autoMeasure');
    const limit = root.querySelector('#rpk_loadHintMs');
    if (!box || !limit) return null;
    const before = { auto: h.extension_settings.regex_perf_kit.autoMeasure, hintMs: h.extension_settings.regex_perf_kit.loadHintMs };
    await useScripts(h, [script({ scriptName: 'Slow macro', findRegex: '/@/g', replaceString: '{{slow}}', markdownOnly: true })]); // 2 ms per match
    h.st.setState({ chat: Array.from({ length: 4 }, (_, i) => msg(`${i} ${'@'.repeat(20)}`)) });
    const open = async () => { // SillyTavern renders every message, then announces the chat
        h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    };
    await open();
    const quiet = h.toasts.length; // defaults: no hint (3000 ms), no auto-measure
    limit.value = '100';
    limit.dispatchEvent(new Event('change'));
    await open();
    const hints = () => h.toasts.filter(([, m]) => m.startsWith('Rendering this chat took')).length;
    const measures = () => h.toasts.filter(([, m]) => m.startsWith('This chat (')).length;
    const afterHint = { hints: hints(), measures: measures(), text: h.toasts.at(-1)?.[1] };
    await open();
    const second = { hints: hints(), measures: measures() };
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    h.st.setState({ chatId: h.st.chatId + '-next' }); // auto-measure is for a chat opened, not the same one printed again
    await open();
    await until(() => measures() > 0);
    const auto = { hints: hints(), measures: measures(), shown: root.querySelector('#rpk_measure_result').textContent, setting: h.extension_settings.regex_perf_kit.autoMeasure };
    return { before, quiet, afterHint, second, auto };
}

/** "Reset settings" restores the defaults; open <details> sections are remembered in settings.ui. */
export async function resetSettings(h) {
    const root = panel();
    const button = root.querySelector('#rpk_reset_settings');
    if (!button) return null;
    const rpk = h.extension_settings.regex_perf_kit;
    const sections = () => Object.fromEntries([...root.querySelectorAll('details[data-section]')].map(d => [d.dataset.section, d.open]));
    const openAtStart = sections();
    setControl(root, 'rpk_prefilter', false);
    setControl(root, 'rpk_memoMaxEntries', 4);
    setControl(root, 'rpk_persistDbMaxMB', 2);
    const changed = { prefilter: rpk.prefilter, memoMaxEntries: rpk.memoMaxEntries, persistDbMaxMB: rpk.persistDbMaxMB };
    const saves = h.st.counters.saveSettings;
    button.click();
    await sleep(20); // the confirmation popup answers
    const after = { ...rpk };
    const controls = { prefilter: root.querySelector('#rpk_prefilter').checked, memoMaxEntries: root.querySelector('#rpk_memoMaxEntries').value, persistDbMaxMB: root.querySelector('#rpk_persistDbMaxMB').value };
    const limits = root.querySelector('details[data-section="limits"]');
    limits.open = true;
    await sleep(0); // the toggle event is queued
    const uiAfterOpen = JSON.parse(JSON.stringify(rpk.ui ?? null));
    limits.open = false;
    await sleep(0);
    return { openAtStart, changed, after, controls, saved: h.st.counters.saveSettings - saves, uiAfterOpen, uiAfterClose: JSON.parse(JSON.stringify(rpk.ui ?? null)), toast: h.toasts.at(-1)?.[1] };
}

/** Other wrappers of RegexProvider.instance.get: one that was there first (?prewrap=1), or one installed later. */
export async function wrapperWarning(h, arg) {
    const replaceLater = !!arg?.replaceLater;
    const root = panel();
    const inst = h.engine.RegexProvider.instance;
    if (replaceLater) {
        const prev = inst.get.bind(inst);
        inst.get = (regexString) => prev(regexString); // a wrapper that still calls ours...
        panel(true);
    }
    await useScripts(h, [script({ findRegex: '/x/g', replaceString: 'y' })]);
    const out = h.engine.getRegexedString('x', P.AI);
    panel(true);
    const summary = root?.querySelector('#rpk_summary').textContent ?? '';
    const warns = h.warnings.filter(w => w.includes('get()'));
    panel(true);
    return { out, summary, warns, warnsAfterSecondRender: h.warnings.filter(w => w.includes('get()')).length };
}

/** Item 14. Clicking a table row opens the script in SillyTavern's regex editor; the row's off button disables it. */
export async function rowActions(h) {
    const scripts = [script({ scriptName: 'Alpha', findRegex: '/alpha/g', replaceString: 'A' }), script({ scriptName: 'Beta', findRegex: '/beta/g', replaceString: 'B' })];
    await useScripts(h, scripts);
    // SillyTavern's script list, built from its real scriptTemplate.html with the handlers renderScript() binds
    const template = await (await fetch('/scripts/extensions/regex/scriptTemplate.html')).text();
    const events = [];
    for (const s of scripts) {
        const row = $(template).attr('id', s.id);
        row.find('.edit_existing_regex').on('click', () => events.push(`edit ${s.id}`));
        row.find('.disable_regex').prop('checked', !!s.disabled).on('input', function () {
            s.disabled = !!$(this).prop('checked');
            events.push(`save ${s.id} disabled=${s.disabled}`);
        });
        row.find('.regex-toggle-on').on('click', () => row.find('.disable_regex').prop('checked', true).trigger('input'));
        $('#saved_regex_scripts').append(row);
    }
    'alpha beta'.replace(h.engine.RegexProvider.instance.get('/alpha/g'), 'A');
    'beta'.replace(h.engine.RegexProvider.instance.get('/beta/g'), 'B');
    'gamma'.replace(h.engine.RegexProvider.instance.get('/gamma/g'), 'C'); // not a script: no actions
    const root = panel(true);
    rowOf(root, 'Alpha')?.querySelector('td:nth-child(2)')?.click();
    rowOf(root, 'Beta')?.querySelector('.rpk-off')?.click();
    await sleep(0);
    return {
        events,
        ids: scripts.map(s => s.id),
        disabled: h.extension_settings.regex.map(s => !!s.disabled), // saved through the engine: new script objects
        unknownHasActions: !!root.querySelector('#rpk_table tbody tr[title*="gamma"] .rpk-off, #rpk_table tbody tr[title*="gamma"] .rpk-edit'),
    };
}

/** Sortable table and name filter: per session, not saved. */
export async function sortFilter(h) {
    await useScripts(h, [
        script({ scriptName: 'Beta', findRegex: '/b/g', replaceString: 'B' }),
        script({ scriptName: 'Alpha', findRegex: '/a/g', replaceString: 'A' }),
        script({ scriptName: 'Gamma', findRegex: '/g/g', replaceString: 'G' }),
    ]);
    for (let i = 0; i < 3; i++) h.engine.getRegexedString(`ab ${i}`, P.AI); // Beta and Alpha run 3 times, Gamma 0 (skipped)
    h.engine.getRegexedString('aaaa 9', P.AI); // Alpha runs once more: 4
    const root = panel(true);
    const names = () => [...root.querySelectorAll('#rpk_table tbody tr[data-i]')].map(tr => nameIn(tr));
    const ranks = () => [...root.querySelectorAll('#rpk_table tbody tr[data-i]')].map(tr => tr.querySelector('.rpk-col-rank').textContent);
    const header = (col) => root.querySelector(`#rpk_table thead th[data-col="${col}"]`);
    const out = { initial: names(), initialRanks: ranks() };
    header('runs').click();
    out.byRuns = names();
    out.runsHeader = header('runs').textContent;
    header('runs').click();
    out.byRunsAsc = names();
    out.runsHeaderAsc = header('runs').textContent;
    out.ranksAsc = ranks();
    header('name').click();
    out.byName = names();
    header('act').click(); // not sortable: nothing changes
    out.afterAct = names();
    const filter = root.querySelector('#rpk_filter');
    filter.value = 'A';
    filter.dispatchEvent(new Event('input'));
    out.filtered = names();
    filter.value = 'zzz';
    filter.dispatchEvent(new Event('input'));
    out.noneLeft = root.querySelector('#rpk_table tbody .rpk-empty')?.textContent ?? '';
    out.saved = Object.keys(h.extension_settings.regex_perf_kit).filter(k => /sort|nameFilter/i.test(k));
    out.settingsSaves = h.st.counters.saveSettings;
    return out;
}

/** Item 15. Hidden limits are editable in the panel; memo memory and this chat's ⑤ size are shown. */
export async function limits(h) {
    const root = panel();
    const rpk = h.extension_settings.regex_perf_kit;
    const found = ['rpk_memoMaxEntries', 'rpk_memoMaxLen', 'rpk_memoMaxMB', 'rpk_persistMaxLen'].map(id => !!root.querySelector('#' + id));
    if (found.includes(false)) return { found };
    await useScripts(h, [script({ findRegex: '/x/g', replaceString: 'y', markdownOnly: true })]);
    for (let i = 0; i < 10; i++) h.engine.getRegexedString(`x ${i}`, P.AI, { isMarkdown: true });
    setControl(root, 'rpk_memoMaxEntries', 4);
    setControl(root, 'rpk_memoMaxLen', '-5');
    setControl(root, 'rpk_memoMaxMB', 'abc');
    setControl(root, 'rpk_persistMaxLen', 123456.7);
    const values = { memoMaxEntries: rpk.memoMaxEntries, memoMaxLen: rpk.memoMaxLen, memoMaxMB: rpk.memoMaxMB, persistMaxLen: rpk.persistMaxLen };
    rpk.persist = true;
    h.st.setState({ chat: [0, 1, 2].map(i => msg(`x ${i}`)) });
    h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
    panel(true);
    return { found, values, usage: root.querySelector('#rpk_usage')?.textContent ?? '' };
}

/**
 * ⑤ key: two same-length messages with the same fnv1a hash must not share a stored result. What a version before 0.5.0
 * left in the chat file (extra.regex_perf_cache) is neither served nor touched.
 */
export async function persistKey(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [script({ findRegex: '/o/g', replaceString: '0', markdownOnly: true })]);
    const [a, b] = ['zhjotclp', 'tiofsnfk']; // fnv1a("zhjotclp") === fnv1a("tiofsnfk") === 2945646617
    h.st.setState({ chat: [msg(a)] });
    const render = () => h.st.messageFormatting(h.st.chat[0].mes, 'Char', false, false, 0);
    const out = [render()];
    h.st.chat[0].mes = b; // edited to a colliding message of the same length
    out.push(render(), render());
    const rows = await idbRows(h);
    const row = rows.find(r => r.h === out[1]);
    let legacy = null;
    if (row) { // the baseline has no rows: the chat-file steps are for the current code (and plain SillyTavern, which ignores the entry)
        h.st.setState({ chatId: 'legacy-' + h.st.chatId }); // another chat: nothing stored for it, so ⑤ could find the chat-file entry only
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        await settle(h);
        setControl(panel(), 'rpk_htmlMemo', false); // ⑨ (memory, not per chat) would serve the message first
        h.st.chat[0].extra.regex_perf_cache = { k: row.k, v: 'OLD' };
        out.push(render());
        legacy = { ...h.st.chat[0].extra.regex_perf_cache };
    }
    return { out, key: row?.k ?? null, rows: rows.length, legacy, legacyChatRows: row ? (await idbRows(h)).length : null };
}

/** ⑤ budget: beyond persistDbMaxMB (all chats) the rows stored longest ago are dropped first. */
export async function persistBudget(h) {
    applyProfile(h, { persist: true, persistDbMaxMB: 1, persistMaxLen: 100000, sanitizeMemo: false }); // rows of the HTML alone, for the arithmetic
    await useScripts(h, [script({ findRegex: '/x/g', replaceString: 'y', markdownOnly: true })]);
    const body = 'x'.repeat(24000); // each row is ≈48 KB (2 bytes a character): 1 MB holds 21, the trim stops at 90%
    h.st.setState({ chat: Array.from({ length: 26 }, (_, i) => msg(`${i} ${body}`)) });
    h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
    const rows = await idbRows(h);
    const stored = h.st.chat.map((m, i) => rows.some(r => parseInt(r.h) === i));
    const bytes = rows.reduce((a, r) => a + r.n, 0);
    const root = panel(true);
    const usage = root.querySelector('#rpk_usage')?.textContent ?? '';
    const hasLimit = setControl(root, 'rpk_persistDbMaxMB', 2);
    return { stored, bytes, usage, hasLimit, limit: h.extension_settings.regex_perf_kit.persistDbMaxMB, inChat: h.st.chat.some(m => m.extra.regex_perf_cache) };
}

/** Item 16. Compromise mode: while streaming, display scripts format the completed lines at most every N ms. */
export async function streamThrottle(h, { throttle }) {
    applyProfile(h, { streamingThrottle: throttle, streamingThrottleMs: 500 });
    const bold = script({ findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true });
    await useScripts(h, [bold]);
    h.st.setState({ chat: [msg('')] });
    const source = h.engine.RegexProvider.instance.get(bold.findRegex).source;
    const realNow = performance.now.bind(performance);
    let clock = 0;
    performance.now = () => clock;
    const ticks = [[0, 'A **one**\nB **t'], [100, 'A **one**\nB **two**\nC **th'], [600, 'A **one**\nB **two**\nC **three**\nD **f'], [700, 'A **one**\nB **two**\nC **three**\nD **fou']];
    const out = [];
    try {
        await generationStart(h);
        const sp = { messageId: 0, isFinished: false, isStopped: false };
        h.st.setState({ streamingProcessor: sp });
        for (const [at, text] of ticks) {
            clock = at;
            h.st.chat[0].mes = text;
            const runs = executionsBySource(() => out.push(h.st.messageFormatting(text, 'Char', false, false, 0)))[source] ?? 0;
            out.push(runs);
        }
        clock = 800;
        sp.isFinished = true;
        const final = 'A **one**\nB **two**\nC **three**\nD **four**';
        h.st.chat[0].mes = final;
        out.push(h.st.messageFormatting(final, 'Char', false, false, 0));
        h.st.setState({ streamingProcessor: null });
        await generationEnd(h, 'GENERATION_ENDED', 1);
    } finally {
        performance.now = realNow;
    }
    return out;
}

/** The user-facing surface the baseline already had: settings, controls, toggles, /regexperf, clearing ⑤. */
export async function ux(h) {
    const root = panel();
    const rpk = h.extension_settings.regex_perf_kit;
    const initial = { ...rpk };
    const ids = [...root.querySelectorAll('[id]')].map(e => e.id);
    const checked = Object.fromEntries(['rpk_profiler', 'rpk_prefilter', 'rpk_memo', 'rpk_streaming', 'rpk_persist']
        .map(id => [id, { checked: root.querySelector('#' + id).checked, disabled: root.querySelector('#' + id).disabled }]));
    // toggling memo off clears it: the next run executes again
    await useScripts(h, [script({ findRegex: '/x/g', replaceString: 'y' })]);
    h.engine.getRegexedString('x', P.AI);
    const memoBox = root.querySelector('#rpk_memo');
    const saves = h.st.counters.saveSettings;
    memoBox.checked = false;
    memoBox.dispatchEvent(new Event('change'));
    memoBox.checked = true;
    memoBox.dispatchEvent(new Event('change'));
    const rerun = executionsBySource(() => h.engine.getRegexedString('x', P.AI)).x ?? 0;
    const toggled = { memo: rpk.memo, saved: h.st.counters.saveSettings - saves, rerun };
    // /regexperf: reset returns a message, text returns the report, no argument opens it in a popup
    const cmd = h.commands.regexperf;
    const slash = {
        name: cmd.name,
        args: cmd.unnamedArgumentList.map(a => a.description),
        reset: await cmd.callback({}, 'reset'),
        textStarts: String(await cmd.callback({}, 'text')).split('\n')[0].replace(/\(.*\)/, ''),
        popup: (await cmd.callback({}, ''), h.popups.map(p => /^<pre class="rpk-report">/.test(p.content))),
    };
    // ⑤: the result is stored (the baseline: in the chat; now: a row in IndexedDB), then cleared by the button
    rpk.persist = true;
    h.st.setState({ chat: [msg('x')] });
    h.st.messageFormatting('x', 'Char', false, false, 0);
    const storedInChat = Object.keys(h.st.chat[0].extra.regex_perf_cache ?? {}).sort();
    const stored = (await idbRows(h)).map(r => Object.keys(r).sort().join());
    const chatSaves = h.st.counters.saveChat;
    const toastsBefore = h.toasts.length;
    root.querySelector('#rpk_clear_persist').click();
    for (let i = 0; i < 200 && h.toasts.length === toastsBefore; i++) await sleep(10); // the button awaits the database
    const cleared = { left: 'regex_perf_cache' in h.st.chat[0].extra, saved: h.st.counters.saveChat - chatSaves, toast: h.toasts.at(-1)?.[1], rows: (await idbRows(h)).length };
    return { initial, ids, checked, toggled, slash, stored, storedInChat, cleared, note: root.querySelector('#rpk_persist_note').textContent };
}

/**
 * Feature list 3, row 3. A ⑤ hit sets bypass; if something throws between the two hooks (here: another extension's
 * wrapper of get()), the prompt-side regex that runs next must not be skipped.
 */
export async function bypassStuck(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [
        script({ findRegex: '/x/g', replaceString: 'y', markdownOnly: true }),
        script({ findRegex: '/p/g', replaceString: 'q', promptOnly: true }),
    ]);
    h.st.setState({ chat: [msg('x')] });
    const render = () => h.st.messageFormatting(h.st.chat[0].mes, h.st.chat[0].name, false, false, 0);
    const out = [render(), render()]; // the second render is served from ⑤
    // messageFormatting()'s own code between the hooks throws once (a served render runs no script that could): the
    // hooks' errors are caught by SillyTavern's MessageFormatter, this one reaches the caller
    const orig = String.prototype.replaceAll;
    let armed = true;
    String.prototype.replaceAll = function (find, ...rest) {
        if (armed && find === '\\begin{align*}') {
            armed = false;
            throw new Error('boom');
        }
        return orig.call(this, find, ...rest);
    };
    let threw = false;
    try {
        render();
    } catch {
        threw = true;
    } finally {
        String.prototype.replaceAll = orig;
    }
    await Promise.resolve(); // the next task: a generation builds its prompt
    out.push(threw, h.engine.getRegexedString('p', P.AI, { isPrompt: true }), render());
    return out;
}

/** Feature list 3, row 4. Editing a prompt-only script must not invalidate the ⑤ results of display scripts. */
export async function persistDisplayVersion(h) {
    applyProfile(h, { persist: true });
    const display = script({ scriptName: 'D', findRegex: '/a/g', replaceString: 'b', markdownOnly: true });
    const prompt = script({ scriptName: 'P', findRegex: '/p/g', replaceString: 'q', promptOnly: true });
    await useScripts(h, [display, prompt]);
    h.st.setState({ chat: [msg('a p')] });
    const render = () => h.st.messageFormatting(h.st.chat[0].mes, h.st.chat[0].name, false, false, 0);
    const bypasses = async () => (h.commands.regexperf ? (await json(h)).totals.bypass : 0);
    const out = [];
    const step = async () => { out.push(render(), await bypasses()); };
    await step();
    await step();
    await useScripts(h, [display, { ...prompt, replaceString: 'r' }]); // the editor saves a new object for the same id, then reloads the chat
    await step();
    await useScripts(h, [{ ...display, replaceString: 'c' }, { ...prompt, replaceString: 'r' }]);
    await step();
    return out;
}

/** Feature list 3, row 2. A find pattern with a dynamic macro compiles to a new string on every run. */
export async function dynamicFind(h) {
    h.st.setState({ name1: 'Ann', name2: 'Cat', chat: [msg('[a] [b] Ann!')] });
    await useScripts(h, [
        script({ scriptName: 'Dyn', findRegex: '/\\[{{random::a::b}}\\]/g', replaceString: 'X', substituteRegex: 1, markdownOnly: true }),
        script({ scriptName: 'Var', findRegex: '/{{user}}!/g', replaceString: 'U', substituteRegex: 1, markdownOnly: true }),
    ]);
    const render = () => h.st.messageFormatting(h.st.chat[0].mes, h.st.chat[0].name, false, false, 0);
    const outs = [];
    for (let i = 0; i < 6; i++) outs.push(render());
    await generationStart(h);
    h.st.setState({ streamingProcessor: { messageId: 0, isFinished: false, isStopped: false } });
    const live = render();
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h, 'GENERATION_ENDED', 1);
    const data = await json(h);
    return { outs, live, report: await report(h), rows: data?.rows.map(r => ({ name: r.name, runs: r.runs, hits: r.hits, streamSkips: r.streamSkips })) ?? [] };
}

/**
 * Feature list 1.1. The fast path must give SillyTavern's own output for every replacement template: random patterns
 * (numbered, named, optional and empty groups), replacements built from every token the template translation handles,
 * trim strings, and inputs with and without macro syntax. Compares the extension with the fast path off and on (③ off,
 * so nothing is served from the memo), on SillyTavern's real engine.
 */
export async function fastPathEquivalence(h, { seed, scripts = 80 }) {
    const rpk = applyProfile(h, { memo: false, prefilter: false });
    const rand = mulberry32(seed);
    const pick = (xs) => xs[Math.floor(rand() * xs.length)];
    const PATTERNS = [
        '/(\\w+) (\\w+)/g', '/(?<a>x)(y)?/g', '/\\[(.*?)\\]/g', '/(a)|(b)/g', '/x/g', '/x/', '/(\\d)(\\d)(\\d)(\\d)(\\d)(\\d)(\\d)(\\d)(\\d)(\\d)(\\d)/g',
        '/(?<n>\\d+)-(?<m>\\d+)/g', '/()/g', '/(a*)/g', '/^/gm', '/(A)/gi', '/(.)(.)/gs', '/(😀)/gu', '/(?<q>")(.*?)(?<r>")/g', '/b(?=x)/g', '/(x)(?!y)/g',
    ];
    const TOKENS = ['$0', '$1', '$2', '$3', '$10', '$11', '$12', '$<n>', '$<a>', '$<zz>', '{{match}}', '{{MATCH}}', '$$', '$', '$&', '$`', '$\'', 'a', 'b', '-', '$01', '$1x', '$<', '>', '{', '}', '$00', '$007', ' ', '\n', '"', '\\{', '\\'];
    const TRIMS = [[], [], ['"'], ['a'], [''], ['x', '-'], ['\n'], ['\\{']];
    const ALPHA = 'abx yz[]"-\n123AB{}$<>\\😀';
    const input = () => Array.from({ length: Math.floor(rand() * 30) }, () => ALPHA[Math.floor(rand() * ALPHA.length)]).join('');
    let compared = 0;
    let mismatch = null;
    let fastRuns = 0;
    for (let k = 0; k < scripts && !mismatch; k++) {
        const findRegex = pick(PATTERNS);
        const replaceString = Array.from({ length: 1 + Math.floor(rand() * 4) }, () => pick(TOKENS)).join('');
        const trimStrings = pick(TRIMS);
        await useScripts(h, [script({ scriptName: 'fuzz', findRegex, replaceString, trimStrings })]);
        // A $n beyond the group count makes SillyTavern's own callback throw on a trim string (filterString gets the
        // match offset, a number): the extension must then throw the same way.
        const run = (str) => {
            try {
                return h.engine.getRegexedString(str, P.AI);
            } catch (e) {
                return 'THROW ' + e.message;
            }
        };
        for (let j = 0; j < 8; j++) {
            const str = j === 7 ? input() + '{{user}}' : input();
            if (rpk) rpk.fastPath = false;
            const off = run(str);
            if (rpk) rpk.fastPath = true;
            const on = run(str);
            compared++;
            if (on !== off) mismatch = { findRegex, replaceString, trimStrings, str, off, on };
        }
        if (rpk) { // per script: another replacement for the same pattern starts its figures afresh
            fastRuns += (await json(h)).totals.fastRuns;
            await h.commands.regexperf.callback({}, 'reset');
        }
    }
    return { compared, mismatch, fastRuns, fallbacks: h.warnings.filter(w => w.includes('fast path')) };
}

/** Feature list 1.1. A display script on a long message: with the fast path the replacer time disappears. */
export async function fastPathStats(h) {
    const rpk = applyProfile(h, { memo: false });
    await useScripts(h, [script({ scriptName: 'Waves', findRegex: '/(\\w+) waves/g', replaceString: '<b>$1</b>', markdownOnly: true })]);
    const mes = Array.from({ length: 200 }, (_, i) => `Bob${i} waves at Ann`).join('\n');
    const row = async () => (await json(h)).rows.find(r => r.name === 'Waves');
    const pickRow = (r) => ({ replacerMs: r.replacerMs, fastRuns: r.fastRuns, matched: r.matched, changed: r.changed });
    rpk.fastPath = false;
    const offOut = h.engine.getRegexedString(mes, P.AI, { isMarkdown: true });
    const off = pickRow(await row());
    rpk.fastPath = true;
    for (let i = 0; i < 3; i++) h.engine.getRegexedString(mes, P.AI, { isMarkdown: true }); // the self-verifying first runs
    await h.commands.regexperf.callback({}, 'reset');
    const onOut = h.engine.getRegexedString(mes, P.AI, { isMarkdown: true });
    const on = pickRow(await row());
    return { same: offOut === onOut, off, on };
}

/**
 * Feature list 1.1. A replacer of SillyTavern's that does something else than the template (here the script is edited after its
 * info was read for this stretch of code) must be caught by the self-verification: the fast path is turned off for that
 * script with a warning, and the caller gets the callback's result.
 */
export async function fastPathFallback(h) {
    applyProfile(h, { memo: false });
    const s = script({ findRegex: '/a/g', replaceString: 'b' });
    await useScripts(h, [s]);
    h.engine.getRegexedString('x', P.AI);
    s.replaceString = 'Z';
    const out = h.engine.getRegexedString('aa', P.AI);
    const warned = h.warnings.some(w => w.includes('fast path'));
    s.replaceString = 'b';
    await sleep(0);
    return [out, warned, h.engine.getRegexedString('a', P.AI)];
}

/** Feature list 1.1. Group text that assembles a macro with the replacement ({ + {user}}) must still be substituted. */
export async function fastPathAssembled(h) {
    h.st.setState({ name1: 'Ann', name2: 'Cat' });
    await useScripts(h, [script({ findRegex: '/(\\{)x(\\{user\\}\\})/g', replaceString: '$1$2' })]);
    return [h.engine.getRegexedString('{x{user}}', P.AI), h.engine.getRegexedString('{x{user}} and {x{user}}', P.AI)];
}

/**
 * Feature list 1.2. A display script whose replacement is {{char}} is memoized per value set: hits while name2 stays
 * (whoever the message author is: replacements resolve {{char}} to name2), a miss after a rename; a {{random}} script
 * is never memoized.
 */
export async function memoStatic(h) {
    applyProfile(h, { htmlMemo: false, persist: false }); // ⑨ and ⑤ would serve the re-renders before ③ gets to run
    h.st.setState({ name1: 'Ann', name2: 'Cat', chat: [msg('me', { name: 'Cat' }), msg('me', { name: 'Kit' }), msg('roll [d]', { name: 'Cat' })] });
    await useScripts(h, [
        script({ scriptName: 'Who', findRegex: '/\\bme\\b/g', replaceString: '{{char}}', markdownOnly: true }),
        script({ scriptName: 'Dice', findRegex: '/\\[d\\]/g', replaceString: '{{random::1::2::3::4::5::6}}', markdownOnly: true }),
    ]);
    const render = (i) => h.st.messageFormatting(h.st.chat[i].mes, h.st.chat[i].name, false, false, i);
    const outs = [render(0), render(0), render(1), render(1)];
    h.st.setState({ name2: 'Dog' });
    outs.push(render(0), render(2), render(2));
    const data = await json(h);
    return { outs, hits: Object.fromEntries(data?.rows.map(r => [r.name, r.hits]) ?? []) };
}

/** Feature list 1.2. An input with macro syntax outside the matches is memoized; one with it inside a match is not. */
export async function memoPostHoc(h) {
    await useScripts(h, [script({ scriptName: 'Bold', findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>' })]);
    h.st.setState({ name1: 'Ann', name2: 'Cat' });
    const hitsOf = async () => (h.commands.regexperf ? (await json(h)).rows.find(r => r.name === 'Bold')?.hits ?? 0 : 0);
    const outside = 'use {{user}} like this: **x**';
    const outs = [h.engine.getRegexedString(outside, P.AI), h.engine.getRegexedString(outside, P.AI)];
    const afterOutside = await hitsOf();
    const inside = 'say **{{user}}** now';
    outs.push(h.engine.getRegexedString(inside, P.AI));
    h.st.setState({ name1: 'Bob' });
    outs.push(h.engine.getRegexedString(inside, P.AI));
    return { outs, afterOutside, afterInside: await hitsOf() };
}

/** Feature list 1.2. A run that leaves the text as it is stores a marker, not a copy of the output. */
export async function memoSame(h) {
    applyProfile(h, { prefilter: false });
    await useScripts(h, [script({ scriptName: 'Nine', findRegex: '/\\d{9}/g', replaceString: '#' })]);
    const str = 'letters only '.repeat(77); // 1001 characters, no digits
    const out = [h.engine.getRegexedString(str, P.AI), h.engine.getRegexedString(str, P.AI)];
    const data = await json(h);
    return { same: out[0] === str && out[1] === str, bytes: data?.memo.bytes ?? 0, hits: data?.rows[0]?.hits ?? 0, len: str.length };
}

/** Feature list 3 row 5 / 1.3. Script info is rebuilt on events or when the script lists differ from their snapshot, not on a timer. */
export async function rebuilds(h) {
    await useScripts(h, [
        script({ scriptName: 'A', findRegex: '/a/g', replaceString: 'A', minDepth: NaN, maxDepth: NaN }), // as the editor leaves empty depth fields
        script({ scriptName: 'B', findRegex: '/b/g', replaceString: 'B' }),
    ]);
    const counts = async () => (await json(h)).scripts;
    const outs = [h.engine.getRegexedString('ab', P.AI)];
    const s0 = await counts();
    for (let i = 0; i < 30; i++) h.engine.getRegexedString('ab' + i, P.AI);
    await sleep(40); // a few frames
    for (let i = 0; i < 30; i++) h.engine.getRegexedString('ab' + i, P.AI);
    const s1 = await counts();
    h.extension_settings.regex[1].disabled = true; // the list's switch, without any event
    await sleep(40);
    outs.push(h.engine.getRegexedString('ab', P.AI));
    const s2 = await counts();
    return { outs, builds: [s0.infoBuilds, s1.infoBuilds, s2.infoBuilds], active: [s0.active, s1.active, s2.active] };
}

/** Feature list 1.4. "Measure on this chat" yields to the page while it runs (by time since 0.5.6, see measureSlices). */
export async function measureAsync(h) {
    const corpus = await import('./corpus.js');
    await useScripts(h, corpus.SCRIPTS());
    h.st.setState({ name1: 'User', name2: 'Dr. A (B)', chat: Array.from({ length: 20 }, () => corpus.CHAT()).flat() });
    const root = panel();
    const button = root?.querySelector('#rpk_measure');
    if (!button) return null;
    // Without scheduler.yield() the measurement falls back to a timeout, so a timer of our own gets a turn at every
    // yield (with scheduler.yield(), Chrome runs the continuation before other timers: that path yields to rendering).
    Object.defineProperty(globalThis, 'scheduler', { value: undefined, configurable: true });
    let ticks = 0;
    let running = true;
    let last = 0;
    let maxGap = 0;
    const tick = () => {
        if (!running) return;
        const now = performance.now();
        if (last) maxGap = Math.max(maxGap, now - last);
        last = now;
        ticks++;
        setTimeout(tick, 0);
    };
    try {
        setTimeout(tick, 0); // from before the click: the longest gap covers the whole measurement
        button.click();
        const until = Date.now() + 5000;
        while (Date.now() < until && !root.querySelector('#rpk_measure_result p')) await sleep(0);
    } finally {
        running = false;
        delete globalThis.scheduler;
    }
    return { ticks, maxGap: Math.round(maxGap), text: root.querySelector('#rpk_measure_result p')?.textContent ?? '', messages: h.st.chat.length };
}

/** Feature list 1.3. ⑤ usage is kept incrementally and matches a full scan of the chat. */
export async function persistAccounting(h) {
    applyProfile(h, { persist: true, persistDbMaxMB: 1, sanitizeMemo: false }); // rows of the HTML alone, for the arithmetic
    // rows other pages of this run left behind would be counted in "all chats": start from an empty database (the
    // extension closes its connection on versionchange and opens the new database on its next use)
    await new Promise(ok => { const req = indexedDB.deleteDatabase('regex_perf_kit'); req.onsuccess = req.onerror = req.onblocked = () => ok(); });
    await useScripts(h, [script({ findRegex: '/x/g', replaceString: 'y', markdownOnly: true })]);
    h.st.setState({ chat: Array.from({ length: 30 }, (_, i) => msg(`${i} x ` + 'x'.repeat(50000))) }); // ~100 KB a row
    const render = (i) => h.st.messageFormatting(h.st.chat[i].mes, h.st.chat[i].name, false, false, i);
    const scan = async () => {
        const rows = await idbRows(h);
        return { entries: rows.length, bytes: rows.reduce((a, r) => a + r.n, 0) };
    };
    const shown = async () => {
        const p = (await json(h)).memo.persist;
        return { entries: p.entries, bytes: p.bytes, dbRows: p.dbRows, dbBytes: p.dbBytes };
    };
    for (let i = 0; i < 30; i++) render(i);
    await settle(h);
    const a = [await shown(), await scan()];
    render(3); // its row was dropped as one of the oldest: stored again, the oldest remaining one dropped
    render(29); // a hit: nothing changes
    await settle(h);
    const b = [await shown(), await scan()];
    return { a, b, max: 1048576 };
}

/**
 * ⑤ in IndexedDB: a chat's rows come back when the chat opens again (the memory copy is dropped in between), two chats
 * with the same messages keep rows of their own, and "Clear saved results (this chat)" leaves the other chat's rows.
 */
export async function persistDb(h) {
    applyProfile(h, { persist: true });
    h.st.setConverter('para');
    await useScripts(h, [script({ findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true })]);
    const texts = ['first **a**', 'second **b**\n\nmore', 'third'];
    const chatA = h.st.chatId;
    const chatB = 'other-' + chatA;
    const open = async (id) => {
        h.st.setState({ chatId: id, chat: texts.map(t => msg(t)) });
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        await settle(h);
    };
    const c = h.st.counters;
    const render = (i) => { const before = c.converterChars; const out = h.st.messageFormatting(h.st.chat[i].mes, 'Char', false, false, i); return [out, c.converterChars - before]; };
    const root = panel();
    const r = {};
    await open(chatA);
    r.first = texts.map((_, i) => render(i));
    r.rowsA = (await idbRows(h)).length;
    await open(chatB);
    r.second = texts.map((_, i) => render(i)); // the same messages in another chat: full renders (⑨ hits aside), rows of their own
    if (!root) return r; // plain SillyTavern: the outputs are what the test compares
    r.rowsAll = (await idbRows(h, { all: true })).filter(x => x.chat.endsWith(chatA) || x.chat.endsWith(chatB)).length;
    await open(chatA);
    setControl(root, 'rpk_htmlMemo', false); // ⑨ emptied: only ⑤ can serve the next render
    setControl(root, 'rpk_htmlMemo', true);
    const hits0 = (await json(h)).totals.persistHits;
    r.again = render(0);
    r.hits = (await json(h)).totals.persistHits - hits0;
    const toastsBefore = h.toasts.length;
    root.querySelector('#rpk_clear_persist').click();
    for (let i = 0; i < 200 && h.toasts.length === toastsBefore; i++) await sleep(10);
    r.toast = h.toasts.at(-1)?.[1];
    r.rowsAfterClear = { a: (await idbRows(h)).length, b: (await idbRows(h, { all: true })).filter(x => x.chat.endsWith(chatB)).length };
    r.usage = panel(true).querySelector('#rpk_usage').textContent;
    r.inChat = h.st.chat.some(m => m.extra.regex_perf_cache);
    return r;
}

/** Feature list 1.3. Sampled profiling after 1000 runs, and the replacer timing toggle. */
export async function sampling(h) {
    const rpk = applyProfile(h, { profilerSampling: true, memo: false, prefilter: false });
    await useScripts(h, [script({ scriptName: 'S', findRegex: '/a/g', replaceString: 'b' })]);
    for (let i = 0; i < 1100; i++) h.engine.getRegexedString('a' + i, P.AI);
    const row = async () => (await json(h)).rows.find(r => r.name === 'S');
    const s = await row();
    rpk.timeReplacer = false;
    rpk.fastPath = false; // SillyTavern's callback runs, untimed
    await h.commands.regexperf.callback({}, 'reset');
    for (let i = 0; i < 5; i++) h.engine.getRegexedString('a' + i, P.AI);
    const u = await row();
    return { sampled: { runs: s.runs, changed: s.changed, matched: s.matched, sampled: s.sampled }, untimed: { runs: u.runs, replacerMs: u.replacerMs, matched: u.matched, sampled: u.sampled } };
}

/** Feature list 1.3. The panel refreshes on its own soon after activity, without the refresh button. */
export async function autoRefresh(h) {
    await useScripts(h, [script({ scriptName: 'R', findRegex: '/r/g', replaceString: 'R' })]);
    const root = panel();
    if (!root) return null;
    const runs = () => root.querySelector('#rpk_summary [data-k="runs"]')?.textContent ?? '';
    const before = runs();
    for (let i = 0; i < 7; i++) h.engine.getRegexedString('r' + i, P.AI);
    const immediately = runs();
    await sleep(1300);
    return { before, immediately, later: runs() };
}

/**
 * Feature list 1.5. With the fuse and the breaker off (the defaults) a risky script runs as it always did; the fuse
 * skips inputs over fuseLen for risky scripts; the breaker turns a script off for the session after breakerCount runs
 * over breakerMs, with an Undo in the toast. ② and ③ are off, so the slow runs really happen.
 */
export async function breakerFuse(h, { mode }) {
    const rpk = applyProfile(h, { prefilter: false, memo: false, ...(mode === 'fuse' ? { fuse: true, fuseLen: 1000 } : mode === 'breaker' ? { breaker: true, breakerMs: 5, breakerCount: 2 } : {}) }); // 5 ms: a fast CI runner finished the slow input under 20
    await useScripts(h, [
        script({ scriptName: 'Risky', findRegex: '/(x+x+)+y/g', replaceString: 'Y' }), // exponential on a run of x without a y
        script({ scriptName: 'Plain', findRegex: '/q/g', replaceString: 'Q' }),
    ]);
    const slow = 'x'.repeat(22); // tens of milliseconds in V8
    const long = 'xxy' + 'a'.repeat(1500); // over fuseLen, matches at once
    const row = async (name) => {
        const r = (await json(h)).rows.find(x => x.name === name);
        return r ? { fused: r.fused, broken: r.broken, tripped: r.tripped, redos: r.redos?.severity ?? null } : null;
    };
    const outs = [
        h.engine.getRegexedString(long + ' q', P.AI), // a long input: fused, or replaced
        h.engine.getRegexedString(slow + ' q', P.AI), // slow run 1
        h.engine.getRegexedString(slow + ' q', P.AI), // slow run 2: trips the breaker (count 2)
        h.engine.getRegexedString('xxy q', P.AI), // after the trip: skipped by the breaker, else replaced
    ];
    const after = rpk ? await row('Risky') : null;
    const toast = h.toasts.at(-1);
    let undone = null;
    let toastText = '';
    if (toast && /rpk-undo/.test(toast[1])) { // the toast's HTML as toastr would show it: read it, click its Undo
        document.body.insertAdjacentHTML('beforeend', `<div id="rpk_toast_test">${toast[1]}</div>`);
        const div = document.getElementById('rpk_toast_test');
        toastText = div.textContent;
        div.querySelector('.rpk-undo').click();
        div.remove();
        undone = h.engine.getRegexedString('xxy q', P.AI);
    }
    return { outs, after, toast: toast?.[1] ?? '', toastText, undone, plain: rpk ? await row('Plain') : null };
}

/** Feature list 1.5. The report lists every backtracking risk with its reason and a suggestion; the badges carry them. */
export async function redosReport(h) {
    await useScripts(h, [
        script({ scriptName: 'Nested', findRegex: '/(?:\\w+\\s?)+!/g', replaceString: '!' }),
        script({ scriptName: 'Adjacent', findRegex: '/\\s*\\s*x/g', replaceString: 'X' }),
        script({ scriptName: 'Fine', findRegex: '/<status>([\\s\\S]*?)<\\/status>/g', replaceString: '$1' }),
        script({ scriptName: 'Dot', findRegex: '/(.|\\n)*z/g', replaceString: 'Z' }),
    ]);
    for (const s of ['hello world!', ' x', '<status>a</status>', 'z']) h.engine.getRegexedString(s, P.AI);
    const root = panel(true);
    const badges = Object.fromEntries([...root?.querySelectorAll('#rpk_table tbody tr[data-i]') ?? []].map(tr => [
        nameIn(tr),
        Object.fromEntries([...tr.querySelectorAll('.rpk-badge')].map(b => [b.textContent, b.title])),
    ]));
    const data = await json(h);
    return { report: await report(h), badges, redos: Object.fromEntries(data.rows.map(r => [r.name, r.redos])), counts: data.scripts };
}

/** Feature list 2.2. Invalid patterns are listed with the engine's error: summary, report and JSON. */
export async function invalidList(h) {
    await useScripts(h, [
        script({ scriptName: 'Broken', findRegex: '/(abc/g', replaceString: '' }),
        script({ scriptName: 'Fine', findRegex: '/ok/g', replaceString: 'OK' }),
    ]);
    const out = h.engine.getRegexedString('ok (abc', P.AI);
    const root = panel(true);
    const data = await json(h);
    return { out, summary: root?.querySelector('#rpk_summary').textContent ?? '', report: await report(h), invalid: data.invalidPatterns, counts: data.scripts };
}

/** Feature list 2.2. Spikes keep a history with the message id; the ⚡ badge scrolls to the message; a repro can be copied. */
export async function spikes(h) {
    await useScripts(h, [script({ scriptName: 'Slow macro', findRegex: '/@/g', replaceString: '{{slow}}', markdownOnly: true })]);
    h.st.setState({ chat: [0, 1, 2].map(i => msg('@'.repeat(30) + i)) });
    const mesDiv = document.createElement('div');
    mesDiv.innerHTML = [0, 1, 2].map(i => `<div class="mes" mesid="${i}"></div>`).join('');
    document.body.append(mesDiv);
    const scrolled = [];
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function () { scrolled.push(this.getAttribute('mesid')); };
    let copied = null;
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { copied = text; } }, configurable: true });
    try {
        for (let i = 0; i < 3; i++) h.st.messageFormatting(h.st.chat[i].mes, 'Char', false, false, i);
        const root = panel(true);
        const row = rowOf(root, 'Slow macro');
        const badge = [...row.querySelectorAll('.rpk-badge')].find(b => b.textContent === '⚡');
        badge.click();
        row.querySelector('.rpk-repro').click();
        await sleep(10);
        const data = await json(h);
        return { spikes: data.rows[0].spikes.map(s => ({ len: s.len, messageId: s.messageId, head: s.head })), title: badge.title, scrolled, copied, report: await report(h), toasts: h.toasts.map(([, m]) => m) };
    } finally {
        Element.prototype.scrollIntoView = orig;
        delete navigator.clipboard;
        mesDiv.remove();
    }
}

/** Feature list 2.3. Lint rows, a one-click fix through saveScriptsByType, and on/off without the Regex drawer's DOM. */
export async function lintRules(h) {
    const noG = script({ scriptName: 'NoG', findRegex: '/foo/', replaceString: 'bar' });
    await useScripts(h, [
        noG,
        script({ scriptName: 'Ref', findRegex: '/(\\d+)-/g', replaceString: '$2' }),
        script({ scriptName: 'Esc', findRegex: '/\\\\n/g', replaceString: ' ' }), // the pattern text is \\n: a JSON double escape
        script({ scriptName: 'Look', findRegex: '/(?<=x)y/g', replaceString: 'Y' }),
        script({ scriptName: 'Dup1', findRegex: '/dup/g', replaceString: '1' }),
        script({ scriptName: 'Dup2', findRegex: '/dup/g', replaceString: '2' }),
    ]);
    const outs = [];
    for (let i = 0; i < 3; i++) outs.push(h.engine.getRegexedString(`foo foo foo ${i}`, P.AI)); // distinct inputs: ③ must not serve them
    outs.push(h.engine.getRegexedString('xy dup', P.AI));
    for (let i = 0; i < 20; i++) h.engine.getRegexedString(`a line ${i}\nand the next`, P.AI); // Esc never finds a backslash
    const root = panel(true);
    const rows = [...root.querySelectorAll('#rpk_lint_list li[data-rule]')].map(li => ({ rule: li.dataset.rule, script: li.dataset.script, fix: li.querySelector('.rpk-fix')?.textContent ?? null }));
    // SillyTavern's own .menu_button rule (public/style.css): width: min-content wraps a label with a space ("Add g",
    // "Unescape" in Korean) into two lines unless the panel's stylesheet overrides it. The test page loads neither, so both
    // are added here for the measurement and removed after it.
    const stButton = document.createElement('style');
    stButton.textContent = '.menu_button { padding: 3px 5px; width: min-content; margin: 5px 0; display: flex; align-items: center; justify-content: center; text-align: center; border: 1px solid #888; }';
    const sheet = document.createElement('link');
    sheet.rel = 'stylesheet';
    sheet.href = `/scripts/extensions/third-party/${h.variant}/style.css`;
    const loaded = new Promise(resolve => { sheet.onload = resolve; sheet.onerror = resolve; });
    document.head.append(stButton, sheet);
    await loaded;
    root.querySelector('.rpk-lint').open = true;
    const fixBoxes = [...root.querySelectorAll('#rpk_lint_list li[data-rule] .rpk-fix')].map(btn => {
        const li = btn.closest('li');
        const lineHeight = parseFloat(getComputedStyle(li).lineHeight) || parseFloat(getComputedStyle(li).fontSize) * 1.5;
        const b = btn.getBoundingClientRect(), row = li.getBoundingClientRect();
        const lines = x => Math.round(x / lineHeight * 10) / 10;
        return { label: btn.textContent, lines: lines(b.height), rowLines: lines(row.height), inside: b.top >= row.top && b.bottom <= row.bottom };
    });
    stButton.remove();
    sheet.remove();
    const data = await json(h);
    const saves = h.st.counters.saveSettings;
    root.querySelector('#rpk_lint_list li[data-rule="missing-g"] .rpk-fix')?.click(); // the confirm popup resolves at once in the harness
    await sleep(30);
    const fixed = h.extension_settings.regex.find(s => s.id === noG.id).findRegex;
    rowOf(root, 'Ref').querySelector('.rpk-off').click(); // no Regex drawer in the page: the engine's save is used
    await sleep(30);
    const off = h.extension_settings.regex.find(s => s.scriptName === 'Ref').disabled;
    return { outs, rows, fixBoxes, lint: data.lint, fixed, off, saves: h.st.counters.saveSettings - saves, popups: h.popups.length, toasts: h.toasts.map(([, m]) => m) };
}

/** Feature list 2.1. Cost chips in the Regex extension's own list, kept up to date when SillyTavern re-renders it. */
export async function listBadges(h) {
    const s = script({ scriptName: 'Status card', findRegex: '/<status>([\\s\\S]*?)<\\/status>/g', replaceString: '$1', markdownOnly: true });
    await useScripts(h, [s]);
    const list = document.getElementById('saved_regex_scripts'); // the harness page has the drawer's global list
    const render = () => { list.innerHTML = `<div id="${s.id}" class="regex-script-label"><span class="regex_script_name">Status card</span></div>`; };
    render();
    pinLists();
    for (let i = 0; i < 5; i++) h.engine.getRegexedString(`<status>${i}</status>`, P.AI, { isMarkdown: true });
    await sleep(1200); // the panel's refresh interval installs the observer and draws the chip
    const chip1 = list.querySelector('.rpk-chip')?.textContent ?? null;
    render(); // SillyTavern re-renders the list: the chip must come back
    await sleep(150);
    const chip2 = list.querySelector('.rpk-chip')?.textContent ?? null;
    const toggle = async (on) => { // the Limits checkbox, as a user clicks it: off removes the chips at once, on draws them again
        const box = panel().querySelector('#rpk_listBadges');
        box.checked = on;
        box.dispatchEvent(new Event('change'));
        await sleep(20);
        return list.querySelector('.rpk-chip')?.textContent ?? null;
    };
    const chipOff = await toggle(false);
    const chipOn = await toggle(true);
    list.innerHTML = '';
    return { chip1, chip2, chipOff, chipOn };
}

/** tests/screenshots.mjs: a realistic session in the panel (the corpus chat, a measurement, a per-row stopwatch). */
export async function screenshot(h) {
    const corpus = await import('./corpus.js');
    h.st.setConverter('para'); // a markdown stage that costs what a real one does, so the pipeline bar looks as it would in SillyTavern
    applyProfile(h, { persist: true });
    h.st.setState({ name1: 'User', name2: 'Dr. A (B)', chat: Array.from({ length: 8 }, () => corpus.CHAT()).flat() });
    await useScripts(h, [...corpus.SCRIPTS(), script({ scriptName: 'Digits', findRegex: '/\\d{4,}/g', replaceString: '####', markdownOnly: true })]);
    const renderAll = () => h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, m.name, m.is_system, m.is_user, i));
    for (let k = 0; k < 6; k++) renderAll(); // warm code: the first passes through a cold JIT would show as cache-lookup time
    await h.commands.regexperf.callback({}, 'reset');
    h.st.chat.forEach((m, i) => { if (i % 2) m.mes += ' .'; }); // half the messages changed: full renders and ⑨ hits alike
    for (let k = 0; k < 3; k++) renderAll();
    h.st.chat.forEach((m) => h.engine.getRegexedString(m.mes, P.AI));
    const root = panel();
    root.querySelector('#rpk_measure').click();
    await until(() => root.querySelector('#rpk_measure_result').textContent);
    root.querySelector('#rpk_table tbody tr[data-i="0"] .rpk-measure-row')?.click();
    await until(() => root.querySelector('#rpk_table .rpk-row-ms'));
    root.querySelector('details[data-section="limits"]').open = true;
    panel(true);
    return root.getBoundingClientRect().height;
}

/** tests/bench.mjs: cold and warm display renders of a long chat, and the save path on it. */
export async function bench(h) {
    const corpus = await import('./corpus.js');
    h.st.setConverter('para'); // a converter that costs what a real one does, so the regex share is realistic
    h.st.setState({ name1: 'User', name2: 'Dr. A (B)', chat: Array.from({ length: 40 }, () => corpus.CHAT()).flat() });
    await useScripts(h, corpus.SCRIPTS());
    const pass = () => {
        const t0 = performance.now();
        h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes + ' '.repeat(i % 7), m.name, m.is_system, m.is_user, i));
        return performance.now() - t0;
    };
    const save = () => {
        const t0 = performance.now();
        h.st.chat.forEach((m, i) => h.engine.getRegexedString(m.mes + i, P.AI));
        return performance.now() - t0;
    };
    for (let k = 0; k < 4; k++) pass(); // JIT warm-up (the extension's paths tier up after a few passes); different inputs below
    h.st.chat.forEach(m => { m.mes += ' .'; });
    return { cold: pass(), warm: pass(), save: save() };
}

/** tests/bench.mjs: many save-path calls on unique inputs, with the given extension settings. */
export async function benchSave(h, settings) {
    const corpus = await import('./corpus.js');
    applyProfile(h, settings);
    h.st.setState({ name1: 'User', name2: 'Dr. A (B)', chat: corpus.CHAT() });
    await useScripts(h, corpus.SCRIPTS());
    const msgs = Array.from({ length: 300 }, (_, i) => corpus.CHAT()[i % 6].mes + ' #' + i);
    msgs.forEach(m => h.engine.getRegexedString(m, P.AI));
    const t0 = performance.now();
    for (let r = 0; r < 5; r++) msgs.forEach(m => h.engine.getRegexedString(m + r, P.AI));
    return performance.now() - t0;
}

// ---- 0.4.0: ⑨ HTML cache, pipeline timing, incremental formatting, static fast path, adaptive profiling ----

/** The extension module itself, for its exported analyzers. */
const extension = () => import('/scripts/extensions/third-party/st-regex-perf/index.js');
/** The JSON report, or null without the extension (and with the baseline, whose /regexperf has no json verb). */
async function json(h) {
    if (!h.commands.regexperf) return null;
    try {
        return JSON.parse(await h.commands.regexperf.callback({}, 'json'));
    } catch {
        return null;
    }
}

/** Waits until ⑤ has read this chat's rows and written the pending ones (at once without the extension, or with the baseline's chat-file ⑤). */
async function settle(h) {
    for (let i = 0; i < 1000; i++) { // 20 s: a busy disk can take several
        const p = (await json(h))?.memo?.persist;
        if (!p || !('loaded' in p) || (p.loaded && p.pending === 0)) return;
        await sleep(20);
    }
    throw new Error('⑤ did not settle');
}

/** ⑤'s rows in IndexedDB for this page's chat (every chat with all: true), after the pending writes; [] where the database does not exist. */
async function idbRows(h, { all = false } = {}) {
    await settle(h);
    if (!(await indexedDB.databases()).some(d => d.name === 'regex_perf_kit')) return []; // opening would create an empty database the extension could not upgrade
    const db = await new Promise((ok, no) => { const req = indexedDB.open('regex_perf_kit'); req.onsuccess = () => ok(req.result); req.onerror = () => no(req.error); });
    try {
        const rows = await new Promise((ok, no) => { const req = db.transaction('results').objectStore('results').getAll(); req.onsuccess = () => ok(req.result); req.onerror = () => no(req.error); });
        return all ? rows : rows.filter(r => r.chat.endsWith(':' + h.st.chatId));
    } finally {
        db.close();
    }
}

/**
 * ⑨. A re-render of an unchanged message is served from the HTML cache: the converter sees the placeholder only, the
 * output is SillyTavern's own; a message a {{random}} script matched is never cached; a markdown setting change
 * (encode_tags) misses; with ⑤ on the HTML is stored in the browser and serves a fresh page (the memory cache cleared).
 */
export async function htmlMemo(h, { persist = false } = {}) {
    applyProfile(h, { persist });
    h.st.setConverter('para');
    await useScripts(h, [
        script({ scriptName: 'Bold', findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true }),
        script({ scriptName: 'Dice', findRegex: '/\\[d\\]/g', replaceString: '{{random::1::2::3::4::5::6}}', markdownOnly: true }),
        script({ scriptName: 'Reason', findRegex: '/Step (\\d+)/g', replaceString: 'S$1', placement: [P.REASONING], markdownOnly: true }),
    ]);
    h.st.setState({ chat: [msg('a **b**\n\nc "quoted" d'), msg('roll [d] here'), msg('x', { extra: { reasoning: 'Step 1 then Step 2' } })] });
    const c = h.st.counters;
    const render = (i) => h.st.messageFormatting(h.st.chat[i].mes, h.st.chat[i].name, false, false, i);
    const reasoning = (i) => h.st.messageFormatting(h.st.chat[i].extra.reasoning, '', false, false, i, {}, true);
    const chars = (fn) => { const before = c.converterChars; const calls = c.makeHtml; const out = fn(); return [out, c.converterChars - before, c.makeHtml - calls]; };
    const r = {};
    r.first = chars(() => render(0));
    r.second = chars(() => render(0)); // ⑨ hit: the converter sees the placeholder
    r.dice = [chars(() => render(1)), chars(() => render(1))]; // volatile: both full
    r.reasoning = [chars(() => reasoning(2)), chars(() => reasoning(2))]; // reasoning is cached in memory too
    h.st.power_user.encode_tags = true;
    r.encoded = chars(() => render(0)); // another markdown setting: a miss, formatted again (the stand-in ignores the flag)
    h.st.power_user.encode_tags = false;
    r.third = chars(() => render(0)); // back to the first key: a hit
    const j = await json(h);
    r.pipeline = j && { full: j.pipeline.full, hits: j.pipeline.htmlHits, stores: j.pipeline.htmlStores, pct: j.pipeline.regexPct + j.pipeline.markdownPct + j.pipeline.sanitizePct + j.pipeline.hookPct };
    r.stored = h.st.chat.map(m => (m.extra.regex_perf_cache ? Object.keys(m.extra.regex_perf_cache).sort().join() : null)); // the chat file: never written any more
    r.rows = (await idbRows(h)).map(x => Object.keys(x).sort().join());
    if (persist) { // another page would find the rows only: reopen the chat (another chat in between drops the memory copy), with ⑨ emptied
        const id = h.st.chatId;
        h.st.setState({ chatId: 'elsewhere-' + id });
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        h.st.setState({ chatId: id });
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        await settle(h);
        const root = panel();
        setControl(root, 'rpk_htmlMemo', false);
        setControl(root, 'rpk_htmlMemo', true);
        r.fromChat = chars(() => render(0));
        r.persistHits = (await json(h)).totals.persistHits;
    }
    r.usage = panel(true)?.querySelector('#rpk_usage').textContent ?? '';
    r.bar = [...panel()?.querySelectorAll('.rpk-pipe-seg') ?? []].map(e => [e.dataset.k, Number(e.dataset.pct)]);
    return r;
}

/** ⑨ limits: beyond the memory cap the oldest formatted messages are dropped; a message over the cap is not kept. */
export async function htmlMemoBudget(h) {
    applyProfile(h, { htmlMemoMaxMB: 1, htmlMemoMaxEntries: 1000, persist: false }); // ⑤ would serve what ⑨ dropped
    await useScripts(h, [script({ findRegex: '/x/g', replaceString: 'y', markdownOnly: true })]);
    const body = 'x'.repeat(50000); // ≈100 KB per entry (key + HTML, 2 bytes a character): 1 MB holds about 10
    h.st.setState({ chat: Array.from({ length: 16 }, (_, i) => msg(`${i} ${body}`)) });
    const c = h.st.counters;
    const render = (i) => h.st.messageFormatting(h.st.chat[i].mes, h.st.chat[i].name, false, false, i);
    for (let i = 0; i < 16; i++) render(i);
    const hit = (i) => { const before = c.converterChars; render(i); return c.converterChars - before < 100; };
    const out = { oldest: hit(0), newest: hit(15), usage: panel(true).querySelector('#rpk_usage').textContent };
    const j = await json(h);
    out.bytes = j.memo.html.bytes;
    out.entries = j.memo.html.messages;
    return out;
}

/** The verdict lines of "Measure on this chat" for hand-made results (timings on a fast machine are a few ms either way). */
export async function verdictLines(h, results) {
    const { measureVerdict } = await extension();
    return Object.fromEntries(Object.entries(results).map(([k, m]) => [k, measureVerdict(m)]));
}

/** The pattern analysis behind ④ incremental formatting: which patterns cannot match across a line. */
export async function lineLocal(h, patterns) {
    const { isLineLocal } = await extension();
    return Object.fromEntries(patterns.map(p => {
        const m = /^\/(.*)\/([a-z]*)$/s.exec(p);
        return [p, isLineLocal(new RegExp(m[1], m[2]))];
    }));
}

/**
 * ④ incremental formatting in compromise mode: a line-local script runs on the new lines only once its first runs
 * were checked against a full run; a multi-line script keeps running on the whole prefix; every live render and the
 * final one equal plain SillyTavern's output with the same scripts applied to the same prefix.
 */
export async function streamIncremental(h, { incremental }) {
    applyProfile(h, { streamingThrottle: true, streamingThrottleMs: 0, streamingIncremental: incremental, htmlMemo: false, memo: false });
    const bold = script({ scriptName: 'Bold', findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true });
    const who = script({ scriptName: 'Who', findRegex: '/\\bme\\b/g', replaceString: '{{char}}', markdownOnly: true }); // static macro: line-local too
    const block = script({ scriptName: 'Block', findRegex: '/<s>([\\s\\S]*?)<\\/s>/g', replaceString: '[$1]', markdownOnly: true }); // crosses lines
    await useScripts(h, [bold, who, block]);
    h.st.setState({ name2: 'Cat', chat: [msg('')] });
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i} **b${i}** me <s>o${i}\nn${i}</s> tail`);
    const sources = Object.fromEntries([['Bold', bold], ['Who', who], ['Block', block]].map(([k, s]) => [k, h.engine.RegexProvider.instance.get(s.findRegex).source]));
    const outs = [];
    const runs = [];
    await generationStart(h);
    const sp = { messageId: 0, isFinished: false, isStopped: false };
    h.st.setState({ streamingProcessor: sp });
    for (let n = 1; n <= lines.length; n++) {
        const text = lines.slice(0, n).join('\n') + '\n' + 'partial **p';
        h.st.chat[0].mes = text;
        const by = executionsBySource(() => outs.push(h.st.messageFormatting(text, 'Cat', false, false, 0)));
        runs.push(Object.fromEntries(Object.entries(sources).map(([k, src]) => [k, by[src] ?? 0])));
    }
    sp.isFinished = true;
    const final = lines.join('\n') + '\nend **e** me';
    h.st.chat[0].mes = final;
    const finalOut = h.st.messageFormatting(final, 'Cat', false, false, 0);
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h, 'GENERATION_ENDED', 1);
    const j = await json(h);
    return { outs, runs, finalOut, incrementalRuns: Object.fromEntries(j?.rows.map(r => [r.name, r.incrementalRuns]) ?? []), warnings: h.warnings.filter(w => w.includes('incremental')) };
}

/**
 * ④ paragraph cache: in compromise mode the finished paragraphs' HTML is kept tick after tick, so the converter and the
 * sanitizer see the paragraph being written; every live render equals plain SillyTavern's. With the 'numbered' converter
 * (whose output depends on the whole text) the first checked render disagrees and the message goes back to whole renders.
 */
export async function streamParagraphs(h, { on, converter = 'para', mode = 'compromise' }) {
    // compromise: display scripts format the finished lines; rest: ④ alone (the default); live: ④ off
    const modes = { compromise: { streamingThrottle: true, streamingThrottleMs: 0 }, rest: { streamingThrottle: false }, live: { streamingSkip: false } };
    applyProfile(h, { ...modes[mode], streamingParagraphCache: on, htmlMemo: false, memo: false });
    h.st.setConverter(converter);
    await useScripts(h, [script({ scriptName: 'Bold', findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true })]);
    h.st.setState({ chat: [msg('')] });
    const paras = ['First paragraph **one** line\nsecond line "quoted" here', '# Heading two', '- item a\n- item b\n\n  more of b', 'After the list **three** and `code`.', '```\ncode **not bold**\n\nstill code\n```', '> quoted\n> block', 'Plain **four** again, the paragraph being written.'];
    const full = paras.join('\n\n');
    const steps = [];
    for (let n = 23; n < full.length; n += 23) steps.push(full.slice(0, n)); // the reply grows by 23 characters a tick
    steps.push(full);
    const c = h.st.counters;
    const outs = [];
    const chars = [];
    const sanChars = [];
    await generationStart(h);
    const sp = { messageId: 0, isFinished: false, isStopped: false };
    h.st.setState({ streamingProcessor: sp });
    for (const text of steps) {
        h.st.chat[0].mes = text;
        const chars0 = c.converterChars;
        const san0 = c.sanitizeChars;
        outs.push(h.st.messageFormatting(text, 'Char', false, false, 0));
        chars.push(c.converterChars - chars0);
        sanChars.push(c.sanitizeChars - san0);
    }
    sp.isFinished = true;
    const finalOut = h.st.messageFormatting(full, 'Char', false, false, 0);
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h, 'GENERATION_ENDED', 1);
    const j = await json(h);
    return { steps, outs, chars, sanChars, finalOut, paragraph: j?.pipeline.paragraph ?? null, warnings: h.warnings.filter(w => w.includes('paragraph cache')), text: await report(h) };
}

/**
 * ⑥ for static-macro replacements: {{char}} / {{user}} templates are finished per name set, verified, and give
 * SillyTavern's own output, also with a $ in a name and with a trim string holding {{char}}.
 */
export async function fastPathStatic(h, { on }) {
    applyProfile(h, { fastPathStatic: on, memo: false, htmlMemo: false, persist: false });
    await useScripts(h, [
        script({ scriptName: 'Who', findRegex: '/\\bme\\b/g', replaceString: '{{char}}!', markdownOnly: true }),
        script({ scriptName: 'Both', findRegex: '/(\\w+) greets/g', replaceString: '{{user}} greets $1 and {{char}}', markdownOnly: true }),
        script({ scriptName: 'Trim', findRegex: '/\\[(.+?)\\]/g', replaceString: '($1)', trimStrings: ['{{char}} '], markdownOnly: true }), // the trim's {{char}} is the message author
    ]);
    const chat = [msg('me and me', { name: 'Cat' }), msg('Bob greets [Cat is here]', { name: 'Cat' })];
    h.st.setState({ name1: 'Ann', name2: 'Cat', chat });
    const render = (i) => h.st.messageFormatting(chat[i].mes, chat[i].name, false, false, i);
    const outs = [];
    for (let k = 0; k < 5; k++) outs.push(render(0), render(1));
    h.st.setState({ name2: 'Do$g $1' }); // a $ in a value is text
    outs.push(render(0), render(1));
    h.st.setState({ name1: 'A$&B' });
    outs.push(render(1));
    const j = await json(h);
    return { outs, fast: Object.fromEntries(j?.rows.map(r => [r.name, r.fastRuns]) ?? []), warnings: h.warnings.filter(w => w.includes('fast path')) };
}

/**
 * ① adaptive profiling: with nothing for the regex stage to do (no scripts match), its share of the renders drops
 * under 2% after 64 passes and the profiler times 1 run in 64; the summary says so; a measurement gives its verdict.
 */
export async function adaptive(h) {
    h.st.setConverter('para');
    await useScripts(h, [script({ scriptName: 'Never', findRegex: '/zzz-never/g', replaceString: 'y', markdownOnly: true })]);
    applyProfile(h, { prefilter: false, htmlMemo: false, memo: false, persist: false }); // every pass runs the regex for real
    const body = ('**bold** and more text, "quoted" too.\n\n').repeat(600); // ≈23 KB: the converter's cost grows with it, the regex stage's fixed part does not (a share under 1%, so a busy machine cannot push it over 2%)
    h.st.setState({ chat: Array.from({ length: 70 }, (_, i) => msg(`${i} ${body}`)) });
    const render = () => h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
    render(); // warms the JIT up: the first calls through the extension's replace path cost many times a warm one
    await h.commands.regexperf.callback({}, 'reset');
    render();
    const j = await json(h);
    const root = panel(true);
    root.querySelector('#rpk_measure').click();
    await until(() => root.querySelector('#rpk_measure_result .rpk-verdict'), 20000); // a measurement takes up to 5 s, on a slow machine more
    return {
        light: j.pipeline.light, regexPct: j.pipeline.regexPct, sampled: j.rows[0]?.sampled, runs: j.rows[0]?.runs, pipeline: j.pipeline,
        summary: root.querySelector('#rpk_summary').textContent,
        verdict: [...root.querySelectorAll('#rpk_measure_result .rpk-verdict')].map(e => e.textContent),
        legend: root.querySelector('.rpk-pipe-legend')?.textContent ?? '',
    };
}

/** ① what a user feels: the frame sampler runs during a generation only; long tasks are counted where supported. */
export async function frameStats(h) {
    applyProfile(h, { frameStats: true }); // off by default
    await useScripts(h, [script({ findRegex: '/a/g', replaceString: 'b', markdownOnly: true })]);
    const before = (await json(h)).felt;
    await generationStart(h);
    await new Promise(r => setTimeout(r, 120)); // a few frames
    const busyEnd = performance.now() + 120; // one long task while streaming: a frame late and a freeze
    while (performance.now() < busyEnd) { /* busy */ }
    await new Promise(r => setTimeout(r, 60));
    await generationEnd(h, 'GENERATION_ENDED', 1);
    const during = (await json(h)).felt;
    await new Promise(r => setTimeout(r, 100));
    const after = (await json(h)).felt;
    return { before, during, after, text: await report(h) };
}

/**
 * ① the pipeline share of a long task: a task that renders a message many times and then spins is split into the
 * display passes it held and the rest, so a stutter can be blamed on the pipeline or on what lies outside it.
 */
export async function longTaskPipe(h) {
    applyProfile(h, { htmlMemo: false, memo: false, persist: false, frameStats: true });
    await useScripts(h, [script({ findRegex: '/\\bme\\b/g', replaceString: 'you', markdownOnly: true })]);
    const text = Array.from({ length: 60 }, (_, i) => `line ${i} about me and **them** and me again`).join('\n');
    h.st.setState({ chat: [msg(text)] });
    h.st.setConverter('para');
    await generationStart(h);
    const t0 = performance.now();
    let renders = 0;
    while (performance.now() - t0 < 60) { h.st.messageFormatting(text, 'Char', false, false, 0); renders++; } // renders inside the task
    while (performance.now() - t0 < 130) { /* the rest of the task: not the pipeline */ }
    await new Promise(r => setTimeout(r, 60));
    await generationEnd(h, 'GENERATION_ENDED', 1);
    await new Promise(r => setTimeout(r, 150));
    const felt = (await json(h)).felt;
    return { renders, felt, text: await report(h) };
}

/**
 * ① the measurement's own long tasks: "Measure on this chat" renders a heavy chat in chunks, each chunk a long task; the
 * observer reports them after the measurement finished, so they must be recognized by their start time and left out.
 * A long task after the measurement still counts, and turning the option off clears the figures.
 */
export async function measureLongTasks(h) {
    applyProfile(h, { frameStats: true, persist: false });
    await useScripts(h, [script({ findRegex: '/\\bme\\b/g', replaceString: 'you', markdownOnly: true })]);
    h.st.setConverter('para');
    const text = Array.from({ length: 600 }, (_, i) => `line ${i} about **me** and *them* \`x\` and me again`).join('\n');
    h.st.setState({ chat: Array.from({ length: 100 }, (_, i) => msg(text + i)) }); // heavy enough for every chunk of 10 to be a long task on a fast runner too
    await h.eventSource.emit(h.event_types.CHAT_CHANGED, 'x');
    await new Promise(r => setTimeout(r, 200));
    const before = (await json(h)).felt;
    const t0 = performance.now();
    await h.commands.regexperf.callback({}, 'measure');
    const measureMs = performance.now() - t0;
    await new Promise(r => setTimeout(r, 300)); // the observer delivers what it has
    const after = (await json(h)).felt;
    const busyEnd = performance.now() + 120; // a long task of the page's own
    while (performance.now() < busyEnd) { /* busy */ }
    await new Promise(r => setTimeout(r, 300));
    const later = (await json(h)).felt;
    const box = document.getElementById('rpk_frameStats');
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    const offCleared = (await json(h)).felt.longTasks;
    return { before, after, later, measureMs, offCleared };
}

/** SillyTavern has fetched the open chat and is about to print it: getChatResult() awaits this event's listeners. */
const beforePrint = (h) => h.eventSource.emit(h.event_types.ITEMIZED_PROMPTS_LOADED, { chatId: h.st.chatId });

/**
 * ⑤ in SillyTavern's order: getChatResult() announces the fetched chat, prints it and emits CHAT_CHANGED afterwards. The
 * rows of a chat printed before its CHAT_CHANGED go to that chat, and its first render is served from the rows.
 */
export async function persistChatOrder(h) {
    applyProfile(h, { persist: true });
    h.st.setConverter('para');
    await useScripts(h, [script({ findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true })]);
    const root = panel();
    if (!root) return null;
    const texts = { A: ['A1 **x**', 'A2 **y**'], B: ['B1 **p**', 'B2 **q**', 'B3 **r**'] };
    const chatA = 'order-a-' + h.st.chatId;
    const chatB = 'order-b-' + h.st.chatId;
    const renderAll = () => h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
    const hits = async () => (await json(h)).totals.persistHits;
    const clearHtml = () => { setControl(root, 'rpk_htmlMemo', false); setControl(root, 'rpk_htmlMemo', true); }; // ⑨ emptied: only ⑤ can serve
    const r = {};
    h.st.setState({ chatId: chatA, chat: texts.A.map(t => msg(t)) });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    await settle(h);
    renderAll();
    await settle(h);
    // chat B as SillyTavern opens it: the messages are printed, then CHAT_CHANGED
    h.st.setState({ chatId: chatB, chat: texts.B.map(t => msg(t)) });
    renderAll();
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    await settle(h);
    const all = await idbRows(h, { all: true });
    r.rows = { a: all.filter(x => x.chat.endsWith(':' + chatA)).length, b: all.filter(x => x.chat.endsWith(':' + chatB)).length };
    // back to A, printed without the event: the first pass starts the read, so the first render misses and the next hits
    clearHtml();
    let h0 = await hits();
    h.st.setState({ chatId: chatA, chat: texts.A.map(t => msg(t)) });
    renderAll();
    r.firstRenderHits = (await hits()) - h0;
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    await settle(h);
    clearHtml();
    h0 = await hits();
    renderAll();
    r.nextRenderHits = (await hits()) - h0;
    // as SillyTavern opens a chat: fetched, announced (the listeners awaited), printed at once
    r.openedHits = [];
    for (const [id, list] of [[chatB, texts.B], [chatA, texts.A]]) {
        h.st.setState({ chatId: id, chat: list.map(t => msg(t)) });
        clearHtml();
        h0 = await hits();
        await beforePrint(h);
        renderAll();
        r.openedHits.push((await hits()) - h0);
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        await settle(h);
    }
    r.rowsAfter = (await idbRows(h, { all: true })).filter(x => x.chat.endsWith(':' + chatA) || x.chat.endsWith(':' + chatB)).length;
    return r;
}

/** ⑦ / ⑧: a pass in which the fuse or the breaker skipped a script is not stored by ⑨ or ⑤; turning ⑧ off lets the script run again. */
export async function skipNotCached(h) {
    const rpk = applyProfile(h, { persist: true, prefilter: false, memo: false });
    // two ways to read each "ab", one to read an "a": marked, yet quick on the texts here
    await useScripts(h, [script({ scriptName: 'Risky', findRegex: '/(?:a|b|ab)+c/g', replaceString: 'REPLACED', markdownOnly: true })]);
    const root = panel();
    if (!root) return null;
    const render = (i) => h.st.messageFormatting(h.st.chat[i].mes, h.st.chat[i].name, false, false, i);
    const clearHtml = () => { setControl(root, 'rpk_htmlMemo', false); setControl(root, 'rpk_htmlMemo', true); };
    h.st.setState({ chat: [msg('x'.repeat(1200) + ' abc end')] });
    await settle(h);
    const r = {};
    rpk.fuse = true;
    rpk.fuseLen = 1000;
    r.fused = render(0).includes('REPLACED');
    rpk.fuse = false;
    r.afterFuseOff = render(0).includes('REPLACED'); // ⑨ must not have kept the fused pass
    clearHtml();
    await settle(h);
    r.afterFuseOffFromDb = render(0).includes('REPLACED'); // ⑤ neither
    // the breaker: a run over 0 ms trips at once (count 1); the tripped passes are not kept either
    setControl(root, 'rpk_breaker', true);
    rpk.breakerMs = 0;
    rpk.breakerCount = 1;
    h.st.setState({ chat: [msg('one ' + 'a'.repeat(3000) + ' abc'), msg('two abc')] }); // the run of a: a long scan, so the run takes measurable time
    r.tripRun = render(0).includes('REPLACED'); // this run trips the breaker; its own output is the real one
    r.trippedPass = render(1).includes('REPLACED'); // skipped
    setControl(root, 'rpk_breaker', false); // off: the script runs again at once
    r.afterBreakerOff = render(1).includes('REPLACED');
    clearHtml();
    await settle(h);
    r.afterBreakerOffFromDb = render(1).includes('REPLACED');
    return r;
}

/** "Reset stats" then "Measure on this chat": the stats the measurement creates keep their shape, so a later spike is recorded, not thrown. */
export async function measureAfterReset(h) {
    applyProfile(h, { htmlMemo: false, persist: false, memo: false, prefilter: false });
    await useScripts(h, [script({ scriptName: 'Slow', findRegex: '/x/g', replaceString: '{{slow}}y', markdownOnly: true })]); // {{slow}}: 2 ms per match
    if (!h.commands.regexperf) return null;
    h.st.setState({ chat: [msg('x x x')] });
    h.st.messageFormatting(h.st.chat[0].mes, 'Char', false, false, 0);
    await h.commands.regexperf.callback({}, 'reset');
    await h.commands.regexperf.callback({}, 'measure');
    h.st.setState({ chat: [msg('x'.repeat(30))] }); // 30 matches: 60 ms, over the 50 ms spike mark
    let error = null;
    try {
        h.st.messageFormatting(h.st.chat[0].mes, 'Char', false, false, 0);
    } catch (e) { error = String(e); }
    const row = (await json(h)).rows.find(x => x.name === 'Slow');
    return { error, spikes: row?.spikes?.length ?? null, spike: row?.spike?.ms > 50 };
}

/**
 * ④ while a reply streams: the display scripts rest for the streamed message only; another message rendered meanwhile
 * (scrolling up, an edit) gets them. A stream that ends in an error (isStopped, no final render) has its message
 * rendered once more; a finished stream (isFinished, final render) does not.
 */
export async function streamOtherMessage(h) {
    applyProfile(h, { htmlMemo: false, persist: false, memo: false });
    await useScripts(h, [script({ findRegex: '/me/g', replaceString: 'YOU', markdownOnly: true })]);
    const render = (i) => h.st.messageFormatting(h.st.chat[i].mes, h.st.chat[i].name, false, false, i);
    h.st.setState({ chat: [msg('about me'), msg('me streaming')] });
    const c = h.st.counters;
    const r = {};
    const sp = { messageId: 1, isFinished: false, isStopped: false };
    await generationStart(h);
    h.st.setState({ streamingProcessor: sp });
    r.other = render(0);
    r.streamed = render(1);
    // an error ends the stream: no final render
    sp.isStopped = true;
    h.st.setState({ streamingProcessor: null });
    const before = c.updateMessageBlock;
    await generationEnd(h, 'GENERATION_ENDED', 2);
    await sleep(30);
    r.rerendersAfterError = c.updateMessageBlock - before;
    // a stream that finishes: the final render comes before GENERATION_ENDED
    const sp2 = { messageId: 1, isFinished: false, isStopped: false };
    await generationStart(h);
    h.st.setState({ streamingProcessor: sp2 });
    render(1);
    sp2.isFinished = true;
    r.final = render(1);
    h.st.setState({ streamingProcessor: null });
    const before2 = c.updateMessageBlock;
    await generationEnd(h, 'GENERATION_ENDED', 2);
    await sleep(30);
    r.rerendersAfterFinish = c.updateMessageBlock - before2;
    return r;
}

/** ⑨ with showdown's shape: makeHtml is an own property of the converter; a converter SillyTavern remakes is wrapped again. */
export async function showdownInstance(h) {
    applyProfile(h, { persist: false });
    h.st.setConverter('para');
    await useScripts(h, [script({ findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true })]);
    h.st.setState({ chat: [msg('a **b** c')] });
    const c = h.st.counters;
    const render = () => { const calls = c.makeHtml; const out = h.st.messageFormatting(h.st.chat[0].mes, 'Char', false, false, 0); return [out, c.makeHtml - calls]; };
    const r = { first: render(), second: render() }; // the hit: the placeholder is not converted
    h.st.reloadMarkdownProcessor(); // SillyTavern made a new converter
    r.third = render();
    r.wrapped = (await json(h))?.pipeline?.converterWrapped ?? null;
    r.ownProperty = Object.hasOwn(h.st.converter, 'makeHtml') && !Object.hasOwn(Object.getPrototypeOf(h.st.converter), 'makeHtml');
    return r;
}

/** ③/⑥/⑨ for {{group}}: a renamed group member changes the value, so a cached result is not served with the old name. */
export async function groupRename(h) {
    applyProfile(h, { persist: false });
    h.st.setState({
        characters: [{ avatar: 'ann.png', name: 'Ann', chat: 'c' }, { avatar: 'bob.png', name: 'Bob', chat: 'c' }],
        groups: [{ id: 'g1', members: ['ann.png', 'bob.png'], disabled_members: [] }],
        groupId: 'g1',
        chat: [msg('hello')],
    });
    await useScripts(h, [script({ findRegex: '/hello/g', replaceString: 'hello {{group}}', markdownOnly: true })]);
    const render = () => h.st.messageFormatting(h.st.chat[0].mes, 'Ann', false, false, 0);
    const r = { before: render(), again: render() };
    h.st.characters[1].name = 'Rob'; // renamed in place, as SillyTavern edits the character
    r.renamed = render();
    return r;
}

/** The Limits rows' tooltips survive a double quote in the text. */
export async function limitTitles(h) {
    const root = panel();
    if (!root) return null;
    const label = root.querySelector('#rpk_autoMeasure').closest('label');
    return { title: label.getAttribute('title'), extraAttributes: [...label.attributes].map(a => a.name).filter(n => n !== 'title') };
}

// ---- 0.5.5: the 0.5.4 audit's findings ----

/**
 * A start SillyTavern abandons emits no end event: a slash command typed in the chat box (GENERATION_STARTED, then the
 * command interrupts Generate()), or no backend connection after GENERATION_AFTER_COMMANDS (Generate() returns before
 * it marks the page). Neither may cost a getContext() per display script, count idle frames or leave the generation
 * state on; a start that gets underway late (a slow server) is still picked up.
 */
export async function abandonedStarts(h) {
    applyProfile(h, { frameStats: true, htmlMemo: false, persist: false });
    await useScripts(h, [
        script({ findRegex: '/a/g', replaceString: 'A', markdownOnly: true }),
        script({ findRegex: '/b/g', replaceString: 'B', markdownOnly: true }),
    ]);
    const display = () => h.engine.getRegexedString('ab', P.AI, { isMarkdown: true });
    const contexts = () => {
        const before = h.calls.getContext;
        for (let i = 0; i < 10; i++) display();
        return h.calls.getContext - before;
    };
    h.st.setState({ chat: [msg('ab')] });
    const render = () => h.st.messageFormatting('ab', 'Char', false, false, 0);
    const felt = async () => (await json(h)).felt;
    const busy = (ms) => { const end = performance.now() + ms; while (performance.now() < end) { /* a long task */ } };
    display();
    const r = {};
    await h.eventSource.emit(h.event_types.GENERATION_STARTED, 'normal', {}, false); // a slash command
    r.commandContexts = contexts();
    let f0 = (await felt()).frames;
    await sleep(300);
    r.commandFrames = (await felt()).frames - f0;
    await h.eventSource.emit(h.event_types.GENERATION_AFTER_COMMANDS, 'normal', { quiet_prompt: undefined }, false); // no backend connection
    f0 = (await felt()).frames;
    await sleep(300);
    r.noBackendFrames = (await felt()).frames - f0;
    await sleep(3400); // past the grace period
    const longTasks = (await felt()).longTasks;
    busy(120);
    await sleep(100);
    const after = await felt();
    r.idleLongTask = after.longTasks > longTasks ? after.lastLongTask : null; // null where the browser reports none
    document.body.dataset.generating = 'true'; // a start that got underway late: SillyTavern marks the page
    await sleep(0);
    h.st.setState({ streamingProcessor: { messageId: 0, isFinished: false, isStopped: false } });
    r.lateLive = render();
    r.liveContexts = contexts(); // the streaming processor is read without getContext()
    h.st.streamingProcessor.isFinished = true;
    r.lateFinished = render();
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h);
    return r;
}

/** ① with adaptive sampling (1 run in 64 timed): a script that matches now and then is not reported as never matching. */
export async function adaptiveMatches(h) {
    h.st.setConverter('para');
    await useScripts(h, [script({ scriptName: 'Phone numbers', findRegex: '/call \\d{7}/g', replaceString: '[number]', markdownOnly: true })]);
    // ② off, so the script runs on every message; its literal and the long messages keep the regex stage far under the 2% limit on any machine
    applyProfile(h, { htmlMemo: false, memo: false, persist: false, prefilter: false });
    const body = ('**bold** and more text, "quoted" too.\n\n').repeat(960);
    const renderAll = () => h.st.chat.forEach((x, i) => h.st.messageFormatting(x.mes, x.name, false, false, i));
    h.st.setState({ chat: Array.from({ length: 70 }, (_, i) => msg(`${i} ${body}`)) });
    renderAll();
    await h.commands.regexperf.callback({}, 'reset');
    let light = false;
    for (let i = 0; i < 6 && !light; i++) { // on a busy machine one round's share can come out over the limit
        renderAll();
        ({ light } = (await json(h)).pipeline);
    }
    // the next 120 messages: one in ten has a 7-digit number
    h.st.setState({ chat: Array.from({ length: 120 }, (_, i) => msg(`${i}${i % 10 === 3 ? ' call 5551234' : ''} ${body}`)) });
    renderAll();
    const j = await json(h);
    const row = j.rows.find(x => x.name === 'Phone numbers');
    return { light, sampled: row.sampled, warnings: row.warnings, candidates: j.candidatesToDisable, shown: h.st.chat.filter((_, i) => i % 10 === 3).length };
}

/** /regexperf off <name> turns off that script only, also when another script shares its find pattern. */
export async function offSharedPattern(h) {
    await useScripts(h, [
        script({ scriptName: 'Alpha', findRegex: '/x/g', replaceString: 'A' }),
        script({ scriptName: 'Beta', findRegex: '/x/g', replaceString: 'B' }),
    ]);
    h.engine.getRegexedString('x', P.AI);
    const reply = await h.commands.regexperf.callback({}, 'off Alpha');
    return { reply, disabled: Object.fromEntries(h.extension_settings.regex.map(s => [s.scriptName, !!s.disabled])) };
}

/**
 * The Regex drawer's rows keep the script objects they were rendered with (renderScript()), and saveRegexScript() writes
 * that object back at its index: what the extension saved (a lint fix, off) must be in that object, or a later click
 * in the drawer reverts it.
 */
export async function drawerKeepsSaves(h) {
    const s = script({ scriptName: 'Escaped', findRegex: '/a\\\\nb/g', replaceString: 'x' });
    await useScripts(h, [s]);
    const { SCRIPT_TYPES, getScriptsByType, saveScriptsByType } = h.engine;
    const template = await (await fetch('/scripts/extensions/regex/scriptTemplate.html')).text();
    const rowScript = getScriptsByType(SCRIPT_TYPES.GLOBAL)[0];
    const row = $(template).attr('id', rowScript.id);
    const save = async () => { // saveRegexScript(script, index, type)
        const array = getScriptsByType(SCRIPT_TYPES.GLOBAL);
        array[0] = rowScript;
        await saveScriptsByType(array, SCRIPT_TYPES.GLOBAL);
    };
    row.find('.disable_regex').prop('checked', !!rowScript.disabled).on('input', async function () {
        rowScript.disabled = !!$(this).prop('checked');
        await save();
    });
    row.find('.regex-toggle-on').on('click', () => row.find('.disable_regex').prop('checked', true).trigger('input'));
    row.find('.regex-toggle-off').on('click', () => row.find('.disable_regex').prop('checked', false).trigger('input'));
    $('#saved_regex_scripts').append(row);
    for (let i = 0; i < 20; i++) h.engine.getRegexedString(`a\nb ${i}`, P.AI); // a newline, no backslash: never matched
    panel(true).querySelector('li[data-rule="double-escape"] .rpk-fix').click(); // confirmed in its popup at once here
    await sleep(30);
    const fixed = h.extension_settings.regex[0].findRegex;
    const offReply = await h.commands.regexperf.callback({}, 'off Escaped');
    const switchAfterOff = row.find('.disable_regex').prop('checked');
    row.find('.regex-toggle-off').trigger('click'); // turned back on in the drawer
    await sleep(30);
    const saved = h.extension_settings.regex[0];
    return { fixed, offReply, switchAfterOff, after: { findRegex: saved.findRegex, disabled: !!saved.disabled } };
}

/** ④ paragraph cache: no boundary inside a multi-line HTML comment or inside a tag whose attributes span lines. */
export async function paragraphCutHtml(h) {
    const { paragraphCut } = await extension();
    const samples = {
        comment: 'She looks up.\n\n<!-- state\n\nmood: tense\n\ntrust: 3\n-->\n\nShe smiles.',
        tag: 'Intro.\n\n<div class="status"\n  style="color: red">\n\nHP: 10\n\nMP: 4\n\n</div>\n\nOutro.',
    };
    const heads = {};
    for (const [name, full] of Object.entries(samples)) {
        const seen = new Set();
        for (let n = 1; n <= full.length; n++) {
            const text = full.slice(0, n);
            const cut = paragraphCut(text);
            if (cut && cut.tailStart < text.length) seen.add(text.slice(0, cut.headEnd));
        }
        heads[name] = [...seen];
    }
    return heads;
}

/** "Reset settings" does what unticking does: ⑧ off lets a tripped script run again, the stutter figures are cleared. */
export async function resetSettingsEffects(h) {
    const rpk = applyProfile(h, { breaker: true, breakerMs: 1, breakerCount: 1, frameStats: true, htmlMemo: false, persist: false });
    await useScripts(h, [script({ scriptName: 'Slow', findRegex: '/a/g', replaceString: '{{slow}}' })]);
    h.engine.getRegexedString('aaaa', P.AI); // 4 runs of a 2 ms macro: tripped at once
    await generationStart(h);
    await sleep(200);
    await generationEnd(h, 'GENERATION_ENDED', 1);
    const state = async () => {
        const j = await json(h);
        return { out: h.engine.getRegexedString('a', P.AI), tripped: j.rows.find(r => r.name === 'Slow').tripped, frames: j.felt.frames };
    };
    const before = await state();
    panel().querySelector('#rpk_reset_settings').click();
    await sleep(20); // the confirmation popup answers
    return { before, after: { ...await state(), breaker: rpk.breaker, frameStats: rpk.frameStats } };
}

/** "Measure on this chat": the features-off pass is SillyTavern as it is, which runs a script ⑧ turned off. */
export async function measureTripped(h) {
    applyProfile(h, { breaker: true, breakerMs: 1, breakerCount: 1, htmlMemo: false, persist: false, memo: false });
    await useScripts(h, [script({ scriptName: 'Slow', findRegex: '/a/g', replaceString: '{{slow}}', markdownOnly: true })]);
    h.st.setState({ chat: Array.from({ length: 10 }, (_, i) => msg(`${i} ${'a'.repeat(20)}`)) });
    h.st.messageFormatting(h.st.chat[0].mes, 'Char', false, false, 0); // 20 runs of a 2 ms macro: tripped
    const tripped = (await json(h)).rows.find(r => r.name === 'Slow').tripped;
    await h.commands.regexperf.callback({}, 'measure');
    const m = (await json(h)).measured;
    return { tripped, off: m?.off ?? null, on: m?.on ?? null };
}

/** ⑤ rows: two messages with the same text (a user's and a character's) keep a row each, and re-renders store nothing. */
export async function persistEqualTexts(h) {
    await useScripts(h, [script({ findRegex: '/Same/g', replaceString: 'Same!', markdownOnly: true, placement: [P.USER, P.AI] })]);
    const run = async (chat) => {
        h.st.setState({ chat });
        const all = () => chat.forEach((m, i) => h.st.messageFormatting(m.mes, m.name, false, m.is_user, i));
        all();
        all();
        await sleep(400);
        const j0 = await json(h);
        for (let k = 0; k < 5; k++) all();
        await sleep(400);
        const j1 = await json(h);
        return { stores: j1.totals.persistStores - j0.totals.persistStores, rows: j1.memo.persist.entries };
    };
    const equal = await run([msg('Same text', { name: 'User', is_user: true }), msg('Same text')]);
    h.st.setState({ chatId: 'other-' + Math.random() });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    const distinct = await run([msg('Same text', { name: 'User', is_user: true }), msg('Same text.')]);
    return { equal, distinct };
}

/** "Measure on this chat" renders the whole chat array but stores nothing for ⑤ or ⑨. */
export async function measureStoresNothing(h) {
    await useScripts(h, [script({ findRegex: '/a/g', replaceString: 'b', markdownOnly: true })]);
    const chat = Array.from({ length: 40 }, (_, i) => msg(`message ${i} a`));
    h.st.setState({ chat });
    for (let i = 35; i < 40; i++) h.st.messageFormatting(chat[i].mes, 'Char', false, false, i); // "# Messages to Load" = 5
    await sleep(400);
    const stored = async () => {
        const j = await json(h);
        return { rows: j.memo.persist.entries, html: j.memo.html.messages };
    };
    const before = await stored();
    const reply = await h.commands.regexperf.callback({}, 'measure');
    await sleep(400);
    return { before, measured: /^This chat \(40 messages on screen\)/.test(reply), after: await stored() };
}

/** A RAW find pattern's macros are evaluated by SillyTavern per run, and by the extension once per script-list read. */
export async function findMacroEvaluations(h) {
    await useScripts(h, [script({ findRegex: '/x{{random}}/g', replaceString: 'y', substituteRegex: 1 })]);
    h.st.reseed();
    for (let i = 0; i < 10; i++) h.engine.getRegexedString(`x${i}`, P.AI);
    return Number(h.st.substituteParams('{{random}}')); // the harness's {{random}} counts its evaluations
}

/** A RAW find pattern with {{user}}: after a persona rename, the pattern compiled with the new name is applied. */
export async function findMacroRename(h) {
    await useScripts(h, [script({ scriptName: 'Name', findRegex: '/{{user}}/g', replaceString: '<$&>', substituteRegex: 1 })]);
    const before = h.engine.getRegexedString('Hello User', P.AI);
    h.st.setState({ name1: 'Renamed' }); // no event the extension rebuilds on
    return { before, afterRename: h.engine.getRegexedString('Hello Renamed', P.AI) };
}

/** ③ with ⑥ off: group text that assembles a macro with the replacement is substituted by SillyTavern: never cached. */
export async function memoAssembledMacro(h) {
    applyProfile(h, { fastPath: false });
    await useScripts(h, [script({ findRegex: '/(\\{)-(\\{user\\}\\})/g', replaceString: '$1$2' })]);
    const first = h.engine.getRegexedString('{-{user}}', P.AI);
    h.st.setState({ name1: 'Renamed' });
    return { first, afterRename: h.engine.getRegexedString('{-{user}}', P.AI) };
}

/** A wrapper copied with its constructor (new re.constructor(re.source, re.flags)) replaces like a plain RegExp. */
export async function wrapperClone(h) {
    const w = h.engine.RegexProvider.instance.get('/a/g');
    const clone = new w.constructor(w.source, w.flags);
    let replaced;
    try {
        replaced = 'aaa'.replace(clone, 'b');
    } catch (e) {
        replaced = 'throws: ' + e.message;
    }
    return { replaced, lastIndex: clone.lastIndex, split: 'xax'.split(w) };
}

/** A renamed script shows its new name in the table and the report, and /regexperf off finds it by that name. */
export async function renamedScript(h) {
    const s = script({ scriptName: 'Old name', findRegex: '/x/g', replaceString: 'y' });
    await useScripts(h, [s]);
    h.engine.getRegexedString('x', P.AI);
    h.extension_settings.regex = [{ ...s, scriptName: 'New name' }]; // what the editor saves
    await h.eventSource.emit(h.event_types.SETTINGS_UPDATED);
    h.engine.getRegexedString('x x', P.AI);
    const j = await json(h);
    return {
        names: j.rows.map(r => r.name),
        report: (await report(h)).includes('New name'),
        offOld: await h.commands.regexperf.callback({}, 'off Old name'),
        offNew: await h.commands.regexperf.callback({}, 'off New name'),
    };
}

/** The summary names what skipped a run: ⑨'s HTML cache and ⑤'s saved results apart (here ⑤ is off). */
export async function bypassBreakdown(h) {
    applyProfile(h, { persist: false });
    await useScripts(h, [script({ findRegex: '/a/g', replaceString: 'b', markdownOnly: true })]);
    h.st.setState({ chat: [msg('a a')] });
    for (let i = 0; i < 3; i++) h.st.messageFormatting('a a', 'Char', false, false, 0);
    const summary = panel(true).querySelector('#rpk_summary').textContent;
    return { breakdown: summary.match(/runs were skipped \(([^)]*)\)/)?.[1] ?? null, report: (await report(h)).split('\n').find(l => l.startsWith('Ran ')) ?? null };
}

/** Text that ends up in the panel's HTML is escaped: the name filter, and translated tooltips with a double quote. */
export async function panelEscapes(h) {
    await useScripts(h, [script({ scriptName: 'Alpha', findRegex: '/x/g', replaceString: 'A' })]);
    h.engine.getRegexedString('x', P.AI);
    const { addLocaleData, getCurrentLocale } = await import('/scripts/i18n.js');
    addLocaleData(getCurrentLocale(), { 'Turn this script off': 'Turn "this" script off' });
    const root = panel(true);
    const off = root.querySelector('#rpk_table .rpk-off');
    const box = root.querySelector('#rpk_filter');
    box.value = '<b id=rpk_probe>';
    box.dispatchEvent(new Event('input'));
    return {
        offTitle: off?.getAttribute('title') ?? null,
        offAttributes: off ? [...off.attributes].map(a => a.name) : [],
        injected: !!document.querySelector('#rpk_table b#rpk_probe'),
        empty: root.querySelector('#rpk_table .rpk-empty')?.textContent ?? null,
    };
}

// ---- 0.5.6 ----

/**
 * Keeps the Regex lists on screen: the chips are drawn only there, and the lists sit under the panel, which grows as
 * its table fills (a list scrolled into view would be pushed out again).
 */
function pinLists() {
    Object.assign(document.getElementById('regex_container').style, { position: 'fixed', top: '0', right: '0', width: '320px', maxHeight: '50vh', overflow: 'auto' });
}

/** Scans of the Regex lists (each chip pass scans every list once) while fn runs, and layout reads through offsetParent. */
async function countListWork(fn) {
    let scans = 0;
    let layoutReads = 0;
    const qsa = Element.prototype.querySelectorAll;
    Element.prototype.querySelectorAll = function (sel) {
        if (sel === '.regex-script-label[id]') scans++;
        return qsa.call(this, sel);
    };
    const parent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { layoutReads++; return parent.get.call(this); } });
    try {
        await fn();
    } finally {
        Element.prototype.querySelectorAll = qsa;
        Object.defineProperty(HTMLElement.prototype, 'offsetParent', parent);
    }
    return { scans, layoutReads };
}

/**
 * The cost chips and the panel's refresh. While the stats keep changing, the chips are redrawn on the refresh beat
 * (500 ms): their own edits do not wake the list observer. With the list and the panel off screen nothing is redrawn,
 * nor is layout read; each is drawn as soon as it shows again.
 */
export async function chipRefresh(h) {
    const scripts = Array.from({ length: 20 }, (_, i) => script({ scriptName: 'C' + i, findRegex: `/<c${i}>([\\s\\S]*?)<\\/c${i}>/g`, replaceString: '$1', markdownOnly: true }));
    await useScripts(h, scripts);
    const root = panel();
    if (!root) return null;
    const list = document.getElementById('saved_regex_scripts');
    list.innerHTML = scripts.map(s => `<div id="${s.id}" class="regex-script-label"><span class="regex_script_name">${s.scriptName}</span></div>`).join('');
    pinLists();
    const run = () => { for (let i = 0; i < scripts.length; i++) h.engine.getRegexedString(`<c${i}>x</c${i}> ${Math.random()}`, P.AI, { isMarkdown: true }); };
    run();
    await sleep(1200); // the observers are installed and the chips drawn
    const lists = document.querySelectorAll('#regex_container > div').length;
    const out = { lists, chips: list.querySelectorAll('.rpk-chip').length };
    // on screen, every 10 ms a burst of runs for 2 s
    const busy = await countListWork(async () => {
        const end = performance.now() + 2000;
        while (performance.now() < end) {
            run();
            await sleep(10);
        }
        await sleep(100);
    });
    out.busy = { passes: busy.scans / lists, layoutReads: busy.layoutReads };
    // off screen: the Regex drawer collapsed and the panel closed, one burst, then 2 s idle
    const content = root.querySelector('.inline-drawer-content');
    const container = document.getElementById('regex_container');
    container.style.display = 'none';
    content.style.display = 'none';
    await sleep(100); // the observer reports both hidden
    const runs = () => root.querySelector('#rpk_summary [data-k="runs"]')?.textContent ?? '';
    const chipText = () => list.querySelector('.rpk-chip')?.textContent ?? '';
    const before = { runs: runs(), chip: chipText() };
    let panelWrites = 0;
    const mo = new MutationObserver((recs) => { panelWrites += recs.length; });
    mo.observe(content, { childList: true, subtree: true, characterData: true });
    const hidden = await countListWork(async () => {
        for (let i = 0; i < 100; i++) run(); // enough for a chip to show another figure
        await sleep(2000);
    });
    mo.disconnect();
    out.hidden = { passes: hidden.scans / lists, layoutReads: hidden.layoutReads, panelWrites, runsUnchanged: runs() === before.runs };
    // shown again: drawn at once, before the next refresh beat would come round
    content.style.display = '';
    let t0 = performance.now();
    while (runs() === before.runs && performance.now() - t0 < 1000) await sleep(5);
    out.panelShownMs = Math.round(performance.now() - t0);
    out.panelUpdated = runs() !== before.runs;
    container.style.display = '';
    t0 = performance.now();
    while (chipText() === before.chip && performance.now() - t0 < 1000) await sleep(5);
    out.chipsShownMs = Math.round(performance.now() - t0);
    out.chipsUpdated = chipText() !== before.chip;
    list.innerHTML = '';
    return out;
}

/**
 * "Measure on this chat" yields by time, not by a count of messages: with messages of 20 ms each, the page gets a turn
 * after every message instead of every tenth (without scheduler.yield(), a timer of our own gets each turn).
 */
export async function measureSlices(h) {
    await useScripts(h, [script({ scriptName: 'Slow macro', findRegex: '/@/g', replaceString: '{{slow}}', markdownOnly: true })]); // 2 ms a match
    h.st.setState({ chat: Array.from({ length: 12 }, (_, i) => msg(`${i} ${'@'.repeat(10)}`)) });
    if (!h.commands.regexperf) return null;
    Object.defineProperty(globalThis, 'scheduler', { value: undefined, configurable: true });
    let ticks = 0;
    let running = true;
    let last = 0;
    let maxGap = 0;
    const tick = () => {
        if (!running) return;
        const now = performance.now();
        if (last) maxGap = Math.max(maxGap, now - last);
        last = now;
        ticks++;
        setTimeout(tick, 0);
    };
    let text;
    try {
        setTimeout(tick, 0);
        await sleep(10);
        text = await h.commands.regexperf.callback({}, 'measure');
    } finally {
        running = false;
        delete globalThis.scheduler;
    }
    return { ticks, maxGap: Math.round(maxGap), text, messages: h.st.chat.length };
}

/**
 * ⑤ and SillyTavern's deletions: CHAT_DELETED, GROUP_CHAT_DELETED and CHARACTER_DELETED drop the deleted chats' rows
 * (the open chat's memory copy too) while another chat keeps its own, the usage figures follow, and the extension's
 * listener does not hold SillyTavern's emit while the database works.
 */
export async function persistDeleted(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [script({ findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true })]);
    const base = h.st.chatId;
    const texts = ['one **a**', 'two **b**'];
    const open = async (state) => {
        h.st.setState({ chat: texts.map(t => msg(t)), ...state });
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        texts.forEach((_, i) => h.st.messageFormatting(h.st.chat[i].mes, 'Char', false, false, i));
        await settle(h);
    };
    const avatar = `del-${base}.png`;
    const chats = { keep: 'keep-' + base, solo: 'solo-' + base, group: 'group-' + base, owned: 'owned-' + base };
    await open({ chatId: chats.keep, groupId: undefined, characters: [], this_chid: undefined });
    await open({ chatId: chats.solo });
    await open({ chatId: chats.group, groupId: 'g-' + base });
    await open({ chatId: chats.owned, groupId: undefined, characters: [{ avatar, name: 'Char' }], this_chid: 0 });
    const counts = async () => {
        const rows = await idbRows(h, { all: true });
        return Object.fromEntries(Object.entries(chats).map(([k, id]) => [k, rows.filter(r => r.chat.endsWith(':' + id)).length]));
    };
    const before = await counts();
    const json0 = await json(h);
    if (!json0) return { before };
    await h.eventSource.emit(h.event_types.CHAT_DELETED, chats.solo);
    const pendingAfterEmit = (await json(h)).memo.persist.pending; // still working: the emit did not wait for it
    await h.eventSource.emit(h.event_types.GROUP_CHAT_DELETED, chats.group);
    await h.eventSource.emit(h.event_types.CHARACTER_DELETED, { id: 0, character: { avatar, name: 'Char' } });
    const after = await counts(); // idbRows() waits for ⑤ to settle
    const all = await idbRows(h, { all: true });
    const p = (await json(h)).memo.persist;
    return {
        before, after, pendingAfterEmit,
        openChatEntries: p.entries,
        usage: { dbRows: p.dbRows, dbBytes: p.dbBytes, scanRows: all.length, scanBytes: all.reduce((a, r) => a + r.n, 0) },
    };
}

// ---- 0.5.7 ----

/** Waits until cond() holds (or ms pass); whether it held. */
async function until(cond, ms = 3000) {
    const end = performance.now() + ms;
    while (!cond()) {
        if (performance.now() > end) return false;
        await sleep(5);
    }
    return true;
}

/**
 * The fail-safe. mode 'context': SillyTavern's getContext() throws, so the extension can neither link its wrappers
 * nor serve a stored result; every message renders as SillyTavern alone renders it, the errors are counted, and after
 * 20 of them the extension steps aside (the engine gets its own RegExps). mode 'replace': only the name macros' values
 * cannot be read, which a {{user}} script's run asks for before its replace; each run falls back to SillyTavern's own.
 * console.error is held for the run: the fail-safe logs its first error there, which the runner counts as a failure.
 */
export async function faultSafety(h, { mode }) {
    if (mode === 'replace') applyProfile(h, { persist: false, htmlMemo: false }); // the hook does not read the values first
    await useScripts(h, [
        script({ scriptName: 'Bold', findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true }),
        script({ scriptName: 'Greet', findRegex: '/<n>(.+?)<\\/n>/g', replaceString: 'Hi {{user}}: $1', markdownOnly: true }),
    ]);
    h.st.setState({ chat: Array.from({ length: 10 }, (_, i) => msg(`${i} **bold** <n>x${i}</n>`)) });
    const getContext = SillyTavern.getContext;
    const consoleError = console.error;
    const errors = [];
    const outs = [];
    try {
        console.error = (...args) => { errors.push(args.map(String).join(' ')); };
        SillyTavern.getContext = mode === 'context'
            ? () => { throw new Error('probe: getContext'); }
            : () => {
                const c = getContext();
                return { ...c, substituteParams: (text, ...rest) => { if (String(text).includes('\u0000')) throw new Error('probe: static values'); return c.substituteParams(text, ...rest); } };
            };
        for (let i = 0; i < h.st.chat.length; i++) outs.push(h.st.messageFormatting(h.st.chat[i].mes, 'Char', false, false, i));
    } finally {
        SillyTavern.getContext = getContext;
        console.error = consoleError;
    }
    const data = await json(h);
    const after = h.engine.RegexProvider.instance.get('/plain/g');
    return {
        outs,
        faults: data?.faults ?? null,
        errors: errors.filter(e => e.startsWith('[RegexPerf]')).length,
        engineGets: after?.constructor?.name ?? null,
        warning: [...panel(true)?.querySelectorAll('#rpk_summary .rpk-warn') ?? []].map(e => e.textContent).find(text => /internal errors/i.test(text)) ?? null,
        head: document.getElementById('rpk_head_status')?.textContent ?? null,
        toasts: h.toasts.filter(([k]) => k === 'error').map(([, m]) => m),
    };
}

/** The settings as the extension holds them after loading, its repair warning, and what the panel's controls show. */
export async function settingsState(h) {
    const root = panel();
    return {
        settings: { ...h.extension_settings.regex_perf_kit },
        warnings: h.warnings.filter(w => w.includes('saved settings repaired')),
        controls: root ? { memo: root.querySelector('#rpk_memo').checked, memoMaxEntries: root.querySelector('#rpk_memoMaxEntries').value, persistDbMaxMB: root.querySelector('#rpk_persistDbMaxMB').value, streamingThrottleMs: root.querySelector('#rpk_streamingThrottleMs').value } : null,
    };
}

/**
 * "Measure on this chat" and its chat: a second click while one runs is turned away, so is /regexperf measure; another
 * chat drops the figures ("This chat" would show the previous chat's), an empty chat says so, and a chat switch while
 * a measurement runs keeps nothing.
 */
export async function measureChats(h) {
    await useScripts(h, [script({ scriptName: 'Bold', findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true })]);
    const root = panel();
    const button = root?.querySelector('#rpk_measure');
    if (!button) return null;
    const base = h.st.chatId;
    const result = () => root.querySelector('#rpk_measure_result').textContent;
    const toastsSince = (n) => h.toasts.slice(n).map(([k, m]) => `${k}: ${m}`);
    const open = async (chatId, chat) => {
        h.st.setState({ chatId, chat });
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    };
    const out = {};
    await open(base, Array.from({ length: 6 }, (_, i) => msg(`${i} **b**`)));
    let n = h.toasts.length;
    button.click();
    out.busySlash = await h.commands.regexperf.callback({}, 'measure');
    await until(() => !root.classList.contains('rpk-measuring'));
    out.first = { toasts: toastsSince(n), shown: result() };
    await open('other-' + base, [msg('x')]);
    out.otherChat = panel(true).querySelector('#rpk_measure_result').textContent;
    await open('empty-' + base, []);
    n = h.toasts.length;
    button.click();
    await until(() => !root.classList.contains('rpk-measuring'));
    out.empty = { toasts: toastsSince(n), shown: result() };
    await useScripts(h, [script({ scriptName: 'Slow macro', findRegex: '/@/g', replaceString: '{{slow}}', markdownOnly: true })]); // 2 ms a match
    await open(base, Array.from({ length: 10 }, (_, i) => msg(`${i} ${'@'.repeat(10)}`)));
    n = h.toasts.length;
    // without scheduler.yield() the measurement yields through timers, so this scenario's own timer gets a turn inside
    // it (with it, Chrome runs the continuation first, as the user's input would be)
    Object.defineProperty(globalThis, 'scheduler', { value: undefined, configurable: true });
    try {
        button.click();
        await sleep(80); // inside the measurement (two passes of 200 ms)
        await open('switched-' + base, [msg('y')]);
        await until(() => !root.classList.contains('rpk-measuring'));
    } finally {
        delete globalThis.scheduler;
    }
    out.switched = { toasts: toastsSince(n), shown: panel(true).querySelector('#rpk_measure_result').textContent };
    return out;
}

/** A second click while a panel action runs does nothing: one clearing of the saved results, one lint fix popup. */
export async function busyActions(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [script({ scriptName: 'NoG', findRegex: '/x/', replaceString: 'y', markdownOnly: true })]);
    h.st.setState({ chat: [msg('x x x x')] });
    h.st.messageFormatting(h.st.chat[0].mes, 'Char', false, false, 0); // a ⑤ row to clear
    for (let i = 0; i < 4; i++) h.engine.getRegexedString(`x x x ${i}`, P.AI, { isMarkdown: true }); // "missing g": it matched again 3+ times
    await settle(h);
    const root = panel(true);
    if (!root) return null;
    const n = h.toasts.length;
    const clear = root.querySelector('#rpk_clear_persist');
    clear.click();
    clear.click();
    await until(() => h.toasts.length > n);
    await sleep(50);
    const removals = h.toasts.slice(n).filter(([, m]) => m.startsWith('Removed')).length;
    const fix = panel(true).querySelector('#rpk_lint_list .rpk-fix');
    const popups = h.popups.length;
    fix?.click();
    fix?.click();
    await sleep(100);
    return { removals, fixFound: !!fix, popups: h.popups.length - popups };
}

/**
 * Copying without the async clipboard API (a page over plain HTTP), with an API that refuses (a page without focus),
 * and with neither: a hidden text field and execCommand('copy'), removed afterwards.
 */
export async function copyFallback(h) {
    await useScripts(h, [script({ scriptName: 'R', findRegex: '/r/g', replaceString: 'R' })]);
    h.engine.getRegexedString('r', P.AI);
    const root = panel(true);
    if (!root) return null;
    const execCommand = document.execCommand;
    let copied = null;
    let works = true;
    document.execCommand = function (command) {
        if (command !== 'copy') return execCommand.apply(this, arguments);
        if (!works) return false;
        copied = document.activeElement?.value ?? null;
        return true;
    };
    const click = async (id) => {
        copied = null;
        const n = h.toasts.length;
        root.querySelector('#' + id).click();
        await sleep(20);
        return { copied: copied?.split('\n')[0] ?? null, toasts: h.toasts.slice(n).map(([k, m]) => `${k}: ${m}`) };
    };
    const out = {};
    try {
        Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
        out.http = await click('rpk_copy');
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true });
        out.refused = await click('rpk_copy_csv');
        works = false;
        out.failed = await click('rpk_copy');
        out.fieldsLeft = document.querySelectorAll('body > textarea').length;
    } finally {
        document.execCommand = execCommand;
        delete navigator.clipboard;
    }
    return out;
}

/**
 * A pointer down on the table holds its redraws: the row under the finger stays the script it was, even when a
 * refresh would sort another one there; the table is drawn once the pointer lets go.
 */
export async function tableHold(h) {
    await useScripts(h, [script({ scriptName: 'A', findRegex: '/a/g', replaceString: 'A' }), script({ scriptName: 'B', findRegex: '/c/g', replaceString: 'C' })]);
    const heavy = (ch, n, tag = '') => { for (let i = 0; i < n; i++) h.engine.getRegexedString(ch.repeat(3000) + tag + i, P.AI); }; // inputs all differ: no ③ hit
    heavy('a', 40);
    heavy('c', 1, 'first');
    const root = panel(true);
    if (!root) return null;
    const tbody = root.querySelector('#rpk_table tbody');
    const top = () => nameIn(tbody.querySelector('tr[data-i]'));
    const first = tbody.querySelector('tr');
    const before = top();
    first.querySelector('td').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    heavy('c', 400); // B becomes the slowest
    root.querySelector('#rpk_refresh').click();
    const held = { top: top(), sameRow: tbody.querySelector('tr') === first, summaryRuns: root.querySelector('#rpk_summary [data-k="runs"]')?.textContent };
    document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    await sleep(250);
    return { before, held, after: top() };
}

/** The panel at a phone's width with a touch screen: the row actions' size and the Limits rows inside their box. */
export async function touchLayout(h) {
    await useScripts(h, [script({ scriptName: 'Status card', findRegex: '/<status>([\\s\\S]*?)<\\/status>/g', replaceString: '$1', markdownOnly: true })]);
    for (let i = 0; i < 5; i++) h.engine.getRegexedString(`<status>${i}</status>`, P.AI, { isMarkdown: true });
    const root = panel(true);
    if (!root) return null;
    const link = document.createElement('link'); // the extension's stylesheet (the harness loads it for screenshots only)
    link.rel = 'stylesheet';
    link.href = `/scripts/extensions/third-party/${h.variant}/style.css`;
    await new Promise(resolve => { link.onload = link.onerror = resolve; document.head.append(link); });
    for (const d of root.querySelectorAll('details')) d.open = true;
    root.parentElement.style.width = '290px';
    await sleep(50);
    const limits = root.querySelector('.rpk-limits');
    const right = limits.getBoundingClientRect().right;
    const icons = [...root.querySelectorAll('#rpk_table .rpk-act > span:not(.rpk-row-ms)')].map(el => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });
    return {
        coarse: matchMedia('(pointer: coarse)').matches,
        icons,
        overflow: Math.max(...[...limits.querySelectorAll('.rpk-grid > label')].map(l => Math.round(l.getBoundingClientRect().right - right))),
    };
}

// ---- 0.6.0 ----

/**
 * The options of a feature that is off are dimmed, with a note naming the nearest feature that is off; their own
 * setting stays. ③ off dims its two options; ④ off dims the compromise and, through it, the compromise's options.
 */
export async function subOptions(h) {
    const root = panel();
    if (!root) return null;
    const ids = ['rpk_profilerSampling', 'rpk_memoStatic', 'rpk_stream_throttle', 'rpk_streamingIncremental', 'rpk_fastPathStatic'];
    const state = () => Object.fromEntries(ids.map(id => {
        const label = root.querySelector('#' + id).closest('.rpk-feature');
        return [id, label.classList.contains('rpk-inactive') ? label.querySelector('.rpk-off-note')?.textContent ?? '?' : null];
    }));
    const out = { start: state() };
    setControl(root, 'rpk_memo', false);
    setControl(root, 'rpk_streaming', false);
    out.off = state();
    setControl(root, 'rpk_stream_throttle', true);
    out.compromiseOn = state();
    setControl(root, 'rpk_memo', true);
    setControl(root, 'rpk_streaming', true);
    out.on = state();
    out.kept = { memoStatic: h.extension_settings.regex_perf_kit.memoStatic, streamingIncremental: h.extension_settings.regex_perf_kit.streamingIncremental };
    return out;
}

/**
 * The measure button shows a measurement's progress and stops it when clicked again: the stats and the last result
 * stay as they were, and the drawer's title shows the progress too.
 */
export async function measureCancel(h) {
    await useScripts(h, [script({ scriptName: 'Slow macro', findRegex: '/@/g', replaceString: '{{slow}}', markdownOnly: true })]); // 2 ms a match
    h.st.setState({ chat: Array.from({ length: 10 }, (_, i) => msg(`${i} ${'@'.repeat(10)}`)) });
    const root = panel();
    const button = root?.querySelector('#rpk_measure');
    if (!button) return null;
    const head = root.querySelector('#rpk_head_status');
    const table = async () => (await report(h)).split('\n\n')[1];
    const before = await table();
    const n = h.toasts.length;
    const out = { idle: { button: button.textContent, head: head.textContent } };
    Object.defineProperty(globalThis, 'scheduler', { value: undefined, configurable: true }); // timers get their turns
    try {
        button.click();
        await until(() => /[1-9]\d*%/.test(button.textContent));
        out.during = { button: button.textContent, head: head.textContent };
        button.click();
        out.stopping = button.textContent;
        await until(() => !root.classList.contains('rpk-measuring'));
    } finally {
        delete globalThis.scheduler;
    }
    out.after = {
        button: button.textContent,
        head: head.textContent,
        toasts: h.toasts.slice(n).map(([k, m]) => `${k}: ${m}`),
        shown: root.querySelector('#rpk_measure_result').textContent,
        measured: (await json(h)).measured,
        statsUnchanged: (await table()) === before,
    };
    return out;
}

/**
 * A mark explains itself when clicked (a touch screen shows no tooltip) instead of opening the script; the table's
 * marks, icons and sortable titles are SillyTavern interactables (focusable, Enter clicks them), and aria-sort follows
 * the sort.
 */
export async function markHelp(h) {
    await useScripts(h, [script({ scriptName: 'Risky', findRegex: '/(x+)+y/g', replaceString: 'Y' })]);
    h.engine.getRegexedString('xxxy', P.AI);
    const root = panel(true);
    if (!root) return null;
    const row = rowOf(root, 'Risky');
    const badge = [...row.querySelectorAll('.rpk-badge')].find(b => b.textContent === '(a+)+');
    const n = h.toasts.length;
    badge.click();
    const toasts = h.toasts.slice(n).map(([k, m]) => `${k}: ${m}`);
    const focusable = (el) => el.classList.contains('interactable') && el.getAttribute('tabindex') === '0';
    const keyboard = {
        badge: focusable(badge) && badge.getAttribute('role') === 'button',
        icons: [...row.querySelectorAll('.rpk-act > span:not(.rpk-row-ms)')].every(el => focusable(el) && el.getAttribute('role') === 'button'),
        headers: [...root.querySelectorAll('#rpk_table th.rpk-sortable')].every(focusable),
    };
    const sortOf = (col) => root.querySelector(`#rpk_table th[data-col="${col}"]`).getAttribute('aria-sort');
    const unsorted = sortOf('runs');
    root.querySelector('#rpk_table th[data-col="runs"]').click();
    const sorted = [sortOf('runs'), sortOf('name')];
    return { toasts, title: badge.title, keyboard, unsorted, sorted, headerToasts: h.toasts.length - n - toasts.length, hoverNone: matchMedia('(hover: none)').matches };
}

/** ⚡ to a message that is not on screen says so; to one that is, scrolls to it, marks it for a moment and says where. */
export async function spikeJump(h) {
    await useScripts(h, [script({ scriptName: 'Slow macro', findRegex: '/@/g', replaceString: '{{slow}}', markdownOnly: true })]);
    h.st.setState({ chat: [0, 1].map(i => msg('@'.repeat(30) + i)) });
    for (let i = 0; i < 2; i++) h.st.messageFormatting(h.st.chat[i].mes, 'Char', false, false, i); // 60 ms each: the newest spike is #1
    const root = panel(true);
    if (!root) return null;
    const bolt = () => [...rowOf(root, 'Slow macro').querySelectorAll('.rpk-badge')].find(b => b.textContent === '⚡');
    let n = h.toasts.length;
    bolt().click();
    const missing = h.toasts.slice(n).map(([k, m]) => `${k}: ${m}`);
    const mes = document.createElement('div');
    mes.className = 'mes';
    mes.setAttribute('mesid', '1');
    document.getElementById('chat').append(mes);
    const scrollIntoView = Element.prototype.scrollIntoView;
    let scrolled = null;
    Element.prototype.scrollIntoView = function () { scrolled = this.getAttribute('mesid'); };
    n = h.toasts.length;
    try {
        bolt().click();
    } finally {
        Element.prototype.scrollIntoView = scrollIntoView;
    }
    const shown = { scrolled, flash: mes.classList.contains('rpk-flash'), toasts: h.toasts.slice(n).map(([k, m]) => `${k}: ${m}`) };
    await sleep(1800);
    shown.flashAfter = mes.classList.contains('rpk-flash');
    mes.remove();
    return { missing, shown };
}

/** "Reset settings" asks first: declined, nothing changes; accepted, the defaults are back. */
export async function resetConfirm(h) {
    const root = panel();
    if (!root) return null;
    setControl(root, 'rpk_prefilter', false);
    const getContext = SillyTavern.getContext;
    const asked = [];
    SillyTavern.getContext = () => ({ ...getContext(), callGenericPopup: async (content) => { asked.push(String(content)); return 0; } });
    try {
        root.querySelector('#rpk_reset_settings').click();
        await sleep(20);
    } finally {
        SillyTavern.getContext = getContext;
    }
    const declined = h.extension_settings.regex_perf_kit.prefilter;
    root.querySelector('#rpk_reset_settings').click();
    await sleep(20);
    return { asked: asked.length, question: asked[0] ?? '', declined, accepted: h.extension_settings.regex_perf_kit.prefilter };
}

/** The table shows 60 rows at most; under it, how many there are and that the name filter finds the others. */
export async function tableMore(h) {
    const scripts = Array.from({ length: 70 }, (_, i) => script({ scriptName: 'S' + i, findRegex: `/q${i}q/g`, replaceString: 'x' }));
    await useScripts(h, scripts);
    for (let i = 0; i < 70; i++) h.engine.getRegexedString(`q${i}q`, P.AI);
    const root = panel(true);
    if (!root) return null;
    const state = () => ({ rows: root.querySelectorAll('#rpk_table tbody tr').length, more: root.querySelector('#rpk_table_more').textContent });
    const all = state();
    const filter = root.querySelector('#rpk_filter');
    filter.value = 'S1';
    filter.dispatchEvent(new Event('input'));
    return { all, filtered: state() };
}

/** On a touch screen a sortable column title explains itself when tapped, after sorting. */
export async function touchHelp(h) {
    await useScripts(h, [script({ scriptName: 'R', findRegex: '/r/g', replaceString: 'R' })]);
    h.engine.getRegexedString('r', P.AI);
    const root = panel(true);
    if (!root) return null;
    const n = h.toasts.length;
    const th = root.querySelector('#rpk_table th[data-col="runs"]');
    const title = th.title;
    th.click();
    return { hoverNone: matchMedia('(hover: none)').matches, title, toasts: h.toasts.slice(n).map(([k, m]) => `${k}: ${m}`), sorted: root.querySelector('#rpk_table th[data-col="runs"]').getAttribute('aria-sort') };
}

/**
 * A script with both "Alter Chat Display" and "Alter Outgoing Prompt" runs on display too: editing it or turning it off
 * must reach the message although ⑨ and ⑤ hold its last render.
 */
export async function bothDisplayAndPrompt(h) {
    applyProfile(h, { persist: true });
    const both = { markdownOnly: true, promptOnly: true };
    const s = script({ scriptName: 'Both', findRegex: '/a/g', replaceString: 'b', ...both });
    await useScripts(h, [s]);
    h.st.setState({ chat: [msg('a')] });
    const render = () => h.st.messageFormatting('a', 'Char', false, false, 0);
    const outs = [render(), render()];
    await useScripts(h, [{ ...s, replaceString: 'c' }]);
    outs.push(render());
    await useScripts(h, [{ ...s, disabled: true }]);
    outs.push(render());
    return outs;
}

/**
 * SillyTavern's regex editor saves a script and reloads the chat: the messages are printed before CHAT_CHANGED, and
 * SETTINGS_UPDATED comes with the settings file, a second later. An edit that keeps every length the same must show in
 * that print. Each edit: what the editor changes, and the message rendered right after.
 */
export async function editThenReload(h) {
    applyProfile(h, { persist: true });
    h.st.setState({ name1: 'Ann', name2: 'C.t', chat: [msg('[a] C.t Cat')] });
    const base = script({ scriptName: 'Edited', findRegex: '/\\[a\\]/g', replaceString: '#f00', markdownOnly: true });
    const name = script({ scriptName: 'Name', findRegex: '{{char}}', replaceString: 'N', markdownOnly: true });
    await useScripts(h, [base, name]);
    const render = () => h.st.messageFormatting(h.st.chat[0].mes, 'C.t', false, false, 0);
    const outs = { before: [render(), render()] };
    const edit = async (label, at, patch) => {
        h.extension_settings.regex[at] = { ...h.extension_settings.regex[at], ...patch }; // the editor puts a new object in its place
        await sleep(40); // the chat file is fetched
        outs[label] = render(); // printMessages()
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        render(); // the page goes on: the script info is read again before the next edit
    };
    await edit('replacement', 0, { replaceString: '#0f0' });
    await edit('placement', 0, { placement: [P.USER] });
    await edit('placement back', 0, { placement: [P.AI] });
    await edit('depth', 0, { minDepth: 5 });
    await edit('depth back', 0, { minDepth: null });
    await edit('match', 0, { replaceString: '$0$0' });
    await edit('trim', 0, { trimStrings: ['a'] });
    await edit('trim changed', 0, { trimStrings: ['['] });
    await edit('raw macros in the pattern', 1, { substituteRegex: 1 });
    await edit('escaped macros in the pattern', 1, { substituteRegex: 2 });
    return outs;
}

/** SillyTavern's macro engine unescapes \{ and \} in every replacement: the fast path must leave such a text to it. */
export async function escapedBraces(h) {
    applyProfile(h, { memo: false });
    await useScripts(h, [script({ scriptName: 'Quote', findRegex: '/"(.*?)"/g', replaceString: '<q>$1</q>' })]);
    const run = (s) => h.engine.getRegexedString(s, P.AI);
    const outs = [];
    for (let i = 0; i < 5; i++) outs.push(run(`"plain ${i}"`)); // past the checked first runs
    outs.push(run('"\\{1, 2\\}"'), run('outside \\{x\\} "in"'));
    const fast = h.commands.regexperf ? (await json(h)).totals.fastRuns : 0;
    return { outs, fast, warnings: h.warnings.filter(w => w.includes('fast path')) };
}

/**
 * Macro syntax SillyTavern evaluates in the matched text: what a lookaround captured is no part of the match itself, and
 * a {{random}} in a match rolls again on every render, ⑨ and ⑤ or not. {{user}} keeps its value: such a message is kept.
 */
export async function evaluatedMatch(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [
        script({ scriptName: 'Ahead', findRegex: '/note(?=(.*))/g', replaceString: '[$1]' }),
        script({ scriptName: 'Quote', findRegex: '/"(.*?)"/g', replaceString: '<q>$1</q>', markdownOnly: true }),
    ]);
    const dice = '{{random::1::2::3::4::5::6}}';
    h.st.setState({ name1: 'Ann', chat: [msg('first'), msg(`say "${dice}"`), msg('say "{{user}}"')] }); // SillyTavern writes the macros of message 0 into the chat
    const ahead = () => h.engine.getRegexedString('note ' + dice, P.AI);
    const render = (i) => h.st.messageFormatting(h.st.chat[i].mes, 'Char', false, false, i);
    const out = { ahead: [ahead(), ahead()], dice: [render(1), render(1)], user: [render(2), render(2)] };
    out.htmlHits = h.commands.regexperf ? (await json(h)).pipeline.htmlHits : null;
    return out;
}

/**
 * ④ incremental: two scripts with one pattern and different replacements share a wrapper, and a script with {{random}}
 * gives another result per run: neither may reuse the lines formatted before.
 */
export async function incrementalShared(h) {
    applyProfile(h, { streamingThrottle: true, streamingThrottleMs: 0, htmlMemo: false, persist: false });
    await useScripts(h, [
        script({ scriptName: 'Same', findRegex: '/x/g', replaceString: '{{match}}', markdownOnly: true }),
        script({ scriptName: 'Twice', findRegex: '/x/g', replaceString: 'xx', markdownOnly: true }),
        script({ scriptName: 'Dice', findRegex: '/\\[d\\]/g', replaceString: '{{random::1::2::3}}', markdownOnly: true }),
    ]);
    h.st.setState({ chat: [msg('')] });
    await generationStart(h);
    h.st.setState({ streamingProcessor: { messageId: 0, isFinished: false, isStopped: false } });
    const outs = [];
    let text = '';
    for (const line of ['one', 'two', 'three', 'four', 'five', 'x', 'six', 'seven [d]', 'eight', 'nine']) {
        text += line + '\n';
        h.st.chat[0].mes = text;
        outs.push(h.st.messageFormatting(text, 'Char', false, false, 0).replace(/(seven) \d/, '$1 D'));
    }
    const rows = h.commands.regexperf ? (await json(h)).rows : [];
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h, 'GENERATION_ENDED', 1);
    return { outs, incremental: Object.fromEntries(rows.map(r => [r.name, r.incrementalRuns])), warnings: h.warnings.filter(w => w.includes('incremental')) };
}

/** Scripts without an id (written into a card by another tool) cannot be told apart by it: turning one off leaves the others alone. */
export async function scriptsWithoutId(h) {
    await useScripts(h, [
        script({ id: undefined, scriptName: 'NoId A', findRegex: '/a/', replaceString: 'A' }),
        script({ id: undefined, scriptName: 'NoId B', findRegex: '/b/g', replaceString: 'B' }),
    ]);
    for (let i = 0; i < 3; i++) h.engine.getRegexedString(`a a b ${i}`, P.AI);
    const reply = await h.commands.regexperf.callback({}, 'off NoId A');
    const root = panel(true);
    root.querySelector('#rpk_lint_list li[data-rule="missing-g"] .rpk-fix')?.click();
    await sleep(30);
    return { reply, scripts: h.extension_settings.regex.map(s => [s.findRegex, s.disabled]), actions: rowOf(root, 'NoId B').querySelectorAll('.rpk-off, .rpk-edit').length };
}

/** "Add g" on a pattern typed without delimiters that looks delimited (/path/to: "to" is no flag list). */
export async function addGToPath(h) {
    const s = script({ scriptName: 'Path', findRegex: '/path/to', replaceString: 'X' });
    await useScripts(h, [s]);
    const run = (i) => h.engine.getRegexedString(`/path/to /path/to ${i}`, P.AI);
    for (let i = 0; i < 3; i++) run(i);
    const before = run(3);
    panel(true).querySelector('#rpk_lint_list li[data-rule="missing-g"] .rpk-fix')?.click();
    await sleep(30);
    return { before, saved: h.extension_settings.regex[0].findRegex, after: run(4) };
}

/** IndexedDB that stops opening: the usage under ⑤ stays at zero instead of going negative with every store. */
export async function persistUnavailable(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [script({ findRegex: '/a/g', replaceString: 'b', markdownOnly: true })]);
    h.st.setState({ chat: ['a1', 'a2', 'a3'].map(m => msg(m)) });
    await sleep(100); // the first opening, at APP_READY
    await new Promise(ok => { // a newer version asked for and given up: the extension closes its connection, the rows stay
        const req = indexedDB.open('regex_perf_kit', 2);
        req.onupgradeneeded = () => req.transaction.abort();
        req.onsuccess = req.onerror = () => ok();
    });
    indexedDB.open = () => { throw new Error('no storage'); };
    const usage = [];
    for (let i = 0; i < 3; i++) {
        h.st.messageFormatting(h.st.chat[i].mes, 'Char', false, false, i);
        await sleep(300); // past the flush
        const { persist } = (await json(h)).memo;
        usage.push([persist.dbRows, persist.dbBytes]);
    }
    delete indexedDB.open;
    return { usage, text: panel(true).querySelector('#rpk_usage').textContent };
}

/** "Reset stats" takes the cost chips off the Regex extension's list too, not only at the next regex run. */
export async function chipsAfterReset(h) {
    const s = script({ scriptName: 'Chip', findRegex: '/a/g', replaceString: 'b' });
    await useScripts(h, [s]);
    const list = document.getElementById('saved_regex_scripts');
    list.innerHTML = `<div id="${s.id}" class="regex-script-label"><span class="regex_script_name">Chip</span></div>`;
    pinLists();
    h.engine.getRegexedString('aaa', P.AI);
    await sleep(1200);
    const before = list.querySelectorAll('.rpk-chip').length;
    panel().querySelector('#rpk_reset').click();
    await sleep(700);
    const after = list.querySelectorAll('.rpk-chip').length;
    list.innerHTML = '';
    return { before, after };
}

/** A second press on the table within the release delay of the first holds the redraws again. */
export async function tableHoldTwice(h) {
    await useScripts(h, [script({ scriptName: 'A', findRegex: '/a/g', replaceString: 'A' }), script({ scriptName: 'B', findRegex: '/c/g', replaceString: 'C' })]);
    const heavy = (ch, n) => { for (let i = 0; i < n; i++) h.engine.getRegexedString(ch.repeat(3000) + n + i, P.AI); };
    heavy('a', 40);
    heavy('c', 1);
    const root = panel(true);
    const tbody = root.querySelector('#rpk_table tbody');
    const cell = tbody.querySelector('td');
    const top = () => nameIn(tbody.querySelector('tr[data-i]'));
    const point = (type) => cell.dispatchEvent(new PointerEvent(type, { bubbles: true }));
    point('pointerdown');
    point('pointerup');
    await sleep(30);
    point('pointerdown');
    await sleep(150); // the first press's release delay has passed
    heavy('c', 400);
    root.querySelector('#rpk_refresh').click();
    const held = top();
    point('pointerup');
    for (let k = 0; k < 40 && top() === held; k++) await sleep(50); // the redraw comes after the release delay, later on a busy machine
    return { held, after: top() };
}

/** "Clear saved results" drops ⑨'s copy too: else the next render is served from memory and stored in ⑤ again. */
export async function clearDropsHtml(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [script({ findRegex: '/a/g', replaceString: 'b', markdownOnly: true })]);
    let extra = ' one'; // what another extension's hook adds; its setting is not part of the key
    h.MessageFormatter.addHook((mes) => mes + extra, { stage: h.MessageFormatter.stage.AFTER_REGEX });
    h.st.setState({ chat: [msg('a')] });
    const render = () => h.st.messageFormatting('a', 'Char', false, false, 0);
    const outs = [render()];
    await settle(h);
    extra = ' two';
    outs.push(render());
    panel().querySelector('#rpk_clear_persist').click();
    await sleep(100);
    outs.push(render());
    return outs;
}

/**
 * The regex editor's Test Mode runs an unsaved copy of a script through the engine, with the saved script's pattern: it
 * must show the replacement being typed, and its result must not reach the chat. The editor's #regex_test_mode is in the
 * page as long as the editor is open.
 */
export async function editorTestMode(h) {
    applyProfile(h, { htmlMemo: false, persist: false });
    const s = script({ scriptName: 'Mood', findRegex: '/<mood>(.*?)<\\/mood>/g', replaceString: 'OLD[$1]', markdownOnly: true });
    await useScripts(h, [s]);
    h.st.setState({ chat: Array.from({ length: 6 }, (_, i) => msg(`<mood>m${i}</mood>`)) });
    const render = (text) => h.st.messageFormatting(text, 'Char', false, false, 1);
    h.st.chat.forEach(m => render(m.mes)); // past ⑥'s checked first runs
    const editor = document.createElement('div');
    editor.id = 'regex_test_mode';
    document.body.append(editor);
    const typed = { ...s, id: 'test', replaceString: 'NEW[$1]', markdownOnly: false };
    const test = (text) => h.engine.runRegexScript(typed, `<mood>${text}</mood>`);
    const tested = [test('m1'), test('y'), test('z')];
    editor.remove();
    return { tested, chat: [render('<mood>y</mood>'), render('<mood>z</mood>')], warnings: h.warnings.filter(w => w.includes('fast path')) };
}

/** A $ in a name or the persona is text: with trim strings too, it is no group reference. */
export async function dollarInPersona(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    h.st.power_user.persona_description = 'Earns $2 a day, $1 an hour';
    h.st.setState({ name1: 'A$1', chat: Array.from({ length: 6 }, (_, i) => msg(`Hi <who>Me${i}-</who>`)) });
    await useScripts(h, [script({ findRegex: '/<who>(.*?)<\\/who>/g', replaceString: '$1: {{persona}} {{user}}', trimStrings: ['-'], markdownOnly: true })]);
    return h.st.chat.map((m, i) => {
        try {
            return h.st.messageFormatting(m.mes, 'Char', false, false, i);
        } catch (e) {
            return 'THROW ' + e.message;
        }
    });
}

/** A rename that makes a RAW {{user}} pattern equal to another script's pattern: each script keeps its own replacement. */
export async function renameOntoPattern(h) {
    applyProfile(h, { persist: true });
    h.st.setState({ name1: 'User', chat: [msg('first'), msg('Minsu and User')] });
    await useScripts(h, [
        script({ scriptName: 'Fixed', findRegex: '/Minsu/g', replaceString: '[A]$0', placement: [P.USER], markdownOnly: true }),
        script({ scriptName: 'Name', findRegex: '/{{user}}/g', replaceString: '<B>$0</B>', substituteRegex: 1, markdownOnly: true }),
    ]);
    const render = (isUser) => h.st.messageFormatting('Minsu and User', isUser ? 'User' : 'Char', false, isUser, 1);
    const outs = [render(false), render(true)];
    h.st.setState({ name1: 'Minsu' });
    outs.push(render(false), render(true));
    await h.eventSource.emit(h.event_types.SETTINGS_UPDATED);
    outs.push(render(false), render(true));
    h.st.setState({ name1: 'User' });
    outs.push(render(false), render(true));
    return outs;
}

/** $2 without groups makes SillyTavern insert the whole message, whose macros it then evaluates: such a result is not kept. */
export async function strayGroupRef(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [
        script({ scriptName: 'Save', findRegex: '/foo/g', replaceString: '[$2]' }),
        script({ scriptName: 'Show', findRegex: '/bar/g', replaceString: '[$2]', markdownOnly: true }),
    ]);
    h.st.setState({ name1: 'User', chat: [msg('first'), msg('bar {{random::1::2::3}}')] });
    const save = () => h.engine.getRegexedString('foo {{user}}', P.AI);
    const outs = [save()];
    h.st.setState({ name1: 'Alice' });
    outs.push(save());
    const show = () => h.st.messageFormatting(h.st.chat[1].mes, 'Char', false, false, 1);
    const shown = [show(), show()];
    return { outs, rolls: shown[0] !== shown[1] };
}

/** ④ rests the display scripts of the streamed message only: a bias line (message id -1) and /regex run theirs. */
export async function streamOtherRuns(h) {
    const s = script({ findRegex: '/a/g', replaceString: 'A', markdownOnly: true });
    await useScripts(h, [s]);
    h.st.setState({ chat: [msg('a'), msg('a')] });
    await generationStart(h);
    h.st.setState({ streamingProcessor: { messageId: 1, isFinished: false, isStopped: false } });
    const out = {
        streamed: h.st.messageFormatting('a', 'Char', false, false, 1),
        bias: h.st.messageFormatting('a', '', false, false, -1, {}, false),
        command: h.engine.runRegexScript(s, 'a'),
    };
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h, 'GENERATION_ENDED', 2);
    return out;
}

/** "Reset stats" while a measurement runs: the stats stay reset when it ends. */
export async function resetDuringMeasure(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    await useScripts(h, [script({ scriptName: 'R', findRegex: '/r/g', replaceString: '{{slow}}' })]);
    h.st.setState({ chat: Array.from({ length: 40 }, () => msg('r')) });
    h.extension_settings.regex[0].markdownOnly = true;
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    for (let i = 1; i < 21; i++) h.st.messageFormatting('r', 'Char', false, false, i);
    const runs = async () => (await json(h)).totals.calls;
    const before = await runs();
    Object.defineProperty(globalThis, 'scheduler', { value: undefined, configurable: true }); // its yield() would hold our timer back (see measureAsync)
    try {
        const measuring = h.commands.regexperf.callback({}, 'measure');
        await sleep(30);
        await h.commands.regexperf.callback({}, 'reset');
        const said = await measuring;
        return { before, after: await runs(), measured: /ms/.test(said) };
    } finally {
        delete globalThis.scheduler;
    }
}

/** The lint's "missing g" looks at the whole text: ^ does not match again after the first match. */
export async function lintAnchored(h) {
    await useScripts(h, [
        script({ scriptName: 'Start', findRegex: '/^\\S+ /', replaceString: '' }),
        script({ scriptName: 'Twice', findRegex: '/\\d/', replaceString: '#' }),
        script({ scriptName: 'After', findRegex: '/(?<=x)y/', replaceString: 'Y' }),
        script({ scriptName: 'Think', findRegex: '/<think(?:ing)?>[\\s\\S]*?<\\/think(?:ing)?>/i', replaceString: '' }),
        script({ scriptName: 'Note', findRegex: '/<note>[\\s\\S]*?<\\/note>\\s*/', replaceString: '' }),
        script({ scriptName: 'Image', findRegex: '/\\[IMG:\\s*([^\\]]+)\\]/', replaceString: '' }),
    ]);
    for (let i = 0; i < 4; i++) h.engine.getRegexedString(`one two 1${i} xy xy <think>a</think> <think>b</think> <note>c</note> <note>d</note> [IMG: e] [IMG: f]`, P.AI);
    const { lint } = await json(h);
    return lint.filter(l => l.rule === 'missing-g').map(l => l.script).sort();
}

/** A script ⑦ has skipped every time has a row with its fuse mark. */
export async function fusedOnly(h) {
    applyProfile(h, { fuse: true, fuseLen: 1000 });
    await useScripts(h, [script({ scriptName: 'Risky', findRegex: '/(x+)+y/g', replaceString: '' })]);
    h.engine.getRegexedString('x '.repeat(1000) + 'y', P.AI);
    const row = rowOf(panel(true), 'Risky');
    return row ? [...row.querySelectorAll('.rpk-badge')].map(b => b.textContent) : null;
}

/**
 * {{persona}} is the persona's description with its own macros evaluated: one that holds {{random}} changes on every
 * match, so no cache keeps it; a plain description (or one with a name in it) is cached as before, also after a switch.
 */
export async function personaMacro(h) {
    applyProfile(h, { persist: true });
    const { power_user } = h.st;
    power_user.persona_description = '{{user}} the calm';
    await useScripts(h, [script({ scriptName: 'Me', findRegex: '/me/g', replaceString: '<{{persona}}>', markdownOnly: true })]);
    h.st.setState({ name1: 'Ann', chat: [msg('first'), msg('me and me')] }); // SillyTavern writes the macros of message 0 into the chat
    const render = () => h.st.messageFormatting(h.st.chat[1].mes, 'Char', false, false, 1);
    const out = { calm: [render(), render()] };
    const hits = async () => (await json(h))?.pipeline.htmlHits ?? null;
    out.calmHits = await hits();
    power_user.persona_description = 'rolled {{random::1::2::3::4::5}}';
    out.rolled = [render(), render(), render()];
    out.rolledHits = await hits();
    power_user.persona_description = '{{user}} the calm';
    out.calmAgain = [render()];
    power_user.persona_description = '';
    return out;
}

/**
 * ④ compromise mode with a display and a prompt script sharing a pattern (one wrapper for both): the lines already
 * formatted are not formatted again in the renders between two intervals. With ④ alone such a script rests as well.
 */
export async function streamSharedPrompt(h, { throttle }) {
    applyProfile(h, { streamingThrottle: throttle, streamingThrottleMs: 5000, htmlMemo: false, persist: false });
    await useScripts(h, [
        script({ scriptName: 'Display', findRegex: '/x/g', replaceString: 'xy', markdownOnly: true }),
        script({ scriptName: 'Prompt', findRegex: '/x/g', replaceString: 'xy', promptOnly: true }),
    ]);
    h.st.setState({ chat: [msg('')] });
    await generationStart(h);
    h.st.setState({ streamingProcessor: { messageId: 0, isFinished: false, isStopped: false } });
    const outs = [];
    for (const text of ['ax\nb', 'ax\nbx', 'ax\nbx\nc']) {
        h.st.chat[0].mes = text;
        outs.push(h.st.messageFormatting(text, 'Char', false, false, 0));
    }
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h, 'GENERATION_ENDED', 1);
    return outs;
}

/**
 * ④ compromise mode at its shortest interval: every tick formats the finished lines, none is skipped, and the line
 * being written stays raw. A stream that ends in an error gets its one more render all the same. ③ keeps none of the
 * growing prefixes (no later render has them), so what it holds of the other messages stays.
 */
export async function streamEveryTick(h) {
    applyProfile(h, { streamingThrottle: true, streamingThrottleMs: 0, htmlMemo: false, persist: false });
    await useScripts(h, [script({ scriptName: 'Block', findRegex: '/<s>[\\s\\S]*?<\\/s>|x/g', replaceString: 'X', markdownOnly: true })]);
    h.st.setState({ chat: [msg('x before'), msg('')] });
    h.st.messageFormatting('x before', 'Char', false, false, 0);
    const entries = async () => (await json(h))?.memo.entries ?? null;
    const before = await entries();
    const sp = { messageId: 1, isFinished: false, isStopped: false };
    await generationStart(h);
    h.st.setState({ streamingProcessor: sp });
    const live = [];
    let text = '';
    for (let i = 0; i < 5; i++) {
        text += `line ${i} x\n`;
        h.st.chat[1].mes = text + 'x last';
        live.push(h.st.messageFormatting(text + 'x last', 'Char', false, false, 1));
    }
    const after = await entries();
    sp.isStopped = true; // an error: no final render
    h.st.setState({ streamingProcessor: null });
    const renders = h.st.counters.updateMessageBlock;
    await generationEnd(h, 'GENERATION_ENDED', 2);
    await sleep(30);
    return { last: live.at(-1), stored: after === null ? null : after - before, rerenders: h.st.counters.updateMessageBlock - renders };
}

/** ⚡ jumps to the spike's message in the chat it happened in only: the same number in another chat is another message. */
export async function spikeOtherChat(h) {
    applyProfile(h, { htmlMemo: false, persist: false, memo: false });
    await useScripts(h, [script({ scriptName: 'Slow macro', findRegex: '/@/g', replaceString: '{{slow}}', markdownOnly: true })]);
    const dom = document.getElementById('chat');
    const open = async (chatId, chat) => {
        h.st.setState({ chatId, chat });
        dom.innerHTML = chat.map((m, i) => `<div class="mes" mesid="${i}"></div>`).join('');
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    };
    const first = [msg('hi'), msg('@'.repeat(30))];
    await open('first', first);
    h.st.messageFormatting(first[1].mes, 'Char', false, false, 1);
    const scrollIntoView = Element.prototype.scrollIntoView;
    let scrolled = 0;
    Element.prototype.scrollIntoView = () => { scrolled++; };
    const state = async () => {
        const badge = panel(true).querySelector('.rpk-spike');
        const n = scrolled;
        badge.click();
        const text = await report(h);
        return { jumps: scrolled - n, title: badge.title.includes('#1'), report: /characters, starting .*\(#1\)/.test(text), json: (await json(h)).rows[0].spike };
    };
    try {
        const out = { here: await state() };
        await open('second', [msg('other'), msg('other message 1')]);
        out.elsewhere = await state();
        await open('first', first);
        out.back = await state();
        return out;
    } finally {
        Element.prototype.scrollIntoView = scrollIntoView;
        dom.innerHTML = '';
    }
}

/**
 * The lint on patterns where a fix would change more than it says: an escaped backslash before \n is no double escape,
 * and scripts that write the same pattern differently (one through a macro) get no common fix.
 */
export async function lintKeepsPatterns(h) {
    h.st.setState({ name1: 'Ann' });
    await useScripts(h, [
        script({ scriptName: 'Backslash then newline', findRegex: '/a\\\\\\n/g', replaceString: 'b' }), // a, a backslash, a newline
        script({ scriptName: 'JSON copy', findRegex: '/c\\\\nd\\\\s/g', replaceString: 'e' }),
        script({ scriptName: 'Name', findRegex: '{{user}}', replaceString: 'N', substituteRegex: 1, markdownOnly: true }),
        script({ scriptName: 'Same, typed', findRegex: 'Ann', replaceString: 'M$3', markdownOnly: true }),
    ]);
    for (let i = 0; i < 4; i++) h.engine.getRegexedString(`${i} Ann and Ann`, P.AI, { isMarkdown: true });
    for (let i = 0; i < 20; i++) h.engine.getRegexedString(`a\\ and c\nd ${i}`, P.AI); // neither pattern finds what it is written for
    const lint = (await json(h)).lint.map(({ script: name, rule, fixable }) => ({ name, rule, fixable }));
    const root = panel(true);
    root.querySelector('li[data-script="JSON copy"] .rpk-fix').click();
    await sleep(50);
    return { lint, fixed: h.extension_settings.regex[1].findRegex };
}

/**
 * A script turned off from the panel: as after SillyTavern's own switch, the chat is printed again, so the messages on
 * screen lose its formatting; not for a script that shows nowhere in the chat, nor while a reply is under way.
 */
export async function offPrintsChat(h) {
    const names = ['Shown', 'Prompt', 'Shown during a reply'];
    await useScripts(h, names.map((scriptName, k) => script({ scriptName, findRegex: `/w${k}/g`, replaceString: 'W', [k === 1 ? 'promptOnly' : 'markdownOnly']: true })));
    h.st.setState({ chat: [msg('w0 w1 w2')] });
    h.engine.getRegexedString('w0 w1 w2', P.AI, { isMarkdown: true });
    h.engine.getRegexedString('w0 w1 w2', P.AI, { isPrompt: true });
    const printed = {};
    for (const name of names) {
        if (name === names[2]) document.body.dataset.generating = 'true';
        const before = h.st.counters.reloadChat;
        rowOf(panel(true), name).querySelector('.rpk-off').click();
        await sleep(30);
        printed[name] = h.st.counters.reloadChat - before;
    }
    delete document.body.dataset.generating;
    return { printed, disabled: h.extension_settings.regex.map(s => s.disabled) };
}

/**
 * /regex runs a card's script that is not allowed, with a pattern a global script has too: each gives its own result, the
 * command before the message was shown or after.
 */
export async function slashNotAllowed(h, { first }) {
    applyProfile(h, { htmlMemo: false, persist: false });
    const find = '/<mood>(.*?)<\\/mood>/g';
    const card = script({ scriptName: 'Mood (card)', findRegex: find, replaceString: 'CARD[$1]', markdownOnly: true });
    h.st.setState({ this_chid: 0, characters: [{ avatar: 'a.png', name: 'Char', data: { extensions: { regex_scripts: [card] } } }] });
    h.extension_settings.character_allowed_regex = [];
    await useScripts(h, [script({ scriptName: 'Mood (mine)', findRegex: find, replaceString: 'MINE[$1]', markdownOnly: true })]);
    h.st.setState({ chat: Array.from({ length: 5 }, (_, i) => msg(`<mood>m${i}</mood>`)) });
    const show = () => h.st.chat.map((m, i) => h.st.messageFormatting(m.mes, 'Char', false, false, i));
    const slash = () => h.engine.runRegexScript(card, h.st.chat[0].mes); // what /regex name="Mood (card)" does
    const out = first ? { slash: slash(), chat: show() } : { chat: show(), slash: slash() };
    return { ...out, again: [slash(), show()[0]] };
}

/** SillyTavern's macro engine switched while the page is open: only the newer one unescapes \{ and \}. */
export async function macroEngineSwitch(h) {
    h.st.setState({ name1: 'Ann', chat: [msg('first'), msg('The set [A = \\{1, 2\\}] is finite')] });
    await useScripts(h, [script({ scriptName: 'Math', findRegex: '/\\[(.*?)\\]/g', replaceString: '<i>$1</i>', markdownOnly: true })]);
    const out = [];
    for (const on of [true, false, true]) {
        h.st.power_user.experimental_macro_engine = on;
        await sleep(0);
        out.push(h.st.messageFormatting(h.st.chat[1].mes, 'Char', false, false, 1));
    }
    delete h.st.power_user.experimental_macro_engine;
    return out;
}

/**
 * A reply that streams past the "Alter Chat" scripts (cleanUpMessage() on the whole text so far): ③ keeps its last state,
 * not every state, so the prompt scripts' results for the rest of the chat are still there for the next prompt.
 */
export async function memoStream(h) {
    applyProfile(h, { memoMaxEntries: 400 });
    await useScripts(h, [
        script({ scriptName: 'Save', findRegex: '/[“”]/g', replaceString: '"' }),
        script({ scriptName: 'Prompt', findRegex: '/\\*(.+?)\\*/g', replaceString: '$1', promptOnly: true }),
    ]);
    h.st.setState({ chat: Array.from({ length: 100 }, (_, i) => msg(`Message ${i}. *She nods* and walks on.`)) });
    const { chat } = h.st;
    const promptRuns = () => Object.entries(executionsBySource(() => chat.forEach((m, i) => h.engine.getRegexedString(m.mes, P.AI, { isPrompt: true, depth: chat.length - i - 1 }))))
        .filter(([src]) => src.startsWith('\\*')).reduce((a, [, n]) => a + n, 0);
    const entries = async () => (await json(h)).memo.entries;
    const out = { first: promptRuns(), second: promptRuns() };
    const before = await entries();
    const full = 'The “rain” had stopped, and the lamps were lit one after another. '.repeat(10);
    const texts = [];
    for (let n = 1; n <= full.length; n++) texts.push(h.engine.getRegexedString(full.slice(0, n), P.AI));
    out.kept = await entries() - before;
    out.third = promptRuns();
    out.right = texts.every((text, i) => text === full.slice(0, i + 1).replace(/[“”]/g, '"'));
    return out;
}

/** The "Matched" column costs no second run of the pattern, and counts what matched without changing anything. */
export async function matchedOnce(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    await useScripts(h, [script({ scriptName: 'Same', findRegex: '/(a)(?=\\d)/g', replaceString: '$1' })]);
    const texts = Array.from({ length: 60 }, (_, i) => (i % 3 ? `a then ${i}` : `a${i}`));
    for (let i = 0; i < 20; i++) h.engine.getRegexedString(`a${i}`, P.AI); // past ⑥'s checked runs
    await h.commands.regexperf.callback({}, 'reset');
    const { test } = RegExp.prototype;
    let tests = 0;
    RegExp.prototype.test = function (...args) { if (this.source === '(a)(?=\\d)') tests++; return test.apply(this, args); };
    try { texts.forEach(text => h.engine.getRegexedString(text, P.AI)); } finally { RegExp.prototype.test = test; }
    const row = (await json(h)).rows.find(r => r.name === 'Same');
    return { tests, runs: row.runs, matched: row.matched, changed: row.changed };
}

/** Order conflicts: none when the earlier script matched the block as a whole, and none is left once the order is swapped. */
export async function conflictOrder(h) {
    const card = script({ scriptName: 'Card', findRegex: '/<status>([\\s\\S]*?)<\\/status>/g', replaceString: '<div>$1</div>' });
    const strip = script({ scriptName: 'Strip', findRegex: '/<\\/?status>/g', replaceString: '' });
    const run = () => { for (let i = 0; i < 5; i++) h.engine.getRegexedString(`${i} <status>HP ${i}</status>\n<thinking>${i}</thinking>\n`, P.AI); };
    const said = async () => (await json(h)).orderConflicts.map(c => `${c.earlier} > ${c.later}`);
    const out = {};
    await useScripts(h, [card, strip]);
    run();
    out.cardFirst = await said();
    await useScripts(h, [strip, card]);
    run();
    out.stripFirst = await said();
    await useScripts(h, [card, strip]);
    run();
    out.swapped = await said();
    out.wide = [];
    for (const findRegex of ['/<status>\\s*([\\s\\S]*?)\\s*<\\/status>/g', '/<status>\\s*([\\s\\S]*?)\\s*<\\/status>/', '/<status>[\\s\\S]*?<\\/status>\\s*/g', '/<status>HP(.*?)\\s*(.*?)<\\/status>/g']) {
        await useScripts(h, [{ ...card, findRegex }, strip]);
        run();
        out.wide.push(...await said());
    }
    await useScripts(h, [
        script({ scriptName: 'Think', findRegex: '/<think(?:ing)?>[\\s\\S]*?<\\/think(?:ing)?>\\s*/gi', replaceString: '' }),
        script({ scriptName: 'Strip', findRegex: '/<\\/?think(?:ing)?>/gi', replaceString: '' }),
    ]);
    run();
    out.wide.push(...await said());
    await useScripts(h, [
        script({ scriptName: 'Hide card', findRegex: '/<status>[\\s\\S]*?<\\/status>/g', replaceString: '' }),
        script({ scriptName: 'Image', findRegex: '/\\[IMG:\\s*([^\\]]+)\\]/', replaceString: '<img src="$1">' }),
        script({ scriptName: 'Size', findRegex: '/<img[^>]*src="([^"]*)"[^>]*>/g', replaceString: '$1' }),
    ]);
    for (let i = 0; i < 5; i++) h.engine.getRegexedString(`${i} <status>[IMG: cat.png] <img class="x" src="a.png"></status> She smiles.`, P.AI);
    out.wide.push(...await said());
    return out;
}

const slowScript = () => script({ scriptName: 'Slow macro', findRegex: '/@/g', replaceString: '{{slow}}', markdownOnly: true });

/** "Measure on this chat": it turns no script off for ⑧, and keeps nothing when the chat changed under it (a message more, the chat opened again). */
export async function measureLeavesNothing(h) {
    Object.defineProperty(globalThis, 'scheduler', { value: undefined, configurable: true }); // pauses on a timer, so the changes below get their turn
    applyProfile(h, { persist: false, htmlMemo: false, breaker: true, breakerMs: 20, breakerCount: 2 });
    await useScripts(h, [slowScript()]);
    const chat = Array.from({ length: 4 }, (_, i) => msg(`${i} ` + '@'.repeat(15)));
    h.st.setState({ chat });
    const measure = () => h.commands.regexperf.callback({}, 'measure');
    const out = { plain: (await measure()).split(':')[0], toasts: h.toasts.length };
    out.tripped = (await json(h)).rows.some(r => r.tripped);
    let running = measure();
    await sleep(30);
    chat.push(msg('@'));
    out.grown = await running;
    running = measure();
    await sleep(30);
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    out.reopened = await running;
    return out;
}

/** The time a chat took to open: from the moment SillyTavern is about to print it, whatever was rendered just before. */
export async function openingTime(h) {
    applyProfile(h, { persist: false, htmlMemo: false });
    await useScripts(h, [slowScript()]);
    const open = async (id) => {
        h.st.setState({ chatId: id, chat: Array.from({ length: 5 }, (_, i) => msg(`${i} @@@@@`)) }); // 50 ms
        await beforePrint(h);
        const t0 = performance.now();
        h.st.chat.forEach((m, i) => { h.st.messageFormatting(m.mes, 'Char', false, false, i); });
        const took = performance.now() - t0;
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        return (await json(h)).pipeline.loadMs - took;
    };
    const over = [];
    for (const id of ['a', 'b', 'c']) over.push(await open(id));
    return over.every(ms => ms < 100) ? 'its own time only' : over;
}


/** ⑤'s usage stays the sum of the rows when the open chat is deleted and one stored earlier takes its place. */
export async function persistUsage(h) {
    await useScripts(h, [bold()]);
    const open = async (id) => {
        h.st.setState({ chatId: id, chat: Array.from({ length: 20 }, (_, i) => msg(`${id} ${i} **b**`)) });
        h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, 'Char', false, false, i));
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    };
    const usage = async () => {
        await settle(h);
        const { dbRows, dbBytes } = (await json(h)).memo.persist;
        const rows = await idbRows(h, { all: true });
        return { shown: [dbRows, dbBytes], stored: [rows.length, rows.reduce((sum, r) => sum + r.n, 0)], doomed: rows.filter(r => r.chat.endsWith(':' + doomed)).length };
    };
    const [doomed, next] = ['doomed-' + h.st.chatId, 'next-' + h.st.chatId];
    await open(next);
    await settle(h);
    await open(doomed);
    const out = { before: await usage() };
    const html = panel().querySelector('#rpk_htmlMemo');
    html.click(); // ⑨ emptied, as after a page load
    html.click();
    await open(next);
    await h.eventSource.emit(h.event_types.CHAT_DELETED, doomed);
    await settle(h);
    await sleep(300);
    out.after = await usage();
    return out;
}

/** ⑤ off: a chat's rows are neither read nor kept, "Clear saved results" still deletes them, and on again it reads them. */
export async function persistOff(h) {
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('a **b**'), msg('c **d**')] });
    const render = () => h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, 'Char', false, false, i));
    render();
    await settle(h);
    const { getAll } = IDBIndex.prototype;
    let reads = 0;
    IDBIndex.prototype.getAll = function (...args) { reads++; return getAll.apply(this, args); };
    try {
        const box = panel().querySelector('#rpk_persist');
        const reopen = async () => {
            const { chatId } = h.st;
            for (const id of ['else', chatId]) { h.st.setState({ chatId: id }); await h.eventSource.emit(h.event_types.CHAT_CHANGED); }
            await sleep(100);
        };
        box.click();
        await reopen();
        const out = { reads, kept: (await json(h)).memo.persist.entries, usage: panel(true).querySelector('#rpk_usage').textContent.includes('⑤') };
        box.click();
        await settle(h);
        out.on = { reads, kept: (await json(h)).memo.persist.entries };
        box.click();
        panel().querySelector('#rpk_clear_persist').click();
        for (let i = 0; i < 100 && !h.toasts.some(([, text]) => /persistent|saved/i.test(text)); i++) await sleep(10);
        out.left = (await idbRows(h)).length;
        return out;
    } finally { IDBIndex.prototype.getAll = getAll; }
}

/** A text ⑤ stored while ⑨ was off: with ⑨ on again its first render makes HTML once, kept by both. */
export async function persistTextToHtml(h) {
    h.st.setConverter('para');
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('a **b**\n\nsecond paragraph')] });
    const render = () => h.st.messageFormatting(h.st.chat[0].mes, 'Char', false, false, 0);
    const box = panel().querySelector('#rpk_htmlMemo');
    box.click();
    const plain = render();
    await settle(h);
    const stored = async () => (await idbRows(h)).map(r => ('h' in r ? 'html' : 'text')).join();
    const out = { off: await stored() };
    box.click();
    out.same = [render(), render()].every(html => html === plain);
    out.hits = (await json(h)).pipeline.htmlHits;
    await settle(h);
    out.on = await stored();
    return out;
}

/** Without the hooks ⑤ cannot work: opening a chat does not create its database. */
export async function persistNoHooks(h) {
    await new Promise(ok => { const req = indexedDB.deleteDatabase('regex_perf_kit'); req.onsuccess = req.onerror = req.onblocked = ok; });
    await useScripts(h, [bold()]);
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    await sleep(300);
    return { hooks: !!SillyTavern.getContext().messageFormatter, databases: (await indexedDB.databases()).map(d => d.name).filter(n => n === 'regex_perf_kit') };
}

/** The panel's advice is about the scripts in use: none for one turned off, whose row stays, dimmed, without the off button. */
export async function adviceInUse(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    await useScripts(h, [script({ scriptName: 'Never', findRegex: '/[A-Z]{9}/g', replaceString: '-' })]);
    for (let i = 0; i < 25; i++) h.engine.getRegexedString(`some lowercase text ${i}`, P.AI);
    const advice = () => [...panel(true).querySelectorAll('#rpk_summary p')].map(p => p.textContent).filter(text => /Slowest|Never matched/.test(text)).length;
    const row = () => {
        const tr = rowOf(panel(true), 'Never');
        return { past: tr.classList.contains('rpk-past'), off: !!tr.querySelector('.rpk-off') };
    };
    const out = { before: [advice(), row()] };
    rowOf(panel(true), 'Never').querySelector('.rpk-off').click();
    await sleep(30);
    out.after = [advice(), row()];
    return out;
}

/** What the stored results say of a script: it matched, though not since the stats began; the time saved counts their runs. */
export async function storedRuns(h) {
    applyProfile(h, { memo: true, prefilter: false, persist: false });
    h.st.setConverter('para');
    await useScripts(h, [script({ scriptName: 'Codes', findRegex: '/[A-Z]{3}\\d/g', replaceString: '<b>$&</b>', markdownOnly: true })]);
    h.st.setState({ chat: Array.from({ length: 40 }, (_, i) => msg(i < 10 ? `code ABC${i}` : `nothing ${i}`)) });
    const render = (from, to) => h.st.chat.slice(from, to).forEach((m, i) => h.st.messageFormatting(m.mes, 'Char', false, false, from + i));
    render(0, 10);
    await h.commands.regexperf.callback({}, 'reset');
    render(0, 10); // from ⑨
    render(10, 40);
    const j = await json(h);
    const row = j.rows[0];
    return { runs: row.runs, matched: row.matched, warnings: row.warnings, candidates: j.candidatesToDisable, bypass: j.totals.bypass, saved: j.totals.savedMs > 0, hits: [j.pipeline.htmlHits, j.pipeline.savedHits] };
}

/** ⑧: "Reset stats" leaves a script it turned off as it is, its row stays with ① off, and Undo prints the chat again. */
export async function breakerState(h) {
    applyProfile(h, { profiler: false, breaker: true, breakerMs: 10, breakerCount: 1, persist: false, htmlMemo: false });
    await useScripts(h, [slowScript()]);
    h.st.setState({ chat: [msg('@'.repeat(10))] });
    const render = () => h.st.messageFormatting(h.st.chat[0].mes, 'Char', false, false, 0);
    const marks = () => [...rowOf(panel(true), 'Slow macro')?.querySelectorAll('.rpk-badge') ?? []].map(b => b.textContent);
    render();
    const out = { tripped: marks() };
    await h.commands.regexperf.callback({}, 'reset');
    out.afterReset = marks();
    out.skipped = render().includes('@');
    const link = document.createElement('link');
    Object.assign(link, { rel: 'stylesheet', href: `/scripts/extensions/third-party/${h.variant}/style.css` });
    document.head.append(link);
    await new Promise(ok => { link.onload = link.onerror = ok; });
    const toast = document.createElement('div');
    toast.id = 'toast-container';
    toast.innerHTML = h.toasts.findLast(([, m]) => m.includes('rpk-undo'))[1];
    document.body.append(toast);
    const undo = toast.querySelector('.rpk-undo');
    out.control = [undo.tabIndex, getComputedStyle(undo).textDecorationLine, getComputedStyle(undo).cursor];
    undo.click();
    await sleep(20);
    toast.remove();
    out.undone = { marks: marks(), printed: h.st.counters.reloadChat };
    return out;
}

/** The keyboard's place in the table outlives its redraws; a script switched off elsewhere shows without a run in between. */
export async function panelFollows(h) {
    await useScripts(h, [script({ scriptName: 'One', findRegex: '/a/g', replaceString: 'b' }), script({ scriptName: 'Two', findRegex: '/c/g', replaceString: 'd' })]);
    h.engine.getRegexedString('a c', P.AI);
    const root = panel(true);
    const at = () => document.activeElement.closest('[data-col]')?.dataset.col ?? `${nameIn(document.activeElement.closest('tr'))} ${document.activeElement.classList[0]}`;
    root.querySelector('th[data-col="runs"]').focus();
    document.activeElement.click();
    const out = { title: at() };
    rowOf(root, 'Two').querySelector('.rpk-off').focus();
    root.querySelector('#rpk_refresh').click();
    out.icon = at();
    const active = () => /^\d+ of \d+/.exec(root.querySelector('#rpk_summary').textContent)[0];
    out.before = active();
    h.extension_settings.regex[0].disabled = true;
    await until(() => active() !== out.before);
    out.after = active();
    return out;
}

/** A lint fix applies to the script as it is now, not as it was when the list was drawn. */
export async function staleFix(h) {
    await useScripts(h, [script({ scriptName: 'NoG', findRegex: '/a/', replaceString: 'b' })]);
    const button = () => panel().querySelector('#rpk_lint_list li[data-rule="missing-g"] .rpk-fix');
    for (let i = 0; i < 3; i++) h.engine.getRegexedString(`a a ${i}`, P.AI);
    panel(true);
    const old = button();
    h.extension_settings.regex[0].findRegex = '/a+c/';
    await sleep(0);
    old.click();
    await sleep(50);
    return { saved: h.extension_settings.regex[0].findRegex, listed: !!button() };
}

/** The heads paragraphCut() cuts a text into while it streams, line by line. */
export async function paragraphCuts(h, texts) {
    const { paragraphCut } = await extension();
    return texts.map(full => {
        const heads = new Set();
        for (let n = full.indexOf('\n'); n >= 0; n = full.indexOf('\n', n + 1)) {
            const cut = paragraphCut(full.slice(0, n));
            if (cut) heads.add(full.slice(0, cut.headEnd));
        }
        return [...heads];
    });
}

/** A SillyTavern whose regex engine cannot be patched: the panel says so, and its controls and the report still work. */
export async function unsupported(h) {
    h.st.setState({ chat: [msg('a')] });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    const root = panel(true);
    root.querySelector('#rpk_persist').click();
    root.querySelector('#rpk_persist').click();
    const text = await report(h);
    return {
        head: root.querySelector('#rpk_head_status').textContent,
        summary: /Could not patch/.test(root.querySelector('#rpk_summary').textContent),
        rows: (await json(h)).rows.length, report: text.startsWith('Regex Perf Kit report'),
        off: await h.commands.regexperf.callback({}, 'off Anything'),
    };
}

/** The Regex list in a narrow drawer: the cost chip gets shorter before the script's name does, and its tooltip has all of it. */
export async function narrowChips(h, { width }) {
    const style = document.createElement('style');
    style.textContent = '.row { display: flex; } .flex1 { flex: 1; } .regex_script_name { overflow: hidden; white-space: nowrap; }'; // SillyTavern's
    const link = document.createElement('link');
    Object.assign(link, { rel: 'stylesheet', href: `/scripts/extensions/third-party/${h.variant}/style.css` });
    document.head.append(style, link);
    await new Promise(ok => { link.onload = link.onerror = ok; });
    await useScripts(h, [script({ scriptName: 'A script with a long name', findRegex: '/@/g', replaceString: '{{slow}}' })]);
    h.engine.getRegexedString('@@@', P.AI);
    const list = document.getElementById('saved_regex_scripts');
    list.innerHTML = `<div id="${h.extension_settings.regex[0].id}" class="row regex-script-label" style="width: ${width}px"><div class="regex_script_name flex1">A script with a long name</div></div>`;
    pinLists();
    await until(() => list.querySelector('.rpk-chip'));
    const name = list.querySelector('.regex_script_name');
    const chip = list.querySelector('.rpk-chip');
    return { nameCut: name.scrollWidth > name.clientWidth, chipCut: chip.scrollWidth > chip.clientWidth, title: chip.title.split('\n')[0] === chip.textContent };
}

// ---- 0.7.0 ----

/** ⑤ and SillyTavern's renames: what a chat, a group chat and a character stored under the old name goes; another character's chat of the same name stays. */
export async function persistRenamed(h) {
    await useScripts(h, [bold()]);
    const base = h.st.chatId;
    const characters = ['a', 'b', 'c'].map(x => ({ avatar: `${x}-${base}.png`, name: 'Char' }));
    const open = async (state) => {
        h.st.setState({ characters, groupId: undefined, chat: [msg('one **a**'), msg('two **b**')], ...state });
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, 'Char', false, false, i));
        await settle(h);
    };
    await open({ this_chid: 0, chatId: 'talk-' + base });
    await open({ this_chid: 1, chatId: 'talk-' + base });
    await open({ this_chid: 2, chatId: 'other-' + base });
    await open({ groupId: 'g-' + base, chatId: 'group-' + base });
    await open({ this_chid: 1, chatId: 'last-' + base });
    const counts = async () => {
        const rows = await idbRows(h, { all: true });
        const of = (key) => rows.filter(r => r.chat === key).length;
        return { a: of(`c:a-${base}.png:talk-${base}`), b: of(`c:b-${base}.png:talk-${base}`), c: of(`c:c-${base}.png:other-${base}`), group: of(`g:g-${base}:group-${base}`) };
    };
    const before = await counts();
    const { CHAT_RENAMED, CHARACTER_RENAMED } = h.event_types;
    await h.eventSource.emit(CHAT_RENAMED, { avatarId: `a-${base}.png`, groupId: null, oldFileName: `talk-${base}.jsonl`, newFileName: 'new.jsonl' });
    await h.eventSource.emit(CHAT_RENAMED, { avatarId: `b-${base}.png`, groupId: null, oldFileName: `talk-${base}.jsonl`, newFileName: `talk-${base}.jsonl` }); // the same name: nothing to drop
    await h.eventSource.emit(CHAT_RENAMED, { avatarId: undefined, groupId: 'g-' + base, oldFileName: `group-${base}.jsonl`, newFileName: 'new.jsonl' });
    await h.eventSource.emit(CHARACTER_RENAMED, `c-${base}.png`, `d-${base}.png`);
    return { before, after: await counts() };
}

/** ⑤ in a browser out of storage: the writes fail with QuotaExceededError. The usage stays the sum of what is stored. */
export async function persistQuota(h) {
    await useScripts(h, [bold()]);
    const render = async (id, n) => {
        h.st.setState({ chatId: id + '-' + h.st.chatId, chat: Array.from({ length: n }, (_, i) => msg(`${id} ${i} **b**`)) });
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, 'Char', false, false, i));
        await settle(h);
        await sleep(50);
        const { dbRows, dbBytes, available } = (await json(h)).memo.persist;
        const rows = await idbRows(h, { all: true });
        return { shown: [dbRows, dbBytes], stored: [rows.length, rows.reduce((sum, r) => sum + r.n, 0)], available };
    };
    const { put } = IDBObjectStore.prototype;
    const out = { before: await render('a', 20) };
    IDBObjectStore.prototype.put = () => { throw new DOMException('full', 'QuotaExceededError'); };
    try {
        out.full = await render('b', 10);
        for (let i = 0; i < 30 && out.empty?.available !== false; i++) out.empty = await render('c' + i, 2);
    } finally {
        IDBObjectStore.prototype.put = put;
    }
    return out;
}

/** SillyTavern's "clean" hook: the function manifest.json names deletes the database and the settings, and nothing is stored after it. */
export async function cleanHook(h) {
    await useScripts(h, [bold()]);
    const render = (texts) => {
        h.st.setState({ chat: texts.map(t => msg(t)) });
        texts.forEach((t, i) => h.st.messageFormatting(t, 'Char', false, false, i));
    };
    render(['a **b**', 'c **d**']);
    const rows = (await idbRows(h)).length;
    render(['pending **e**']); // waiting for its flush when the hook runs
    const base = `/scripts/extensions/third-party/${h.variant}/`;
    const { hooks, js } = await (await fetch(base + 'manifest.json')).json();
    const t0 = performance.now();
    await (await import(base + js))[hooks.clean]();
    const ms = performance.now() - t0;
    const left = async () => [(await indexedDB.databases()).some(d => d.name === 'regex_perf_kit'), 'regex_perf_kit' in h.extension_settings];
    for (let i = 0; i < 150 && (await left())[0]; i++) await sleep(100); // a page of the test before can still hold it
    const after = await left();
    render(['later **f**']);
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    await sleep(400);
    return { ms, rows, after, later: await left(), shown: h.st.messageFormatting('x **y**', 'Char', false, false, 0) };
}

/** ⑩ through SillyTavern's engine: the output and the time of slow patterns on long texts, with and without the extension. */
export async function boost(h, { slow }) {
    const text = Array.from({ length: 120 }, (_, i) => `Line ${i} of "the" reply, with {braces} and words.`).join('\n');
    const think = `<think>plan</think>\n<THINK>more</THINK>\n${text}`;
    const scripts = {
        all: script({ scriptName: 'All thinking', findRegex: '/[\\s\\S]*<\\/think>/g', replaceString: '' }),
        fold: script({ scriptName: 'Fold', findRegex: '/([\\s\\S]*?)<\\/think>/gi', replaceString: '[$1|{{user}}]' }),
        lines: script({ scriptName: 'Lines', findRegex: '/(?<t>\\w+) of/g', replaceString: '<b>$<t></b>', trimStrings: ['1'] }),
        choice: script({ scriptName: 'Choice', findRegex: '/<a>(.|\\s)*?<\\/a>/g', replaceString: '($1)' }),
    };
    const out = {};
    for (const [name, s] of Object.entries(scripts)) {
        await useScripts(h, [s]);
        const input = name === 'choice' ? `<a>${text}</a> x` : think;
        out[name] = [0, 1, 2, 3, 4].map(k => h.engine.getRegexedString(input + k, P.AI)); // past ⑥'s checked runs
    }
    const times = {};
    if (slow) { // closed nowhere after the opening tag: SillyTavern alone would not come back from (.|\s)*
        await useScripts(h, [scripts.choice]);
        const t0 = performance.now();
        out.stuck = h.engine.getRegexedString(`</a> <a>${text}`, P.AI) === `</a> <a>${text}`;
        times.stuck = performance.now() - t0;
    }
    await useScripts(h, [scripts.all]);
    const t0 = performance.now();
    for (let k = 0; k < 5; k++) h.engine.getRegexedString(`${think}${text}#${k}`, P.AI);
    times.all = performance.now() - t0;
    return { out, times };
}

/** ⑩'s switch, its figures, and what it does to ⑦ and the backtracking badge. */
export async function boostPanel(h) {
    applyProfile(h, { fuse: true, fuseLen: 1000, memo: false });
    await useScripts(h, [script({ scriptName: 'Choice', findRegex: '/<a>(.|\\s)*?<\\/a>/g', replaceString: '($1)' }), script({ scriptName: 'Nested', findRegex: '/<b>(\\w+)+<\\/b>/g', replaceString: '$1' })]);
    const input = `<a>${'word '.repeat(300)}</a><b>x</b>`;
    const run = (k) => h.engine.getRegexedString(input + k, P.AI).startsWith('(');
    const read = async () => {
        const root = panel(true);
        const row = (await json(h)).rows.find(r => r.name === 'Choice');
        return { boosted: row.boostedRuns, fused: row.fused, badge: /equivalent form/.test(rowOf(root, 'Choice').innerHTML), nested: /equivalent form/.test(rowOf(root, 'Nested').innerHTML), line: /slow patterns: \d+ runs/.test(root.querySelector('#rpk_summary').textContent) };
    };
    const out = { on: [run(1), await read()] };
    setControl(panel(), 'rpk_boost', false);
    out.off = [run(2), await read()];
    return out;
}

// ---- 0.8.0: what the code review of 0.7.0 found ----

const tick = () => sleep(0);
/** Renders chat[i] for display as SillyTavern does. */
const show = (h, i) => h.st.messageFormatting(h.st.chat[i].mes, h.st.chat[i].name, false, false, i);

/**
 * A RAW find pattern with {{persona}} compiles to another script's pattern after a persona change: each script keeps its
 * own replacement (③ and ⑥ were keyed by the pattern alone).
 */
export async function personaCollision(h, profile) {
    if (profile) applyProfile(h, profile);
    h.st.power_user.persona_description = 'dog';
    h.st.setState({ name1: 'Ann', name2: 'Char', chat: [msg('hello'), msg('my cat'), msg('a cat b')] });
    await useScripts(h, [
        script({ scriptName: 'A', findRegex: '/{{persona}}/g', replaceString: 'PET', substituteRegex: 1, markdownOnly: true }),
        script({ scriptName: 'B', findRegex: '/cat/g', replaceString: 'FELINE', markdownOnly: true }),
    ]);
    const outs = [];
    for (let k = 0; k < 4; k++) outs.push(show(h, 1));
    await tick();
    h.st.power_user.persona_description = 'cat';
    outs.push(show(h, 1), show(h, 2));
    await tick();
    outs.push(show(h, 1), show(h, 2));
    return outs;
}

/** {{persona}} in a replacement, and the persona description gains a {{random}}: every render rolls again. */
export async function personaTurnsVolatile(h, { profile, replaceString }) {
    if (profile) applyProfile(h, profile);
    h.st.power_user.persona_description = 'calm';
    h.st.reseed();
    h.st.setState({ name1: 'Ann', name2: 'Char', chat: [msg('hello'), msg('say X now')] });
    await useScripts(h, [script({ scriptName: 'R', findRegex: '/X/g', replaceString, markdownOnly: true })]);
    const outs = [show(h, 1)];
    await tick();
    h.st.power_user.persona_description = 'mood {{random::a::b::c}}';
    for (let k = 0; k < 4; k++) {
        outs.push(show(h, 1));
        await tick();
    }
    return outs;
}

/**
 * A find pattern with {{random}} compiles to another pattern on every run, here now and then to a fixed script's pattern
 * (the harness's rolls take turns); the two run on different placements: each keeps its own replacement whatever the roll.
 */
export async function randomFindCollision(h) {
    h.st.reseed();
    await useScripts(h, [
        script({ scriptName: 'Rnd', findRegex: '/{{random::a::b}}/g', replaceString: '[R]', substituteRegex: 1, placement: [P.AI] }),
        script({ scriptName: 'Fixed', findRegex: '/b/g', replaceString: '[F]', placement: [P.USER] }),
    ]);
    const outs = { user: [], ai: [] };
    for (let k = 0; k < 4; k++) {
        outs.user.push(h.engine.getRegexedString('a b', P.USER));
        outs.ai.push(h.engine.getRegexedString('a b', P.AI), h.engine.getRegexedString('a b', P.AI));
    }
    return outs;
}

/** Patterns the analysers once read wrongly: ⑩ inside modifier groups, long brace quantifiers, deep nesting, odd trim strings. */
export async function analyserEdges(h) {
    applyProfile(h, { memo: false });
    const cases = [
        ['/<think>(?s:(.|\\n)*?)<\\/think>/g', '<think>a\r\nb</think> rest', '[T]'],
        ['/(?s:(.|a)+)/g', 'x\ny', '[$1]'],
        ['/(?i:([^b]|B)*)c/g', 'xbc', '[$1]'],
        ['/ab{0,99999999999999999999999}c/g', 'ac abc', '[Q]'],
        ['/' + '(?:'.repeat(1500) + 'a' + ')'.repeat(1500) + '/g', 'a b a', '[D]'],
    ];
    const out = [];
    for (const [findRegex, text, replaceString] of cases) {
        await useScripts(h, [script({ findRegex, replaceString })]);
        out.push(h.engine.getRegexedString(text, P.AI), h.engine.getRegexedString(text + ' ', P.AI));
    }
    await useScripts(h, [script({ findRegex: '/\\[(.*?)\\]/g', replaceString: '<$1>', trimStrings: [null, 0, 'b'] })]);
    for (let k = 0; k < 5; k++) out.push(h.engine.getRegexedString(`[a null 0 b] ${k}`, P.AI));
    return { out, faults: (await json(h))?.faults.count ?? null };
}

/** A legacy marker split around a group (<us$1 with "er>") becomes the user's name: after a rename, the new one. */
export async function splitMarker(h, profile) {
    if (profile) applyProfile(h, profile);
    h.st.setState({ name1: 'Ann', name2: 'Char', chat: [msg('hi Xer> there')] });
    await useScripts(h, [script({ findRegex: '/X(er>)/g', replaceString: '<us$1', markdownOnly: true })]);
    const outs = [show(h, 0), show(h, 0)];
    await tick();
    h.st.setState({ name1: 'Bob' });
    outs.push(show(h, 0), show(h, 0));
    return outs;
}

/** Another extension's AFTER_REGEX hook ordered before 0: a ⑤ text result served again gets its change once, not twice. */
export async function hookBeforeOurs(h) {
    applyProfile(h, { htmlMemo: false, persist: true });
    h.MessageFormatter.addHook((mes) => mes + '!', { stage: h.MessageFormatter.stage.AFTER_REGEX, order: -1 });
    await useScripts(h, [script({ findRegex: '/a/g', replaceString: 'b', markdownOnly: true })]);
    h.st.setState({ chat: [msg('a')] });
    const outs = [show(h, 0)];
    await settle(h);
    outs.push(show(h, 0), show(h, 0));
    return outs;
}

/** A script that never matches, on a text with escaped braces: still a candidate to turn off (∅). */
export async function neverMatchedEscaped(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    h.st.setState({ chat: [msg('hello'), msg('a cat \\{y\\}')] });
    await useScripts(h, [script({ scriptName: 'Never', findRegex: '/cat\\d/g', replaceString: 'X', markdownOnly: true })]);
    for (let k = 0; k < 25; k++) show(h, 1);
    const report = await json(h);
    return { matched: report.rows.find(r => r.name === 'Never').matched, candidate: report.candidatesToDisable?.includes('Never') ?? null };
}

/** "Double escapes": not for a pattern that does find a backslash and an n; for one that never matched, with its fix. */
export async function doubleEscapeLint(h) {
    await useScripts(h, [
        script({ scriptName: 'Literal n', findRegex: '/\\\\n/g', replaceString: '\n' }),
        script({ scriptName: 'Copied', findRegex: '/\\\\d+ apples/g', replaceString: 'some apples' }),
    ]);
    for (let k = 0; k < 25; k++) h.engine.getRegexedString(`line one\\nline ${k} with 3 apples`, P.AI);
    const root = panel(true);
    return [...root.querySelectorAll('#rpk_lint_list li[data-rule="double-escape"]')].map(li => ({ script: li.dataset.script, fix: !!li.querySelector('.rpk-fix') }));
}

/** The CSV keeps a script name a spreadsheet would run as a formula as text. */
export async function csvFormula(h) {
    await useScripts(h, [script({ scriptName: '=HYPERLINK("x")', findRegex: '/a/g', replaceString: 'b' }), script({ scriptName: 'plain', findRegex: '/c/g', replaceString: 'd' })]);
    h.engine.getRegexedString('a c', P.AI);
    const csv = String(await h.commands.regexperf.callback({}, 'csv'));
    return csv.split('\n').slice(1).map(line => line.split(',')[1]);
}

/** What /regexperf typed in the chat box shows: SillyTavern drops a command's result there, so outcomes are toasts. */
export async function slashToasts(h) {
    await useScripts(h, [script({ scriptName: 'Only', findRegex: '/a/g', replaceString: 'b' })]);
    h.engine.getRegexedString('a', P.AI);
    const before = h.toasts.length;
    const call = (arg) => h.commands.regexperf.callback({}, arg);
    await call('reset');
    await call('off nothing-like-it');
    await call('mesure');
    return { toasts: h.toasts.slice(before).map(([, m]) => m), usage: h.commands.regexperf.unnamedArgumentList?.[0]?.description ?? null };
}

/** "Measure automatically when a chat opens": once per opened chat, not on every reload of the same chat. */
export async function autoMeasureOnce(h) {
    await useScripts(h, [script({ findRegex: '/a/g', replaceString: 'b', markdownOnly: true })]);
    applyProfile(h, { autoMeasure: true });
    h.st.setState({ chatId: 'one', chat: [msg('a'), msg('a a')] });
    const measures = () => h.toasts.filter(([, m]) => m.startsWith('This chat')).length;
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    await sleep(900);
    const first = measures();
    await h.eventSource.emit(h.event_types.CHAT_CHANGED); // the same chat printed again (a script toggled)
    await sleep(900);
    const reload = measures();
    h.st.setState({ chatId: 'two' });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    await sleep(900);
    return { first, reload, other: measures() };
}

// ---- 0.8.0: features ----

/**
 * A prompt as SillyTavern's Generate() builds it: every message through the prompt scripts, with its depth (and
 * reasoning, for the AI's), in one synchronous stretch.
 */
function buildPrompt(h) {
    const chat = h.st.chat;
    return chat.map((m, i) => h.engine.getRegexedString(m.mes, m.is_user ? P.USER : P.AI, { isPrompt: true, depth: chat.length - i - 1 }));
}

/**
 * Feature 1: prompt scripts whose replacement uses {{user}} {{char}} {{persona}} {{group}} are cached and templated for
 * prompts too: outputs as SillyTavern's, a rename or another persona takes effect, a trim string's {{char}} (a /sendas
 * name there) is never assumed.
 */
export async function promptStatic(h, profile) {
    if (profile) applyProfile(h, profile);
    h.st.power_user.persona_description = 'a calm person';
    h.st.setState({ name1: 'Ann', name2: 'Char', chat: Array.from({ length: 40 }, (_, i) => msg(`${i} <tag>hello</tag> and <me> here`, { is_user: i % 2 === 1 })) });
    await useScripts(h, [
        script({ scriptName: 'Tag', findRegex: '/<tag>(.*?)<\\/tag>/g', replaceString: '[{{char}} says $1]', promptOnly: true, placement: [P.USER, P.AI] }),
        script({ scriptName: 'Me', findRegex: '/<me>/g', replaceString: '{{user}} ({{persona}})', promptOnly: true, placement: [P.USER, P.AI] }),
        script({ scriptName: 'Trim', findRegex: '/\\[(.*?)\\]/g', replaceString: '<$1>', trimStrings: ['{{char}}'], placement: [P.SLASH] }),
    ]);
    const out = {};
    out.first = buildPrompt(h);
    await tick();
    out.runs = executionsBySource(() => { out.second = buildPrompt(h); }); // the next reply: the same messages
    await tick();
    h.st.setState({ name2: 'Dora' });
    out.renamed = buildPrompt(h);
    await tick();
    h.st.power_user.persona_description = 'a loud person';
    out.persona = buildPrompt(h);
    await tick();
    out.sendas = ['Zed', 'Char', 'Zed'].map(name => h.engine.getRegexedString('say [Zed and Char]', P.SLASH, { characterOverride: name }));
    return out;
}


/** Feature 2: the last reply's prompt and save, in the JSON, the text report and the summary; the next reply starts over. */
export async function promptPrep(h) {
    h.st.setState({ name1: 'Ann', name2: 'Char', chat: Array.from({ length: 30 }, (_, i) => msg(`${i} <tag>hello</tag> plain`, { is_user: i % 2 === 1 })) });
    await useScripts(h, [
        script({ scriptName: 'Tag', findRegex: '/<tag>(.*?)<\\/tag>/g', replaceString: '[{{char}} says $1]', promptOnly: true, placement: [P.USER, P.AI] }),
        script({ scriptName: 'Absent', findRegex: '/<nothing>/g', replaceString: '', promptOnly: true, placement: [P.USER, P.AI] }),
    ]);
    const before = (await json(h)).generation;
    const reply = async () => {
        await generationStart(h);
        buildPrompt(h);
        await generationEnd(h);
        return (await json(h)).generation;
    };
    const first = await reply();
    const second = await reply();
    const text = await report(h);
    const summary = panel(true).querySelector('#rpk_summary').textContent;
    return { before, first, second, text: text.split('\n').find(l => l.startsWith('Last reply')) ?? null, summary: summary.includes('Last reply\'s prompt and save') };
}

/**
 * Feature 3: opening a character's chat checks its scripts, allowed or not yet: a toast names a pattern with an
 * exponential backtracking risk ⑩ does not remove and one that does not compile; once per character and session.
 */
export async function cardCheck(h, opts) {
    const on = opts?.on ?? true;
    if (!on) applyProfile(h, { cardCheck: false });
    const card = [
        script({ scriptName: 'Words', findRegex: '/(\\w+\\s?)+$/g', replaceString: 'x' }),
        script({ scriptName: 'Broken', findRegex: '/(/g', replaceString: 'x' }),
        script({ scriptName: 'Choice', findRegex: '/<a>(.|\\s)*<\\/a>/g', replaceString: 'x' }), // ⑩ removes its risk
        script({ scriptName: 'Fine', findRegex: '/<b>/g', replaceString: 'x' }),
    ];
    h.st.setState({ this_chid: 0, characters: [{ avatar: 'card.png', name: 'Carda', data: { extensions: { regex_scripts: card } } }] });
    h.extension_settings.character_allowed_regex = [];
    const before = h.toasts.length;
    await useScripts(h, []); // SillyTavern prints the chat: the first CHAT_CHANGED of this character
    const open = async (id) => {
        h.st.setState({ chatId: id });
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    };
    await open('card-1');
    await open('card-2'); // another chat of the same character: told already
    return h.toasts.slice(before).map(([kind, m]) => `${kind}: ${m}`);
}

// ---- 0.8.1: this extension's own runs ----

/**
 * Runs fn while counting exec() calls of regexes with this source and these flags: once exec is patched, test() and
 * matchAll() look it up and call it too.
 */
function execCalls(source, flags, fn) {
    const orig = RegExp.prototype.exec;
    let n = 0;
    RegExp.prototype.exec = function (...args) {
        if (this.source === source && this.flags === flags) n++;
        return orig.apply(this, args);
    };
    try {
        fn();
    } finally {
        RegExp.prototype.exec = orig;
    }
    return n;
}

/**
 * The lint's search for a second match and the order check's run on an earlier script's input are work SillyTavern does
 * not do: a pattern that can backtrack for ever there, or that begins with an unbounded repeat, is not run so, and a
 * script is searched for a second match in its first 16 matched runs only.
 */
export async function ownRuns(h) {
    const words = 'w'.repeat(22) + ' end'; // each search that fails over it backtracks ~4 million times
    await useScripts(h, [
        script({ scriptName: 'Name', findRegex: '/(\\w+\\s?)+:/', replaceString: '{{match}}!' }), // no g: SillyTavern stops at the first match
        script({ scriptName: 'Strip b', findRegex: '/<b>/g', replaceString: '' }),
        script({ scriptName: 'After b', findRegex: '/<b>(\\w+\\s?)+:/g', replaceString: '' }), // SillyTavern runs it on the text without <b>
    ]);
    const t0 = performance.now();
    const out = [0, 1, 2].map(i => h.engine.getRegexedString(`Note${i}: <b>${words}`, P.AI));
    const ms = performance.now() - t0;
    const root = panel(true);
    const conflict = rowOf(root, 'After b')?.querySelector('.rpk-badge[title*="runs first"]')?.title ?? null;
    const advice = [...root?.querySelectorAll('#rpk_summary p') ?? []].map(p => p.textContent).find(text => text.includes('order conflict')) ?? null;
    await useScripts(h, [
        script({ scriptName: 'Digit', findRegex: '/\\d/', replaceString: '#' }),
        script({ scriptName: 'Open', findRegex: '/[\\s\\S]*?<\\/t>/', replaceString: '' }),
        script({ scriptName: 'Twice over', findRegex: '/a[^<]*(?:\\s*<br>)?<\\/t>/', replaceString: '' }), // for each end of [^<]*, \s* runs over the same blanks again
    ]);
    const unique = (i) => `x${'y'.repeat(i)} 5 a</t> b`; // one digit and one </t> each, never the same text twice (③)
    const runs = (source) => execCalls(source, 'g', () => { for (let i = 0; i < 40; i++) h.engine.getRegexedString(unique(i), P.AI); });
    const probes = { digit: runs('\\d') };
    probes.open = runs('[\\s\\S]*?<\\/t>');
    probes.twice = runs('a[^<]*(?:\\s*<br>)?<\\/t>');
    return { out, ms, conflict, advice, probes };
}

/**
 * "Measure on this chat" with a script ⑩ rewrites: its features-off pass keeps the rewrite, where the pattern alone
 * backtracks for seconds on every message (SillyTavern alone would too; with the extension the chat renders at once).
 */
export async function measureEased(h) {
    await useScripts(h, [script({ scriptName: 'Choice', findRegex: '/<a>(.|\\s)*<\\/a>/g', replaceString: '', markdownOnly: true })]);
    const open = '<a>' + ' '.repeat(30); // never closed: without ⑩ each message takes about a second and doubles per space
    h.st.setState({ chat: Array.from({ length: 3 }, (_, i) => msg(`${i} ${open}`)) });
    h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
    const t0 = performance.now();
    await h.commands.regexperf.callback({}, 'measure');
    return { ms: performance.now() - t0, result: panel(true).querySelector('#rpk_measure_result')?.textContent ?? '' };
}

// ---- 0.9.0 ----

/**
 * A render served from ⑨ or ⑤ runs no script: getRegexedString() gets an empty text. Each display script SillyTavern
 * would have run on the message (its placement and depth) still counts the run as skipped.
 */
export async function servedRenders(h) {
    await useScripts(h, [
        script({ scriptName: 'AI only', findRegex: '/a/g', replaceString: 'A', markdownOnly: true, placement: [P.AI] }),
        script({ scriptName: 'User only', findRegex: '/u/g', replaceString: 'U', markdownOnly: true, placement: [P.USER] }),
        script({ scriptName: 'Deep', findRegex: '/d/g', replaceString: 'D', markdownOnly: true, placement: [P.AI, P.USER], minDepth: 2 }),
        script({ scriptName: 'Prompt', findRegex: '/p/g', replaceString: 'P', promptOnly: true, placement: [P.AI, P.USER] }),
        script({ scriptName: 'Shared 1', findRegex: '/s/g', replaceString: 'S', markdownOnly: true, placement: [P.AI] }),
        script({ scriptName: 'Shared 2', findRegex: '/s/g', replaceString: 'S', markdownOnly: true, placement: [P.AI] }),
        script({ scriptName: 'Narration', findRegex: '/n/g', replaceString: 'N', markdownOnly: true, placement: [P.SLASH] }),
    ]);
    h.st.setState({ chat: [msg('a u d p s n 0'), msg('a u d p s n 1', { is_user: true }), msg('a u d p s n 2', { extra: { type: 'narrator' } }), msg('a u d p s n 3', { is_user: true })] });
    const render = () => h.st.chat.map((m, i) => h.st.messageFormatting(m.mes, m.name, false, m.is_user, i));
    const first = render();
    const inst = h.engine.RegexProvider.instance;
    const get = inst.get;
    let gets = 0;
    inst.get = function (...args) { gets++; return get.apply(this, args); };
    let second;
    try {
        second = render(); // served from ⑨
    } finally {
        inst.get = get;
    }
    const j = await json(h);
    const bypassed = j ? Object.fromEntries(j.rows.map(r => [r.name, r.bypassed])) : null;
    return { first, second, gets, bypassed, htmlHits: j?.pipeline.htmlHits ?? null };
}

// ---- 0.10.0 / 0.11.0 ----

/**
 * ⑨'s kept sanitized HTML: served renders skip the sanitizer after the checked ones; another key (external media
 * allowed or not, a hook added) sanitizes again; a page that opens the chat afresh is served from the ⑤ rows; a hook
 * whose output follows state it does not announce is caught by the sampled check, which turns the cache off.
 */
export async function keptSanitizing(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [script({ findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true })]);
    h.st.setState({ chat: Array.from({ length: 6 }, (_, i) => msg(`m${i} **b** <script>x()</script>`)) });
    const c = h.st.counters;
    const pass = () => {
        const before = c.sanitize;
        const outs = h.st.chat.map((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
        return { outs, sanitized: c.sanitize - before };
    };
    const r = {};
    r.first = pass(); // every message, and the probe once
    r.second = pass(); // served: the first three are checked
    r.third = pass();
    h.st.power_user.forbid_external_media = true; // SillyTavern's hooks would remove external media now: another key
    r.media = pass();
    h.st.power_user.forbid_external_media = false;
    r.back = pass(); // the earlier key: served
    // a page opening the chat afresh: ⑨'s memory empty, the rows read back from IndexedDB
    await settle(h);
    const id = h.st.chatId;
    h.st.setState({ chatId: 'elsewhere-' + id });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    h.st.setState({ chatId: id });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    await settle(h);
    const root = panel();
    if (root) {
        setControl(root, 'rpk_htmlMemo', false);
        setControl(root, 'rpk_htmlMemo', true);
    }
    r.reopened = pass();
    h.st.DOMPurify.addHook('afterSanitizeAttributes', (out) => out.replace(/<b>/g, '<b class="h">')); // a hook added: everything sanitized again
    r.hook = pass();
    let mark = 'p';
    h.st.DOMPurify.addHook('afterSanitizeElements', (out) => `${out}<!--${mark}-->`);
    pass();
    mark = 'q'; // the hook's output changes, the hooks do not: only the check can tell
    r.stale = [];
    for (let k = 0; k < 15; k++) r.stale.push(pass().outs[0]);
    r.after = pass();
    r.pipeline = (await json(h))?.pipeline.sanitized ?? null;
    r.warnings = h.warnings.filter(w => w.includes('sanitized HTML differed')).length;
    return r;
}

/**
 * ⑨'s kept markdown conversions: SillyTavern prints the chat again after a display script is edited and after a rename;
 * only the messages whose text changed are converted again. A change to the converter through its API converts
 * everything again; an extension whose output follows state of its own is caught by the sampled check.
 */
export async function keptMarkdown(h) {
    h.st.setConverter('para');
    const edit = (rep) => script({ id: 'tagged', scriptName: 'Tagged', findRegex: '/<t>/g', replaceString: rep, markdownOnly: true });
    await useScripts(h, [script({ findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true }), edit('[1]'), script({ scriptName: 'Name', findRegex: '/@me/g', replaceString: '{{char}}', markdownOnly: true })]);
    h.st.setState({ chat: Array.from({ length: 6 }, (_, i) => msg(`m${i} **b**${i < 2 ? ' <t>' : ''}${i === 5 ? ' @me' : ''}`)) });
    const c = h.st.counters;
    const pass = () => {
        const before = c.makeHtml;
        const outs = h.st.chat.map((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
        return { outs, converted: c.makeHtml - before };
    };
    const editTo = async (rep) => {
        h.extension_settings.regex = [h.extension_settings.regex[0], edit(rep), h.extension_settings.regex[2]];
        await sleep(0); // the edit is a user's action, its own task
        return pass(); // SillyTavern prints the chat again
    };
    const r = {};
    r.first = pass();
    r.edit1 = await editTo('[2]'); // two messages change; the others' first three are checked
    r.edit2 = await editTo('[3]');
    h.st.setState({ name2: 'Renamed' }); // every key changes; one message has the name in it
    await sleep(0);
    r.rename = pass();
    h.st.converter.addExtension((html) => html.replace(/<b>/g, '<b class="x">')); // the converter changed: everything converted again
    r.extended = await editTo('[4]');
    let mark = 'p';
    h.st.converter.addExtension((html) => `${html}<!--${mark}-->`);
    await editTo('[5]');
    mark = 'q'; // its output changes, the converter does not: only the check can tell
    r.stale = [];
    for (let k = 0; k < 15; k++) r.stale.push((await editTo(`[${6 + k}]`)).outs[5]);
    r.after = await editTo('[30]');
    r.pipeline = (await json(h))?.pipeline.markdown ?? null;
    r.warnings = h.warnings.filter(w => w.includes('markdown conversion differed')).length;
    return r;
}

// ---- 0.12.0: the freeze guard ----

const HANGS = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!';
const hangScripts = () => [
    script({ id: 'hang', scriptName: 'Hangs <b>', findRegex: '/^(\\w+\\s?)+$/', replaceString: 'x', markdownOnly: true }),
    script({ id: 'fine', scriptName: 'Fine', findRegex: '/a!/g', replaceString: 'b', markdownOnly: true }),
];
/**
 * ⑪ A pattern that never comes back freezes the page (step 'hang': the runner kills it). On the pages after, the script is
 * off and the others run ('off'), until Undo turns it back on ('undo'); then nothing is left of it ('clean').
 */
export async function freezeGuard(h, { step, chatId = 'frozen' }) {
    h.st.setState({ chatId, chat: [msg('one'), msg(HANGS)] });
    await useScripts(h, hangScripts());
    await sleep(300); // the watching worker is up, and has reported what an earlier page left
    const show = (text, i) => h.st.messageFormatting(text, 'Char', false, false, i);
    if (step === 'hang') return show(HANGS, 1); // does not come back
    const out = { early: h.toasts.length };
    if (step === 'gone') { // the script was deleted meanwhile
        const names = () => [...panel(true).querySelectorAll('#rpk_table tbody tr')].filter(tr => tr.querySelector('.rpk-name')).map(nameIn);
        const listed = [names()];
        h.extension_settings.regex = hangScripts().slice(1);
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        shown(h, 1);
        return { listed: [...listed, names()], text: await h.commands.regexperf.callback({}, 'text') };
    }
    if (step === 'clean') { // a text the pattern comes back from
        out.shown = show('ab cd', 0);
        return { ...out, toasts: h.toasts.slice(), warnings: h.warnings.filter(w => w.includes('RegexPerf')) };
    }
    out.shown = show(HANGS, 1);
    show(HANGS, 1);
    out.toasts = h.toasts.length;
    const root = panel(true);
    out.badge = rowOf(root, 'Hangs <b>')?.querySelector('.rpk-undo')?.title ?? null;
    out.row = (await json(h)).rows.find(r => r.name === 'Hangs <b>');
    out.flags = (await h.commands.regexperf.callback({}, 'csv')).split('\r\n').find(l => l.includes('Hangs <b>')).split(',').at(-1);
    document.body.insertAdjacentHTML('beforeend', `<div id="rpk_toast_test">${h.toasts.find(t => /rpk-undo/.test(t[1]))?.[1] ?? ''}</div>`);
    const div = document.getElementById('rpk_toast_test');
    out.toastText = div.textContent;
    if (step === 'undo') {
        root.querySelector('#rpk_measure').click(); // its features-off pass must not run the script either
        await sleep(300);
        div.querySelector('.rpk-undo')?.click();
        out.undone = show('ab cd', 0);
        await sleep(200); // the worker forgets it
    }
    return out;
}

/** A preset's scripts are checked like a character's: when the first chat opens and when another preset is selected. */
export async function presetCheck(h) {
    const risky = (scriptName) => script({ scriptName, findRegex: '/(\\w+\\s?)+$/g', replaceString: 'x' });
    const before = h.toasts.length;
    const told = () => h.toasts.splice(before).map(([kind, m]) => `${kind}: ${m}`);
    h.extension_settings.preset_allowed_regex = { [h.preset.apiId]: ['Default'] };
    h.preset.scripts = [risky('First')];
    await useScripts(h, []);
    const open = async (id) => {
        h.st.setState({ chatId: id });
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        return told();
    };
    const select = async (name, scripts) => {
        Object.assign(h.preset, { name, scripts });
        await h.eventSource.emit(h.event_types.PRESET_CHANGED, { apiId: h.preset.apiId, name });
        return told();
    };
    return {
        opened: await open('p-1'), // an allowed preset, in a chat without a card's scripts
        again: await open('p-2'),
        other: await select('Other', [risky('Second'), script({ scriptName: 'Broken', findRegex: '/(/g' }), { ...risky('Off'), disabled: true }]),
        back: await select('Other', h.preset.scripts),
        plain: await select('Plain', []),
    };
}

/** Feature: the stress test. Patterns that can take over 500 ms on some text (some without a static mark), and harmless ones. */
const STRESS_BAD = ['(\\w+\\s?)+$', '^(a+)+b', '(?:a|aa)+c', '\\s*,?\\s*,?\\s*;', '.*a.*b', '"(\\\\?.)*?"X', '(<br>|<br>\\s*)+x', '<div>(\\s*<p>[^<]*<\\/p>\\s*)*<\\/div>', '(?:[，。]+！?)+；',
    '(?:\\d{1,3},?){12}:', '(?:a?){30}b', '💬(?:.*?💬)+】', // counted repeats; an emoji, two characters without the u flag
    // every field's blank goes to either of two repeats; a tag that has to come back; the last of thirteen repeats; a passage said twice
    `(<)info>\\s*${Array.from({ length: 24 }, (_, i) => `F${i}:\\s*(.*)\\n`).join('')}\\1\\/info>`, '<status>(?:\\s*<(\\w+)>([^<]*)<\\/\\1>\\s*)+<\\/status>',
    `<info>\\n${Array.from({ length: 12 }, (_, i) => `F${i}:\\s*([^\\n]*)\\n`).join('')}Thoughts:\\n((?:[^<]+\\n?)+)<\\/info>`, '(.{20,})[\\s\\S]*?\\1',
    '<thinking>\\s+([\\s\\S]*?)\\s+<\\/thinking>', // on a text with the closing tag first: ② keeps it from one without
    '(?:[^\\n:]+\\s?)+:', '^\\[(?:\\w+\\s?)+\\]$', '<list>\\n(?:\\w+(?:\\s\\w+)*\\n)+<\\/list>']; // a literal beside the run would complete the match
const STRESS_GOOD = ['(\\s*\\n)+', '(a|ab)+c', '<b>(.*?)<\\/b>', '[\\s\\S]*<\\/think>', '<think>[\\s\\S]*?<\\/think>', '(x+,)+;', '<a>(.|\\s)*<\\/a>', '^\\s*$', 'plain',
    '^<think>\\s*([\\s\\S]*?)\\s*<\\/think>\\s*', '(?:<think>)?\\s*([\\s\\S]*?)\\s*<\\/think>', // any text ② lets through matches at once; ⑩ stops at the last closing tag
    '(?:^|\\n)(?:[-*] [^\\n]*\\n)+(?=\\S)', `<info>\\s*${Array.from({ length: 24 }, (_, i) => `F${i}:\\s*(.*)\\n`).join('')}<\\/info>`, '<thinking>\\s*([\\s\\S]*?)\\s*<\\/thinking>']; // ⑩ takes the last two's risk away
export async function stressTest(h) {
    const list = [...STRESS_BAD.map((p, i) => ['Bad ' + i, p]), ...STRESS_GOOD.map((p, i) => ['Good ' + i, p])]
        .map(([scriptName, p]) => script({ scriptName, findRegex: `/${p}/g`, replaceString: 'x' }));
    h.st.setState({ chat: [{ mes: 'some, text;\n\n plain <b>here</b>' }] });
    await useScripts(h, [...list, script({ scriptName: 'Off', findRegex: '/(b+)+c/g', disabled: true })]);
    renderAll(h, () => {}, 'stress');
    let gap = 0;
    let last = performance.now();
    const ticks = setInterval(() => {
        const now = performance.now();
        gap = Math.max(gap, now - last);
        last = now;
    }, 10);
    const told = await h.commands.regexperf.callback({}, 'stress');
    clearInterval(ticks);
    const results = Object.fromEntries((await json(h)).stress.map(r => [r.scripts[0], r]));
    const root = panel(true);
    const badges = (name) => Object.fromEntries([...rowOf(root, name).querySelectorAll('.rpk-badge')].map(b => [b.textContent, b.title]));
    const marks = { bad: badges('Bad 4'), good: badges('Good 6') };
    // the button: stopped by a second click, and it says how far it got
    const button = root.querySelector('#rpk_stress');
    const idle = button.textContent;
    button.click();
    await sleep(100);
    const busy = button.textContent;
    const again = await h.commands.regexperf.callback({}, 'stress');
    button.click();
    for (let i = 0; i < 200 && button.textContent !== idle; i++) await sleep(10);
    return { told, results, marks, gap: Math.round(gap), idle, busy, again, after: button.textContent, stopped: root.querySelector('#rpk_stress_result').textContent };
}

/** The stress test without a script that is on, of a script with a macro in its pattern, and with ⑩ switched while it runs. */
export async function stressEdges(h) {
    const stress = () => h.commands.regexperf.callback({}, 'stress');
    const out = {};
    await useScripts(h, [script({ scriptName: 'Off', findRegex: '/a/g', disabled: true })]);
    const button = panel(true).querySelector('#rpk_stress');
    const n = h.toasts.length;
    button.click();
    await sleep(50);
    out.none = [h.toasts.slice(n).map(([, text]) => text), button.textContent];
    h.st.setState({ name2: 'Bob', chat: [msg('Bob')] });
    await useScripts(h, [
        script({ scriptName: 'Macro', findRegex: '/{{char}}(\\w+\\s?)+$/g', substituteRegex: 1, replaceString: 'x' }),
        script({ scriptName: 'Plain', findRegex: '/b/g', replaceString: 'x' }),
        script({ scriptName: 'Eased', findRegex: '/<i>(.|\\s)*<\\/i>/g', replaceString: 'x' }),
    ]);
    h.engine.getRegexedString('Bob b', P.AI);
    const running = stress();
    await sleep(100);
    const root = panel(true);
    out.midway = [root.querySelector('#rpk_stress_result').textContent, /Stress test/.test(await h.commands.regexperf.callback({}, 'text'))];
    setControl(root, 'rpk_boost', false);
    out.unboosted = (await running).split('\n');
    out.macro = [...rowOf(panel(true), 'Macro').querySelectorAll('.rpk-badge')].map(b => b.textContent);
    out.slow = (await json(h)).stress.filter(r => r.slow).map(r => r.scripts[0]);
    // one pattern text in two forms: the name as it is, and escaped
    h.st.setState({ name2: 'Mr. X' });
    const twin = { findRegex: '/^{{char}}: (\\w+\\s?)+$/g', replaceString: 'x' };
    await useScripts(h, [script({ scriptName: 'As it is', substituteRegex: 1, ...twin }), script({ scriptName: 'Escaped', substituteRegex: 2, ...twin })]);
    out.twins = [(await stress()).split('\n')[0], (await json(h)).stress.map(r => r.scripts.join())];
    setControl(panel(), 'rpk_prefilter', false);
    out.cleared = (await json(h)).stress.length;
    setControl(panel(), 'rpk_prefilter', true);
    // a test with nothing to show for it takes the earlier result with it, and says why
    const click = async () => {
        const from = h.toasts.length;
        button.click();
        await sleep(50);
        return [h.toasts.slice(from).map(([, text]) => text), panel(true).querySelector('#rpk_stress_result').textContent];
    };
    const { Worker } = globalThis;
    globalThis.Worker = function () { throw new Error('blocked'); };
    out.blocked = await click();
    globalThis.Worker = Worker;
    await stress();
    await useScripts(h, [script({ scriptName: 'Off', findRegex: '/a/g', disabled: true })]);
    out.allOff = await click();
    return out;
}

// ---- 0.12.0: fixes ----

const shown = (h, i) => h.st.messageFormatting(h.st.chat[i].mes, h.st.chat[i].name, h.st.chat[i].is_system, h.st.chat[i].is_user, i);
const shownAll = (h) => h.st.chat.map((_, i) => shown(h, i));
const bold = (props = {}) => script({ scriptName: 'Bold', findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true, ...props });
/** ⑨ emptied: only ⑤ can serve. */
function clearHtmlMemo() {
    const root = panel();
    if (!root) return;
    setControl(root, 'rpk_htmlMemo', false);
    setControl(root, 'rpk_htmlMemo', true);
}

/** A hidden message that crosses a script's depth limits as messages follow it (SillyTavern 1.20.1 counts its depth; before, it had none). */
export async function hiddenDepth(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [bold({ maxDepth: 1 })]);
    const chat = [msg('a **hidden** one', { is_system: true }), msg('1')];
    h.st.setState({ chat });
    const out = [shown(h, 0), shown(h, 0)];
    chat.push(msg('2'), msg('3'));
    out.push(shown(h, 0));
    chat.splice(1, 2);
    out.push(shown(h, 0));
    return out;
}

/** A find pattern with a macro in a macro that comes to compile to another script's pattern as a variable changes: each keeps its own replacement. */
export async function nestedMacroFind(h) {
    const nested = script({ scriptName: 'Nested', findRegex: '/\\[{{getvar::{{char}}_tag}}\\]/g', replaceString: '<i>$&</i>', substituteRegex: 1 });
    const plain = script({ scriptName: 'Plain', findRegex: '/\\[hp\\]/g', replaceString: '<b>HP</b>' });
    const out = [];
    for (const list of [[nested, plain], [plain, nested]]) {
        h.st.variables.Char_tag = 'zz';
        await useScripts(h, list);
        for (let i = 0; i < 8; i++) {
            if (i === 5) h.st.variables.Char_tag = 'hp';
            out.push(h.engine.getRegexedString(`${i} [zz] and [hp]`, P.AI));
        }
    }
    return out;
}

/** ⑥ with a named group called like one of SillyTavern's name markers: $<char> is the group, not {{char}}. */
export async function groupNamedChar(h) {
    applyProfile(h, { memo: false });
    const make = (name) => script({ scriptName: name, findRegex: `/(?<${name}>\\w+): (?<text>.*)/g`, replaceString: `<b>$<${name}></b> $<text>` });
    const out = [];
    const fast = {};
    for (const name of ['speaker', 'char']) {
        await useScripts(h, [make(name)]);
        for (let i = 0; i < 20; i++) out.push(h.engine.getRegexedString(`Alice: hello ${i}`, P.AI));
        fast[name] = (await json(h))?.rows.find(r => r.name === name)?.fastRuns ?? null;
    }
    return { out, fast, warnings: h.warnings.filter(w => w.includes('fast path')) };
}

/** An order conflict between two scripts with one in between that leaves the text alone. */
export async function conflictBetween(h) {
    await useScripts(h, [
        script({ scriptName: 'Strip tags', findRegex: '/<\\/?mood>/g', replaceString: '' }),
        script({ scriptName: 'Unrelated', findRegex: '/zebra/g', replaceString: 'Z' }),
        script({ scriptName: 'Mood card', findRegex: '/<mood>(.*?)<\\/mood>/g', replaceString: 'M' }),
    ]);
    for (let i = 0; i < 6; i++) h.engine.getRegexedString(`${i} <mood>calm</mood> text`, P.AI);
    return (await json(h)).orderConflicts.map(c => [c.earlier, c.later, c.count]);
}

/**
 * ① counts what it reports: with the sampling on (regex is a small share of the display renders), a prompt script's first
 * runs are counted, and "Last reply's prompt and save" leaves out what each streaming update runs on the growing reply.
 */
export async function countedRuns(h) {
    h.st.setConverter('para');
    applyProfile(h, { prefilter: false, htmlMemo: false, memo: false, persist: false });
    await useScripts(h, [script({ scriptName: 'Never', findRegex: '/zzz-never/g', replaceString: 'y', markdownOnly: true })]);
    const body = ('**bold** and more text, "quoted" too.\n\n').repeat(600); // see adaptive()
    h.st.setState({ chat: Array.from({ length: 70 }, (_, i) => msg(`${i} ${body}`)) });
    shownAll(h);
    let light = false;
    for (let k = 0; k < 5 && !light; k++) { // a share of the time: another process can push it over 2% once
        await h.commands.regexperf.callback({}, 'reset');
        shownAll(h);
        ({ light } = (await json(h)).pipeline);
    }
    h.extension_settings.regex.push(script({ scriptName: 'Prompt', findRegex: '/more/g', replaceString: 'less', promptOnly: true }), script({ scriptName: 'Saved', findRegex: '/reply/g', replaceString: 'answer' }));
    await generationStart(h);
    for (let i = 0; i < 30; i++) h.engine.getRegexedString(`${i} more`, P.AI, { isPrompt: true, depth: i });
    h.st.setState({ streamingProcessor: { messageId: 69, isFinished: false, isStopped: false } });
    for (let i = 0; i < 40; i++) h.engine.getRegexedString('a reply ' + 'x'.repeat(i), P.AI); // cleanUpMessage() at every update
    h.st.streamingProcessor.isFinished = true;
    h.engine.getRegexedString('a reply, whole', P.AI);
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h, 'GENERATION_ENDED', 70);
    const j = await json(h);
    return { light, prompt: j.rows.find(r => r.name === 'Prompt')?.runs ?? 0, generation: j.generation.runs };
}

/** The time ⑨ and ⑤ saved: what the stored renders took when they were made, also on a page where nothing was rendered in full. */
export async function storedSaving(h) {
    applyProfile(h, { prefilter: false, memo: false, boost: false, persist: true });
    await useScripts(h, [script({ scriptName: 'Slow', findRegex: slowRegex, replaceString: '', markdownOnly: true })]);
    const heavy = 'word '.repeat(2400);
    h.st.setState({ chat: [msg('light'), ...Array.from({ length: 4 }, (_, i) => msg(`${i} ${heavy}`))] });
    shownAll(h);
    const { full: renders, avgPassMs } = (await json(h)).pipeline;
    const full = renders * avgPassMs;
    await settle(h);
    clearHtmlMemo();
    await h.commands.regexperf.callback({}, 'reset');
    const line = async () => /Renders shown from stored HTML: (\d+) .*?, about ([\d.]+) ms saved/.exec(await report(h))?.slice(1).map(Number) ?? null;
    shownAll(h);
    const served = await line(); // no full render since the reset
    h.st.chat[0].mes = 'light, edited';
    shown(h, 0); // a cheap full render: its time says nothing of the others
    shown(h, 1);
    return { full, served, after: await line() };
}

/** The render that reads and analyses the scripts is not the measure of what its stored HTML saves. */
export async function setupSaving(h) {
    applyProfile(h, { persist: false });
    await useScripts(h, []);
    h.extension_settings.regex = Array.from({ length: 300 }, (_, i) => script({ scriptName: `S${i}`, findRegex: `/<t${i}>((?:[^<]|<(?!\\/t${i}>))*)<\\/t${i}>\\s*(?:one|two|three){0,2}/g`, replaceString: '[$1]', markdownOnly: true })); // SillyTavern's editor prints the chat before any event
    h.st.setState({ chat: [msg('light')] });
    shown(h, 0);
    const { setupMs: setup, hookMs: hook } = (await json(h)).pipeline;
    for (let i = 0; i < 20; i++) shown(h, 0);
    const { htmlHits, htmlSavedMs } = (await json(h)).pipeline;
    return { setup, hook, htmlHits, htmlSavedMs };
}

/** The lint names a group reference the pattern has no group for. */
export async function misspelledGroup(h) {
    await useScripts(h, [
        script({ scriptName: 'Good', findRegex: '/(?<hp>\\d+)/g', replaceString: 'HP $<hp>' }),
        script({ scriptName: 'Typo', findRegex: '/(?<mp>\\d+)/g', replaceString: 'MP $<pm>' }),
    ]);
    return [...panel(true).querySelectorAll('#rpk_lint_list li[data-rule]')].map(li => [li.dataset.rule, li.dataset.script]);
}

/** The lint's search for a second match leaves out a pattern that can backtrack for ever, a full-width separator or a counted repeat in it. */
export async function ownSearch(h) {
    await useScripts(h, [
        script({ scriptName: 'Full-width', findRegex: '/【(?:.*?。)+】/', replaceString: 'x' }),
        script({ scriptName: 'Counted', findRegex: '/<b>(?:.*\\n?){1,5}<\\/b>/', replaceString: 'x' }),
    ]);
    const t0 = performance.now();
    const out = [
        h.engine.getRegexedString('【一。】\n【' + '短句。'.repeat(26), P.AI),
        h.engine.getRegexedString('<b>one</b>\n<b>' + 'some words '.repeat(12), P.AI),
    ];
    return { out, ms: Math.round(performance.now() - t0) };
}

/** "Measure on this chat" lets the page's own tasks through: timers keep running, and a chat opened by one ends it. */
export async function measureYields(h) {
    applyProfile(h, { prefilter: false, memo: false, htmlMemo: false, persist: false, boost: false });
    await useScripts(h, [script({ scriptName: 'Slow', findRegex: slowRegex, replaceString: '', markdownOnly: true })]);
    h.st.setState({ chat: Array.from({ length: 60 }, (_, i) => msg(`${i} ` + 'word '.repeat(2000))) });
    let ticks = 0;
    // the chat changes at the third tick, which only comes when the measurement lets the page go on
    const timer = setInterval(() => { if (++ticks === 3) h.eventSource.emit(h.event_types.CHAT_CHANGED); }, 10);
    const told = await h.commands.regexperf.callback({}, 'measure');
    clearInterval(timer);
    return { told, ticks };
}

/**
 * ⑤ serves the first chat of a fresh page. step 'store': a page fills the rows; 'first': the next page opens the chat as
 * its first; 'autoload': SillyTavern prints the last chat before APP_READY. Converted messages, and what was shown.
 */
export async function firstChat(h, { step, chatId }) {
    h.st.setConverter('para');
    h.extension_settings.regex = [bold()];
    h.st.setState({ chatId, chat: Array.from({ length: 12 }, (_, i) => msg(`${i} **b**`)) });
    if (step === 'first') await sleep(100); // the user picks a character
    const n = h.st.counters.makeHtml;
    await beforePrint(h);
    const out = shownAll(h);
    const converted = h.st.counters.makeHtml - n;
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    if (step === 'autoload') await h.eventSource.emit(h.event_types.APP_READY);
    await settle(h);
    const j = await json(h);
    return { out, converted, hits: j.pipeline.savedHits, loadMs: j.pipeline.loadMs, stores: j.totals.persistStores };
}

/** A result stored under another SillyTavern version or set of installed extensions is not served. */
export async function storedElsewhere(h) {
    applyProfile(h, { persist: true });
    const extensions = await import('/scripts/extensions.js');
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('**a**'), msg('**b**')] });
    const names = extensions.extensionNames;
    const version = h.st.displayVersion;
    const hits = async () => (await json(h)).pipeline.savedHits;
    const again = async () => {
        await settle(h);
        clearHtmlMemo();
        const n = await hits();
        shownAll(h);
        return (await hits()) - n;
    };
    shownAll(h);
    const out = { same: await again() };
    h.st.setState({ displayVersion: version + ' (next)' });
    out.updated = await again();
    h.st.setState({ displayVersion: version });
    extensions.setExtensionNames([...names, 'third-party/emoji']);
    out.installed = await again();
    extensions.setExtensionNames([...names].reverse());
    await again();
    out.reordered = await again();
    return out;
}

/**
 * An extension that starts after SillyTavern printed the chat adds its hook (kind 'hook'), or a showdown extension
 * ('converter'), then: what was stored without it is not served any more, and what is stored with it is.
 */
export async function lateHook(h, { kind }) {
    applyProfile(h, { persist: true });
    h.st.setConverter('para');
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('**a**'), msg('**b**')] });
    const out = [shownAll(h)];
    await settle(h);
    if (kind === 'hook') h.addSeenHook();
    else h.st.converter.addExtension((html) => html.replace(/<b>/g, '<b class="seen">'));
    for (let k = 0; k < 3; k++) {
        out.push(shownAll(h));
        await settle(h);
        clearHtmlMemo();
    }
    return { out, hits: (await json(h))?.pipeline.savedHits };
}

/** A rule another extension adds to the markdown converter puts a name in: what is shown after a rename, from ⑨, from ⑤ and on a page opened later. */
export async function nameInMarkdown(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [bold()]);
    h.st.converter.addExtension((html) => html.replace('@me', h.st.name1));
    h.st.setState({ name1: 'Ann', chat: [msg('**a** @me')] });
    const out = [shown(h, 0), shown(h, 0)];
    await settle(h);
    h.st.setState({ name1: 'Bea' });
    out.push(shown(h, 0));
    await settle(h);
    clearHtmlMemo();
    h.st.setState({ name1: 'Ann' });
    return [...out, shown(h, 0)];
}

/** One page of a chat other pages have open too; another extension's hook is there from before this one's start (the page's option), is added after it (late), or is not. */
export async function hookPages(h, { late = false, order } = {}) {
    applyProfile(h, { persist: true });
    await useScripts(h, [bold()]);
    h.st.setState({ chatId: 'hook-pages', chat: [msg('**a**'), msg('**b**')] });
    if (late) h.addSeenHook(order && Number[order]);
    await beforePrint(h);
    const out = shownAll(h);
    await settle(h);
    return { out, hits: (await json(h))?.pipeline.savedHits };
}

/** Another extension's AFTER_REGEX hook that formats a message of its own while a stored one is shown. */
export async function hookNests(h) {
    applyProfile(h, { persist: true });
    h.st.setConverter('para');
    await useScripts(h, [bold()]);
    let on = false; // nothing is stored for a render such a hook was in
    const notes = [];
    h.MessageFormatter.addHook((mes, c) => {
        if (!on) return mes;
        on = false;
        notes.push(h.st.messageFormatting('note **n**', 'Char', false, false, c.messageId));
        on = true;
        return mes;
    }, { stage: h.MessageFormatter.stage.AFTER_REGEX });
    h.st.setState({ chat: [msg('**a**'), msg('**b**')] });
    const out = [shownAll(h)];
    on = true;
    out.push(shownAll(h), shownAll(h));
    return { out, notes };
}

/** A pattern that does not compile until a chat variable is set: the message is formatted anew once it is. */
export async function untilSet(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [script({ findRegex: '/({{getvar::end}}/g', substituteRegex: 1, replaceString: '[$1]', markdownOnly: true })]);
    h.st.setState({ chat: [msg('ab')] });
    const out = [shown(h, 0), shown(h, 0)];
    await settle(h);
    for (const end of ['a)', '', 'b)']) {
        h.st.variables.end = end;
        out.push(shown(h, 0), shown(h, 0));
        await settle(h);
    }
    // added while its variable is empty, to a chat that is shown and stored
    h.st.setState({ chat: [msg('a **cat** and a dog')] });
    await useScripts(h, [bold()]);
    out.push(shown(h, 0));
    await settle(h);
    await useScripts(h, [bold(), script({ findRegex: '{{getvar::whole}}', substituteRegex: 1, replaceString: '[late]', markdownOnly: true })]);
    for (const whole of ['', '/dog/g']) {
        h.st.variables.whole = whole;
        out.push(shown(h, 0));
        await settle(h);
    }
    return out;
}

/** Find patterns whose macros change, and which come to equal another script's: each keeps its own replacement. */
export async function changingFinds(h) {
    const pairs = [
        [{ findRegex: '/{{getvar::a}}x/g', substituteRegex: 1 }, { findRegex: '/y{{getvar::b}}/g', substituteRegex: 1 }, 'yx'],
        [{ findRegex: '/\\{{{getvar::k}}\\}/g', substituteRegex: 1 }, { findRegex: '/{v}/g' }, '{v}'],
        [{ findRegex: '/{{getvar::{{getvar::n}}}}z{{getvar::a}}/g', substituteRegex: 1 }, { findRegex: '/zy/g' }, 'zy'],
        // the same flags in another order
        [{ findRegex: '/{{getvar::a}}x/ig', substituteRegex: 1 }, { findRegex: '/yx/gi' }, 'yx'],
        [{ findRegex: '/{{getvar::a}}x/ig', substituteRegex: 1 }, { findRegex: '/y{{getvar::b}}/gi', substituteRegex: 1 }, 'yx'],
        [{ findRegex: 'y/{{getvar::b}}', substituteRegex: 1 }, { findRegex: '/y\\/{{getvar::b}}/', substituteRegex: 1 }, 'y/x'],
    ];
    const out = [];
    for (const [one, other, text] of pairs) {
        for (const list of [[one, other], [other, one]]) {
            Object.assign(h.st.variables, { a: '1', b: '2', k: '3', n: '4' });
            await useScripts(h, list.map((p, i) => script({ replaceString: `[${i}]`, placement: [i ? P.USER : P.AI], ...p })));
            const run = () => out.push(h.engine.getRegexedString(text, P.AI), h.engine.getRegexedString(text, P.USER));
            run();
            Object.assign(h.st.variables, { a: 'y', b: 'x', k: 'v', n: 'q' });
            for (let k = 0; k < 3; k++) run();
        }
    }
    // a script that does not compile yet is added after the other one ran
    h.st.variables.end = '';
    const plain = script({ findRegex: '/(y)/g', replaceString: '[0]', placement: [P.USER] });
    const unset = script({ findRegex: '/({{getvar::end}}/g', substituteRegex: 1, replaceString: '[1]', placement: [P.AI] });
    const run = () => out.push(h.engine.getRegexedString('yx', P.AI), h.engine.getRegexedString('yx', P.USER));
    await useScripts(h, [plain]);
    run();
    await useScripts(h, [plain, unset]);
    run();
    h.st.variables.end = 'y)';
    for (let k = 0; k < 3; k++) run();
    return out;
}

/** Changing find patterns that can never be equal keep ③ and ⑥; a broken script without a macro keeps no message from ⑨ because of one with a changing macro. */
export async function changingApart(h) {
    Object.assign(h.st.variables, { a: 'x', b: 'y' });
    const five = () => { for (let k = 0; k < 5; k++) for (let i = 0; i < 10; i++) h.engine.getRegexedString(`${i} <x>1</x> [y: 2]`, P.AI); };
    await useScripts(h, [
        script({ scriptName: 'A', findRegex: '/<{{getvar::a}}>(.*?)<\\/{{getvar::a}}>/g', substituteRegex: 1, replaceString: '($1)' }),
        script({ scriptName: 'B', findRegex: '/\\[{{getvar::b}}: (.*?)\\]/g', substituteRegex: 1, replaceString: '<i>$1</i>' }),
    ]);
    five();
    const out = { runs: (await json(h)).rows.map(r => [r.name, r.runs, r.fastRuns > 0]).sort() };
    applyProfile(h, { persist: false });
    await useScripts(h, [
        script({ scriptName: 'Broken', findRegex: '/(x/g', markdownOnly: true }),
        bold(),
        script({ scriptName: 'Prompt', findRegex: '/<{{getvar::a}}>/g', substituteRegex: 1, promptOnly: true }),
    ]);
    h.st.setState({ chat: [msg('**a**'), msg('**b**')] });
    const n = (await json(h)).pipeline.htmlHits;
    for (let k = 0; k < 3; k++) shownAll(h);
    out.htmlHits = (await json(h)).pipeline.htmlHits - n;
    return out;
}

/** showdown writes the letters of an address as entities it picks at random: no sign of a converter with a state of its own. */
export async function addressLinks(h) {
    h.st.setConverter('para');
    let n = 0;
    const coded = (text) => [...text].map(c => (n++ % 3 ? n % 2 ? `&#${c.charCodeAt()};` : `&#x${c.charCodeAt().toString(16)};` : c)).join('');
    h.st.converter.addExtension((html) => html.replace(/\w+@\w+\.\w+/g, coded));
    const edit = (rep) => script({ id: 'tag', scriptName: 'Tag', findRegex: '/<t>/g', replaceString: rep, markdownOnly: true });
    await useScripts(h, [edit('[0]')]);
    h.st.setState({ chat: [msg('write to me@home.org'), msg('<t>')] });
    for (let k = 1; k < 8; k++) {
        shownAll(h);
        await useScripts(h, [edit(`[${k}]`)]);
    }
    return { markdown: (await json(h)).pipeline.markdown, warnings: h.warnings.filter(w => w.includes('differed')) };
}

/**
 * ⑤ opening a chat of 600 messages: the 100 SillyTavern prints are read first, the rest after they are on screen. When
 * another extension's hook changes the texts before the scripts (hook: 'all', or the character's only), their rows are
 * found with all the others.
 */
export async function longChatRead(h, { hook }) {
    applyProfile(h, { persist: true });
    h.st.power_user.chat_truncation = 100;
    if (hook) h.MessageFormatter.addHook((mes, c) => (hook === 'all' || !c.isUser ? mes + ' (h)' : mes), { stage: h.MessageFormatter.stage.BEFORE_REGEX });
    await useScripts(h, [bold()]);
    const chat = Array.from({ length: 600 }, (_, i) => msg(`${i} **b**`, i % 5 < 2 ? {} : { is_user: true, name: 'User' }));
    const id = 'long-' + h.st.chatId;
    h.st.setState({ chatId: id, chat });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    shownAll(h);
    await idbRows(h);
    h.st.setState({ chatId: id + '-other', chat: [msg('x')] });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    clearHtmlMemo();
    let whole = 0; // reads of all of a chat's rows
    const { getAll } = IDBIndex.prototype;
    IDBIndex.prototype.getAll = function () { whole++; return getAll.apply(this, arguments); };
    const hits = async (from, to) => {
        const n = (await json(h)).pipeline.savedHits;
        for (let i = from; i < to; i++) shown(h, i);
        return (await json(h)).pipeline.savedHits - n;
    };
    h.st.setState({ chatId: id, chat });
    await beforePrint(h);
    const out = { wholeBefore: whole, printed: await hits(500, 600) };
    await sleep(1500);
    return { ...out, wholeAfter: whole, older: await hits(0, 100), rows: (await idbRows(h)).length };
}

/**
 * ⑤'s count of rows and bytes, against those there are, after messages of a long chat were rendered before all its rows
 * were read: new ones, older ones that have a row (the chat is left before the rest is read), and new ones of a chat
 * left and opened again at once.
 */
export async function countsWhileReading(h) {
    applyProfile(h, { persist: true });
    h.st.power_user.chat_truncation = 100;
    await useScripts(h, [bold()]);
    const id = 'counts-' + h.st.chatId;
    const chat = Array.from({ length: 600 }, (_, i) => msg(`${i} **b**`));
    const open = async (chatId, messages) => {
        h.st.setState({ chatId, chat: messages });
        await beforePrint(h);
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    };
    const show = (from, to) => { for (let i = from; i < to; i++) shown(h, i); };
    const usage = async () => {
        await sleep(1300); // the rest of the rows is read by then
        await settle(h);
        const { dbRows, dbBytes } = (await json(h)).memo.persist;
        const rows = await idbRows(h, { all: true });
        return [[dbRows, dbBytes], [rows.length, rows.reduce((sum, r) => sum + r.n, 0)]];
    };
    await open(id, chat.slice(0, 580));
    show(0, 580);
    const out = [await usage()];
    await open(id + '-other', [msg('x')]);
    clearHtmlMemo();
    await open(id, chat);
    show(500, 600);
    out.push(await usage());
    await open(id + '-other', [msg('x')]);
    clearHtmlMemo();
    await open(id, chat);
    show(0, 50);
    await sleep(300);
    await open(id + '-other', [msg('x')]);
    out.push(await usage());
    const more = [...chat, ...Array.from({ length: 20 }, (_, i) => msg(`more ${i} **b**`))];
    await open(id, more);
    show(600, 620);
    await open(id + '-other', [msg('x')]);
    clearHtmlMemo();
    await open(id, more);
    show(600, 620);
    out.push(await usage());
    return out;
}

/** ④'s paragraph cache in a reply that repeats a heading: showdown gives the second one an id of its own (one-1). */
export async function repeatedHeading(h) {
    applyProfile(h, { streamingSkip: false, streamingParagraphCache: true, htmlMemo: false });
    h.st.setConverter('para');
    h.st.converter.addExtension((html) => {
        const seen = {};
        return html.replace(/<h4>(.*?)<\/h4>/g, (m, title) => {
            const id = title.toLowerCase();
            const n = seen[id] = (seen[id] ?? -1) + 1;
            return `<h4 id="${n ? `${id}-${n}` : id}">${title}</h4>`;
        });
    });
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('')], streamingProcessor: { messageId: 0, isFinished: false, isStopped: false } });
    await generationStart(h);
    const paras = ['# One', 'a **b** c', 'd e f', '## Two', 'g h i', '# One', 'j k l', '# One', 'm n o'];
    const out = paras.map((_, i) => {
        h.st.chat[0].mes = paras.slice(0, i + 1).join('\n\n');
        return shown(h, 0);
    });
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h, 'GENERATION_ENDED', 1);
    return { out, paragraph: (await json(h))?.pipeline.paragraph };
}

/** ④'s paragraph cache where a script takes a block out once it closes, and a comment follows, which goes with the line break before it: how many renders are split after each step. */
export async function blockGoesAway(h) {
    applyProfile(h, { streamingSkip: false, streamingParagraphCache: true, htmlMemo: false });
    h.st.setConverter('para');
    await useScripts(h, [script({ findRegex: '/<think>[\\s\\S]*?<\\/think>/g', replaceString: '', markdownOnly: true })]);
    h.st.setState({ chat: [msg('')], streamingProcessor: { messageId: 0, isFinished: false, isStopped: false } });
    await generationStart(h);
    const passes = [];
    for (const text of ['a', 'a\n\n<think>b', 'a\n\n<think>b\n\nc</think>\n\n<!-- d -->', 'a\n\n<think>b\n\nc</think>\n\n<!-- d -->\n\ne\n\nf']) {
        h.st.chat[0].mes = text;
        shown(h, 0);
        passes.push((await json(h)).pipeline.paragraph.passes);
    }
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h, 'GENERATION_ENDED', 1);
    return passes;
}

/** ⑤ busy dropping old results: a chat opened then does not wait for that. */
export async function openWhileEvicting(h) {
    applyProfile(h, { persist: true, persistMaxLen: 100000 });
    await useScripts(h, [bold()]);
    const size = 40000;
    h.st.setState({ chat: Array.from({ length: 40 }, (_, i) => msg(`${i} **b** ` + 'x'.repeat(size))) });
    shownAll(h);
    await idbRows(h);
    const next = IDBCursor.prototype.continue;
    let steps = 0;
    IDBCursor.prototype.continue = function () { // a slow disk
        steps++;
        const end = performance.now() + 30;
        while (performance.now() < end) { /* busy */ }
        return next.apply(this, arguments);
    };
    setControl(panel(), 'rpk_persistDbMaxMB', 1);
    h.st.setState({ chatId: 'evict-new', chat: [msg('new **b**')] });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    shownAll(h); // stored: over the limit now
    await until(() => steps > 2);
    h.st.setState({ chatId: 'evict-other', chat: [msg('other')] });
    const t0 = performance.now();
    await beforePrint(h);
    const waited = Math.round(performance.now() - t0);
    const at = steps;
    await sleep(300);
    return { waited, during: steps > at };
}

/** "Non-markdown strings" with a macro whose value no key holds: every render is SillyTavern's own; with a name macro the results are kept. */
export async function escapeMacro(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('**a**')] });
    const hits = async () => (await json(h)).pipeline.htmlHits;
    const out = {};
    for (const value of ['{{getvar::sep}}', '{{char}},***']) {
        h.st.power_user.markdown_escape_strings = value;
        const n = await hits();
        for (let i = 0; i < 3; i++) shown(h, 0);
        out[value] = (await hits()) - n;
    }
    h.st.power_user.markdown_escape_strings = '';
    return out;
}

/** Another extension's AFTER_REGEX hook that formats a text of its own with the display scripts gets it formatted on every render. */
export async function hookFormats(h) {
    await useScripts(h, [bold()]);
    h.MessageFormatter.addHook((mes) => mes + ' / ' + h.engine.getRegexedString('quote **q**', P.AI, { isMarkdown: true }), { stage: h.MessageFormatter.stage.AFTER_REGEX, order: 5 });
    h.st.setState({ chat: [msg('a **b**')] });
    const out = [];
    for (const htmlMemo of [true, false]) {
        applyProfile(h, { persist: true, htmlMemo });
        for (let i = 0; i < 3; i++) out.push(shown(h, 0));
    }
    return out;
}

/** ⑤ goes on storing after its database is deleted by another tab, right after it opened (while its rows are counted) included. */
export async function closedWhileCounting(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [bold()]);
    const wipe = () => new Promise(ok => { const req = indexedDB.deleteDatabase('regex_perf_kit'); req.onsuccess = req.onerror = req.onblocked = () => ok(); });
    const out = [];
    for (let round = 0; round < 3; round++) {
        await wipe(); // closed: the chat below opens it again
        h.st.setState({ chatId: `closed-${round}`, chat: Array.from({ length: 10 }, (_, i) => msg(`${round} ${i} **b**`)) });
        const opened = h.eventSource.emit(h.event_types.CHAT_CHANGED);
        const wiped = wipe(); // queued behind the opening
        await opened;
        await wiped;
        shownAll(h);
        out.push((await idbRows(h)).length);
    }
    return { out, warnings: h.warnings.filter(w => w.includes('⑤')) };
}

/** ⑨'s limit counts messages: with room for ten, ten messages are served again (each has up to three entries). */
export async function htmlMemoRoom(h) {
    applyProfile(h, { persist: false });
    setControl(panel(), 'rpk_htmlMemoMaxEntries', 10);
    await useScripts(h, [bold()]);
    h.st.setState({ chat: Array.from({ length: 10 }, (_, i) => msg(`${i} **b**`)) });
    shownAll(h);
    const n = (await json(h)).pipeline.htmlHits;
    shownAll(h);
    return (await json(h)).pipeline.htmlHits - n;
}

/** Printing a chat builds SillyTavern's context once, not once a message; a change between two prints is seen. */
export async function printContexts(h) {
    await useScripts(h, [script({ findRegex: '/@/g', replaceString: '{{char}}', markdownOnly: true })]);
    h.st.setState({ chat: Array.from({ length: 40 }, (_, i) => msg(`${i} @`)) });
    const n = h.calls.getContext;
    const out = shownAll(h).slice(-1);
    const contexts = h.calls.getContext - n;
    h.st.setState({ name2: 'Ann' });
    out.push(shown(h, 39));
    return { out, contexts };
}

/** /regexperf off takes the name in quotes too, and tells the outcome once. */
export async function offQuoted(h) {
    const scripts = [script({ scriptName: 'Alpha one', findRegex: '/alpha/g' }), script({ scriptName: 'Beta', findRegex: '/beta/g' })];
    await useScripts(h, scripts);
    const n = h.toasts.length;
    const told = await h.commands.regexperf.callback({}, 'off "Alpha one"');
    return { told, off: scripts.map(s => s.disabled), toasts: h.toasts.slice(n) };
}

/** ⚡ follows its message when an earlier one is deleted, and goes nowhere once the message is gone. */
export async function spikeMoved(h) {
    applyProfile(h, { htmlMemo: false, persist: false, memo: false });
    await useScripts(h, [slowScript()]);
    const chat = [msg('one'), msg('two'), msg('@'.repeat(30), { send_date: '2026-12-01T10:00:00.000Z' })];
    h.st.setState({ chat });
    shown(h, 2);
    const at = async () => [panel(true).querySelector('.rpk-spike').dataset.mesid ?? null, (await json(h)).rows[0].spike.messageId];
    const out = { before: await at() };
    chat.splice(0, 1);
    out.deleted = await at();
    chat.unshift(msg('zero'));
    chat[2].mes = 'edited';
    out.edited = await at();
    chat.splice(2, 1, msg('another'));
    out.gone = await at();
    return out;
}

/** The chips in the Regex list: a script that was never timed (its message came from ⑨) claims no time. */
export async function chipUntimed(h) {
    applyProfile(h, { persist: false });
    const s = bold();
    await useScripts(h, [s]);
    $('#saved_regex_scripts').append(`<div class="regex-script-label" id="${s.id}"><div class="regex_script_name">Bold</div></div>`);
    pinLists();
    h.st.setState({ chat: [msg('**b**')] });
    shown(h, 0);
    const chip = () => document.querySelector('.rpk-chip')?.textContent ?? null;
    await until(chip);
    const timed = chip();
    await h.commands.regexperf.callback({}, 'reset');
    shown(h, 0);
    await until(() => !chip(), 1500);
    return { timed, served: chip() };
}

/** The table's badges stay in reach beside a long script name, in a wide and a narrow panel. */
export async function longName(h, opts) {
    const many = !!opts?.many; // every mark at once: a pattern that backtracks, turned off by ⑧ after one long run
    applyProfile(h, { htmlMemo: false, persist: false, memo: false, ...(many ? { breaker: true, breakerMs: 20, breakerCount: 1 } : {}) });
    await useScripts(h, [{ ...slowScript(), scriptName: '[Hide] Remove the thinking block of every reply', ...(many ? { findRegex: '/@(?:(\\w+\\s?)+:)?/g' } : {}) }]);
    h.st.setState({ chat: [msg('@'.repeat(30))] });
    shown(h, 0);
    if (many) await h.commands.regexperf.callback({}, 'stress');
    const root = panel(true);
    root.querySelector('.inline-drawer-content').style.display = 'block';
    const out = {};
    for (const width of [900, 330]) {
        root.style.width = width + 'px';
        const badges = [...root.querySelectorAll('#rpk_table tbody .rpk-badge')];
        root.querySelector('.rpk-table-wrap').scrollIntoView({ block: 'center' }); // not the badge: that would scroll it into its own cell
        out[width] = badges.filter((badge) => {
            const { left, right, top, bottom } = badge.getBoundingClientRect();
            return document.elementFromPoint((left + right) / 2, (top + bottom) / 2) === badge;
        }).map(b => b.textContent);
    }
    return out;
}

/** Without the MessageFormatter hooks (SillyTavern 1.15 to 1.18) the name-macro options work, and can be turned off. */
export async function noHooksOptions() {
    const root = panel();
    return Object.fromEntries(['rpk_memoStatic', 'rpk_fastPathStatic', 'rpk_htmlMemo', 'rpk_persist'].map(id => [id, root.querySelector('#' + id).disabled]));
}

// ---- 0.13.0 ----

/**
 * ↻: a script whose macro can change between two renders keeps every render it matched out of ⑤ and ⑨. The table, the
 * summary and the reports name it with the renders that could not be stored; a measurement leaves the count alone.
 */
export async function cacheBlockers(h) {
    applyProfile(h, { persist: false });
    await useScripts(h, [
        script({ scriptName: 'Bold', findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true }),
        script({ scriptName: 'Dice', findRegex: '/\\[d\\]/g', replaceString: '{{match}} {{random::1::2}} of {{user}}', markdownOnly: true }),
    ]);
    h.st.setState({ chat: [msg('a **b** c'), msg('roll [d] here'), msg('plain')] });
    const render = (i) => h.st.messageFormatting(h.st.chat[i].mes, h.st.chat[i].name, false, false, i);
    for (let round = 0; round < 3; round++) for (let i = 0; i < 3; i++) render(i);
    const j = await json(h);
    const root = panel(true);
    const badge = (name) => [...rowOf(root, name).querySelectorAll('.rpk-badge')].find(b => b.textContent === '↻')?.title ?? null;
    const out = {
        unstored: j.pipeline.unstored,
        rows: Object.fromEntries(j.rows.map(x => [x.name, [x.unstored, x.changingMacros]])),
        badges: { Bold: badge('Bold'), Dice: badge('Dice') },
        summary: [...root.querySelectorAll('#rpk_summary p')].map(p => p.textContent).find(text => text.includes('stored nothing')) ?? null,
        text: (await report(h)).split('\n').find(l => l.includes('stored nothing')) ?? null,
        warnings: j.rows.find(x => x.name === 'Dice').warnings,
        hits: j.pipeline.htmlHits,
    };
    await h.commands.regexperf.callback({}, 'measure');
    out.afterMeasure = (await json(h)).pipeline.unstored;
    return out;
}

/** A script turned off from the table is turned back on from its dimmed row, or by /regexperf on <name>. */
export async function turnBackOn(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    await useScripts(h, [
        script({ scriptName: 'Alpha', findRegex: '/alpha/g', replaceString: 'A' }),
        script({ scriptName: 'Beta', findRegex: '/beta/g', replaceString: 'B' }),
    ]);
    const run = () => h.engine.getRegexedString('alpha beta', P.AI);
    const state = () => {
        const text = run();
        const tr = rowOf(panel(true), 'Alpha');
        return { text, past: tr.classList.contains('rpk-past'), off: !!tr.querySelector('.rpk-off'), on: !!tr.querySelector('.rpk-on'), disabled: h.extension_settings.regex.map(s => !!s.disabled) };
    };
    const out = { before: state() };
    rowOf(panel(true), 'Alpha').querySelector('.rpk-off').click();
    await sleep(30);
    out.off = state();
    rowOf(panel(true), 'Alpha').querySelector('.rpk-on').click();
    await sleep(30);
    out.on = state();
    const cmd = (arg) => h.commands.regexperf.callback({}, arg);
    out.replies = [await cmd('off Beta'), await cmd('on Beta'), await cmd('on Beta'), await cmd('on nope'), await cmd('on')];
    out.after = state();
    out.toasts = h.toasts.map(([, text]) => text).filter(text => /^Turned o/.test(text));
    return out;
}

/** A second measurement of the same chat says what changed since the one before it; another message count does not compare. */
export async function measureAgain(h) {
    await useScripts(h, [script({ scriptName: 'Bold', findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true })]);
    h.st.setState({ chat: [msg('a **b** c'), msg('d **e** f')] });
    const measure = async () => {
        await h.commands.regexperf.callback({}, 'measure');
        const m = (await json(h)).measured;
        return {
            previous: m.previous ?? null, off: m.off, on: m.on,
            shown: [...panel(true).querySelectorAll('#rpk_measure_result p')].map(p => p.textContent).filter(text => text.includes('measurement before')),
            text: (await report(h)).split('\n').filter(l => l.includes('measurement before')),
        };
    };
    const first = await measure();
    const second = await measure();
    h.st.chat.push(msg('g'));
    const third = await measure();
    return { first, second, third };
}

/** Elements for the chat's messages in #chat, as SillyTavern leaves them after printing it from message `first` on. */
function printed(h, first = 0) {
    document.getElementById('chat').innerHTML = h.st.chat.map((_, i) => `<div class="mes" mesid="${i}"><div class="mes_text"></div></div>`).slice(first).join('');
}
const measureCommand = (h) => h.commands.regexperf.callback({}, 'measure');

/** A find pattern with a changing macro beside one with a name macro only; /regex with a card's scripts that share a pattern and are not allowed. */
export async function changingBesideName(h) {
    applyProfile(h, { persist: false });
    await useScripts(h, [
        script({ scriptName: 'My name', findRegex: '/{{user}}/g', replaceString: 'ME', substituteRegex: 1, markdownOnly: true }),
        script({ scriptName: 'Mood', findRegex: '/mood={{getvar::mood}}/g', replaceString: '<b>$0</b>', substituteRegex: 1, markdownOnly: true }),
    ]);
    h.st.setState({ chat: [msg('x'), msg('mood=happy mood=sad mood=angry')] });
    const moods = [];
    for (const mood of ['happy', 'sad', 'angry', 'happy']) {
        h.st.variables.mood = mood;
        await sleep(0);
        moods.push(h.st.messageFormatting(h.st.chat[1].mes, 'Char', false, false, 1));
    }
    const twins = [script({ findRegex: '/x/g', replaceString: 'one' }), script({ findRegex: '/x/g', replaceString: 'TWIN' })];
    h.st.setState({ this_chid: 0, characters: [{ avatar: 'c.png', name: 'Char', data: { extensions: { regex_scripts: twins } } }] });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    const command = twins.map(sc => h.engine.runRegexScript(sc, 'a x b'));
    twins[0].replaceString = 'two';
    await sleep(0);
    command.push(h.engine.runRegexScript(twins[0], 'a x b'));
    return { moods, command };
}

/** "Measure on this chat": the messages on screen, as SillyTavern shows them (translations, trimmed reasoning), and nothing else. */
export async function measureShown(h) {
    applyProfile(h, { persist: false });
    await useScripts(h, [bold()]);
    h.st.power_user.trim_spaces = true;
    h.st.setState({ chat: Array.from({ length: 60 }, (_, i) => msg(`**m** ${i}`, { extra: { display_text: i % 2 ? `**shown** ${i}` : '', reasoning: 'original', reasoning_display_text: ` **why** ${i} ` } })) });
    printed(h, 40);
    for (let i = 40; i < 60; i++) {
        const { mes, extra } = h.st.chat[i];
        h.st.messageFormatting(extra.display_text || mes, 'Char', false, false, i);
        h.st.messageFormatting(extra.reasoning_display_text.trim(), '', false, false, i, {}, true);
    }
    const said = await measureCommand(h);
    const { measured, memo } = await json(h);
    return { said, messages: measured.messages, served: measured.stages.on.hits, off: measured.stages.off.hits, slowest: measured.slowest.map(x => x.i), kept: memo.html.messages, usage: panel(true).querySelector('#rpk_usage').textContent };
}

/** A pattern only ② keeps from a text it never comes back from: a measurement leaves ② on for it, as it does ⑩. */
export async function measureRisky(h) {
    await useScripts(h, [script({ scriptName: 'Summary', findRegex: '/<summary>(\\s*.*\\s*)*<\\/summary>/g', replaceString: 'x', markdownOnly: true })]);
    h.st.setState({ chat: [msg('<summary>' + 'line '.repeat(40)), msg('b')] });
    h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
    return { said: await measureCommand(h), row: (await json(h)).rows.map(x => [x.name, x.runs, x.skips]) };
}

/**
 * The messages of a measurement's slice are formatted in one go, as SillyTavern prints a chat: how often the extension
 * reads SillyTavern's script list beyond the engine's own reading for each render.
 */
export async function measureInOneGo(h) {
    applyProfile(h, { htmlMemo: false, persist: false, memo: false });
    const list = [bold()];
    await useScripts(h, list);
    h.st.setState({ chat: Array.from({ length: 200 }, (_, i) => msg(`**m** ${i}`)) });
    let reads = 0;
    let renders = 0;
    Object.defineProperty(h.extension_settings, 'regex', { get: () => { reads++; return list; }, set() {}, configurable: true });
    h.MessageFormatter.addHook((mes) => { renders++; return mes; }, { stage: h.MessageFormatter.stage.BEFORE_REGEX });
    h.st.messageFormatting('**once**', 'Char', false, false, 199);
    await sleep(0);
    reads = renders = 0;
    await measureCommand(h);
    return { reads, renders };
}

/** What the page itself does while a measurement runs stays in the stats, and an order conflict solved meanwhile stays solved. */
export async function measureBeside(h) {
    applyProfile(h, { persist: false });
    h.st.setConverter('para');
    const strip = script({ scriptName: 'Strip', findRegex: '/<x>/g', replaceString: '', markdownOnly: true });
    const scripts = [strip, script({ scriptName: 'Tagged', findRegex: '/<x>y/g', replaceString: '[y]', markdownOnly: true }), script({ scriptName: 'Input', findRegex: '/cat/g', replaceString: 'dog', placement: [P.USER] }),
        script({ scriptName: 'Slow', findRegex: '/^a/g', replaceString: 'a{{slow}}', markdownOnly: true })]; // 2 ms a render: the measurement lasts
    await useScripts(h, scripts);
    h.st.setState({ chat: Array.from({ length: 120 }, (_, i) => msg(`a <x>y b ${i} ` + 'word **b** '.repeat(60))) });
    h.st.chat.slice(0, 3).forEach((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
    const before = await json(h);
    const measuring = measureCommand(h);
    const seen = [];
    for (let k = 0; k < 5; k++) {
        await sleep(20);
        h.engine.getRegexedString(`cat ${k}`, P.USER);
        const now = await json(h);
        seen.push(now.pipeline.passes);
        if (k === 2) Object.assign(strip, { findRegex: '/<z>/g' }); // the user solves the conflict
    }
    const during = document.querySelector('.rpk-measuring') !== null;
    await measuring;
    const after = await json(h);
    return { conflicts: [before.orderConflicts.length, after.orderConflicts.length], during, passes: before.pipeline.passes, seen, input: after.rows.find(x => x.name === 'Input')?.runs ?? 0 };
}

/** Display scripts that set chat variables: a measurement, finished or stopped, leaves the variables as they were. */
export async function measureVariables(h) {
    applyProfile(h, { persist: false });
    h.st.setConverter('para');
    await useScripts(h, [script({ scriptName: 'HP', findRegex: '/<hp>(\\d+)<\\/hp>/g', replaceString: '{{setvar::hp::$1}}{{slow}}HP $1', markdownOnly: true })]);
    h.st.setState({ chat: Array.from({ length: 60 }, (_, i) => msg(`<hp>${i}</hp> ` + 'word **b** '.repeat(60))) });
    h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
    const printedTo = h.st.variables.hp;
    h.st.variables.hp = '777'; // the story went on
    await measureCommand(h);
    const finished = { ...h.st.variables };
    const stopped = measureCommand(h);
    await sleep(30);
    document.querySelector('#rpk_measure').click();
    const said = await stopped;
    return { printedTo, finished, said, stopped: { ...h.st.variables } };
}

/** The time saved: a script's first runs, which compile its pattern, say nothing of what the skipped ones would have cost. */
export async function firstRuns(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false, timeReplacer: false });
    await useScripts(h, [script({ scriptName: 'Tag', findRegex: '/<t>\\d+/g', replaceString: '' }), script({ scriptName: 'Rare', findRegex: '/<rare>/g', replaceString: '' })]);
    const realNow = performance.now.bind(performance);
    const replace = RegExp.prototype[Symbol.replace];
    let clock = realNow();
    let runs = 0;
    performance.now = () => clock;
    RegExp.prototype[Symbol.replace] = function (...args) { // the first run of a pattern takes 40 ms here, later ones 1 ms, or 0.25 ms where they find nothing
        if (this.source === '<t>\\d+') clock += !runs++ ? 40 : args[0].includes('<t>none') ? 0.25 : 1;
        if (this.source === '<rare>') clock += 40;
        return replace.apply(this, args);
    };
    try {
        const saved = async () => (await json(h)).totals.savedMs;
        for (let i = 0; i < 2; i++) h.engine.getRegexedString(`<t>${i}`, P.AI);
        const early = await saved();
        for (let i = 0; i < 20; i++) h.engine.getRegexedString(`<t>${i} more`, P.AI);
        h.engine.getRegexedString('<rare>', P.AI);
        for (let i = 0; i < 100; i++) h.engine.getRegexedString(`plain ${i}`, P.AI);
        const found = await saved();
        for (let i = 0; i < 10; i++) h.engine.getRegexedString(`<t>none ${i}`, P.AI);
        return { early, found, saved: await saved(), skips: (await json(h)).rows.map(x => [x.name, x.runs, x.skips]) };
    } finally {
        performance.now = realNow;
        RegExp.prototype[Symbol.replace] = replace;
    }
}

/** ④ while another extension's GENERATION_ENDED listener (registered before this extension, ?early=slowEnd) is at work until the next reply streams. */
export async function slowEnd(h) {
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('one'), msg('two')] });
    const stream = async (id, ticks) => {
        await generationStart(h);
        const sp = { messageId: id, isFinished: false, isStopped: false };
        h.st.setState({ streamingProcessor: sp });
        const out = [];
        for (let k = 0; k < ticks; k++) {
            h.st.chat[id].mes = `**reply** ${'x'.repeat(k)}`;
            out.push(h.st.messageFormatting(h.st.chat[id].mes, 'Char', false, false, id).includes('**'));
            if (k === 10) window.__endSlow(); // the listener is done with the first reply, in the middle of the second
            await sleep(5);
        }
        sp.isFinished = true;
        h.st.messageFormatting(h.st.chat[id].mes, 'Char', false, false, id);
        h.st.setState({ streamingProcessor: null });
        const ended = generationEnd(h); // SillyTavern does not wait for it
        return { out, ended };
    };
    await stream(0, 3);
    const { out, ended } = await stream(1, 30);
    window.__endSlow();
    await ended;
    return { rested: out.filter(Boolean).length, stored: (await json(h)).memo.html.messages };
}

/** "Auto-save Message Edits": SillyTavern formats the message in its editor at every key; the finished edit is kept as ever. */
export async function editorKeys(h) {
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('first'), msg('**b**')] });
    printed(h);
    h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, 'Char', false, false, i));
    await settle(h);
    const kept = async () => { await settle(h); const { html, persist } = (await json(h)).memo; return [html.messages, persist.entries]; };
    const before = await kept();
    const box = document.querySelector('.mes[mesid="1"] .mes_text');
    box.innerHTML = '<textarea id="curEditTextarea"></textarea>';
    const out = [];
    for (let k = 1; k <= 30; k++) out.push(h.st.messageFormatting('**typed** ' + 'k'.repeat(k), 'Char', false, false, 1));
    h.st.messageFormatting('first', 'Char', false, false, 0); // another message meanwhile
    const typing = await kept();
    box.innerHTML = '<textarea class="reasoning_edit_textarea"></textarea>'; // the reasoning has an editor of its own
    for (let k = 1; k <= 30; k++) h.st.messageFormatting('thinking ' + 'k'.repeat(k), '', false, false, 1, {}, true);
    const thinking = await kept();
    box.innerHTML = '';
    h.st.chat[1].mes = '**done**';
    h.st.messageFormatting('**done**', 'Char', false, false, 1);
    return { before, typing, thinking, done: await kept(), last: out.at(-1) };
}

/** ④ without the MessageFormatter hooks: only the streamed message rests, and one whose stream broke off is rendered again. */
export async function streamWithoutHooks(h) {
    await useScripts(h, [bold(), script({ scriptName: 'Think', findRegex: '/<think>.*?<\\/think>/g', replaceString: '', markdownOnly: true, promptOnly: true })]);
    h.st.setState({ chat: [msg('**old**'), msg('**new** text')] });
    const show = (i) => h.st.messageFormatting(h.st.chat[i].mes, 'Char', false, false, i);
    await generationStart(h);
    const sp = { messageId: 1, isFinished: false, isStopped: false };
    h.st.setState({ streamingProcessor: sp });
    const live = { streamed: show(1), older: show(0), prompt: h.engine.getRegexedString('<think>secret</think>Hello', P.AI, { isPrompt: true }) };
    const before = h.st.counters.updateMessageBlock;
    sp.isStopped = true; // the connection broke
    await generationEnd(h);
    await sleep(20);
    const broken = h.st.counters.updateMessageBlock - before;
    // a stream that finishes: its final render is SillyTavern's own
    await generationStart(h);
    const next = { messageId: 1, isFinished: false, isStopped: false };
    h.st.setState({ streamingProcessor: next });
    show(1);
    next.isFinished = true;
    const final = show(1);
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h);
    await sleep(20);
    return { live, broken, final, finished: h.st.counters.updateMessageBlock - before - broken };
}

/** A stream that breaks off: the extra render of ④ comes before SillyTavern announces the message to other extensions. */
export async function brokenStreamOrder(h) {
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('**b**')] });
    let atAnnouncement = null;
    h.eventSource.on(h.event_types.CHARACTER_MESSAGE_RENDERED, () => { atAnnouncement = h.st.counters.updateMessageBlock; });
    await generationStart(h);
    const sp = { messageId: 0, isFinished: false, isStopped: false };
    h.st.setState({ streamingProcessor: sp });
    h.st.messageFormatting('**b**', 'Char', false, false, 0);
    sp.isStopped = true; // onErrorStreaming(): the events in one go, none waited for
    const ended = generationEnd(h);
    const announced = h.eventSource.emit(h.event_types.CHARACTER_MESSAGE_RENDERED, 0, 'normal');
    await Promise.all([ended, announced]);
    await sleep(20);
    return { atAnnouncement, after: h.st.counters.updateMessageBlock };
}

/** "Last reply's prompt and save": an extension's quiet request, or a mark on the page without a generation, leaves the reply's figures alone. */
export async function quietRequest(h) {
    h.st.setState({ chat: Array.from({ length: 10 }, (_, i) => msg(`${i} cat`)) });
    await useScripts(h, [script({ scriptName: 'Cat', findRegex: '/cat/g', replaceString: 'dog', promptOnly: true }), script({ scriptName: 'Shown', findRegex: '/cat/gi', replaceString: 'dog', markdownOnly: true })]);
    applyProfile(h, { memo: false });
    const prompt = (n) => { for (let i = 0; i < n; i++) h.engine.getRegexedString(h.st.chat[i].mes, P.AI, { isPrompt: true }); };
    const runs = async () => (await json(h)).generation?.runs ?? null;
    await generationStart(h);
    prompt(10);
    await generationEnd(h);
    const reply = await runs();
    await generationStart(h, 'quiet');
    prompt(3);
    await generationEnd(h);
    const quiet = await runs();
    document.body.dataset.generating = 'true'; // /genraw lock=on
    await sleep(0);
    prompt(2);
    await generationEnd(h);
    const marked = await runs();
    // a request in the start of a reply: the page is marked again when the reply goes on
    await generationStart(h);
    await generationStart(h, 'quiet');
    prompt(3);
    await generationEnd(h);
    document.body.dataset.generating = 'true';
    await sleep(0);
    prompt(7);
    await generationEnd(h);
    const nested = await runs();
    await generationStart(h);
    for (let i = 0; i < 4; i++) h.engine.getRegexedString(h.st.chat[i].mes, P.AI, { isMarkdown: true }); // without the hooks a display run looks like any other
    await generationEnd(h);
    return { reply, quiet, marked, nested, display: await runs() };
}

/** The stutter counters: the first frame after the page was hidden is not a late one. */
export async function hiddenTab(h) {
    let r = await hideOnce(h);
    for (let k = 0; k < 4 && r.frozen; k++) r = await hideOnce(h); // a busy computer can drop frames of its own
    return r;
}
async function hideOnce(h) {
    applyProfile(h, { frameStats: true });
    await h.commands.regexperf.callback({}, 'reset');
    const real = globalThis.requestAnimationFrame;
    let held = null;
    globalThis.requestAnimationFrame = (fn) => { if (held) { held.push(fn); return 0; } return real(fn); };
    try {
        await generationStart(h);
        await sleep(80);
        held = []; // a hidden page gets no frames
        document.dispatchEvent(new Event('visibilitychange'));
        await sleep(300);
        document.dispatchEvent(new Event('visibilitychange'));
        const waiting = held;
        held = null;
        for (const fn of waiting) real(fn);
        await sleep(80);
        const { felt } = await json(h);
        await generationEnd(h);
        return { frames: felt.frames, frozen: felt.frozen };
    } finally {
        globalThis.requestAnimationFrame = real;
    }
}

/** A long chat printed in one task: all of its renders are told from the rest of the task. */
export async function longPrint(h) {
    applyProfile(h, { frameStats: true, htmlMemo: false, persist: false });
    h.st.setConverter('para');
    await useScripts(h, [bold()]);
    h.st.setState({ chat: Array.from({ length: 900 }, (_, i) => msg(`**m** ${i} ` + 'word '.repeat(20))) });
    await sleep(50);
    h.st.chat.forEach((m, i) => h.st.messageFormatting(m.mes, m.name, false, false, i));
    await sleep(300);
    return (await json(h)).felt;
}

/** An edit of the replacement alone: the row starts afresh, as it does after an edit of the pattern. */
export async function replacementEdit(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false, breaker: false });
    const s = script({ scriptName: 'Slow macro', findRegex: '/@/g', replaceString: '{{slow}}{{slow}}' });
    await useScripts(h, [s]);
    for (let i = 0; i < 25; i++) h.engine.getRegexedString(`@ ${i}`, P.AI);
    const row = async () => { const x = (await json(h)).rows[0]; return { runs: x.runs, slow: x.replacerMs > 20 }; };
    const before = await row();
    s.replaceString = 'x';
    await sleep(0);
    for (let i = 0; i < 5; i++) h.engine.getRegexedString(`@ ${i}`, P.AI);
    return { before, after: await row() };
}

/** ⚡ clicked after an earlier message was deleted, with the table as it was drawn before that. */
export async function spikeClick(h) {
    applyProfile(h, { htmlMemo: false, persist: false, memo: false });
    await useScripts(h, [slowScript()]);
    h.st.setState({ chat: [msg('one'), msg('two'), msg('@'.repeat(30), { send_date: '2026-12-01T10:00:00.000Z' }), msg('three')] });
    printed(h);
    h.st.messageFormatting(h.st.chat[2].mes, 'Char', false, false, 2);
    const badge = panel(true).querySelector('.rpk-spike');
    h.st.chat.splice(0, 1);
    printed(h);
    badge.click();
    return { marked: document.querySelector('.rpk-flash')?.getAttribute('mesid') ?? null, toast: h.toasts.at(-1)[1] };
}

/** The stopwatch is there for the scripts that format the display (and for a pattern no script has), not for the others. */
export async function stopwatches(h) {
    await useScripts(h, [bold(), script({ scriptName: 'Prompt', findRegex: '/cat/g', replaceString: 'dog', promptOnly: true }), script({ scriptName: 'Saved', findRegex: '/hat/g', replaceString: 'cap' })]);
    h.engine.getRegexedString('**b**', P.AI, { isMarkdown: true });
    h.engine.getRegexedString('cat', P.AI, { isPrompt: true });
    h.engine.getRegexedString('hat', P.AI);
    'xyz'.replace(h.engine.RegexProvider.instance.get('/y/g'), '');
    return Object.fromEntries([...panel(true).querySelectorAll('#rpk_table tbody tr[data-i]')].map(tr => [nameIn(tr), !!tr.querySelector('.rpk-measure-row')]));
}

/** Two scripts with one pattern, one of them off: only the other has a cost chip in the Regex list. */
export async function chipOfOff(h) {
    const [one, two] = [bold({ scriptName: 'One' }), bold({ scriptName: 'Two', disabled: true })];
    await useScripts(h, [one, two]);
    for (const s of [one, two]) $('#saved_regex_scripts').append(`<div class="regex-script-label" id="${s.id}"><div class="regex_script_name">${s.scriptName}</div></div>`);
    pinLists();
    for (let i = 0; i < 5; i++) h.engine.getRegexedString(`**b** ${i}`, P.AI, { isMarkdown: true });
    const chips = () => [one, two].map(s => !!document.getElementById(s.id).querySelector('.rpk-chip'));
    await until(() => chips()[0]);
    const off = chips();
    two.disabled = false;
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    h.engine.getRegexedString('**b** more', P.AI, { isMarkdown: true });
    await until(() => chips()[1]);
    const both = chips();
    two.disabled = true;
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    h.engine.getRegexedString('**b** again', P.AI, { isMarkdown: true });
    await until(() => !chips()[1], 2000);
    return { off, both, again: chips() };
}

/** The settings a device sees and what is saved of them (?memory= sets the device's memory). */
export async function deviceSettings(h) {
    const s = h.extension_settings.regex_perf_kit;
    const root = panel();
    const seen = () => ({ memo: s.memoMaxMB, html: s.htmlMemoMaxMB, sampling: s.profilerSampling, field: root.querySelector('#rpk_memoMaxMB').value });
    const out = { start: seen(), saved: JSON.parse(JSON.stringify(s)) };
    setControl(root, 'rpk_memoMaxMB', 48);
    out.set = JSON.parse(JSON.stringify(s)).memoMaxMB;
    root.querySelector('#rpk_reset_settings').click();
    await sleep(20); // the confirmation popup answers
    out.reset = seen();
    out.savedAfter = Object.keys(JSON.parse(JSON.stringify(s))).filter(k => ['memoMaxMB', 'htmlMemoMaxMB', 'profilerSampling'].includes(k));
    return out;
}

/** A character whose card brings scripts, opened while SillyTavern's own Regex extension listens too (?early=regexUi): who speaks first. */
export async function warnFirst(h) {
    const card = [script({ scriptName: 'Words', findRegex: '/(\\w+\\s?)+$/g', replaceString: 'x' })];
    h.st.setState({ this_chid: 0, characters: [{ avatar: 'card.png', name: 'Carda', data: { extensions: { regex_scripts: card } } }] });
    h.extension_settings.character_allowed_regex = [];
    const before = h.toasts.length;
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    h.preset.scripts = [script({ scriptName: 'Preset words', findRegex: '/(\\w+\\s?)+!$/g', replaceString: 'x' })];
    h.preset.name = 'Other';
    await h.eventSource.emit(h.event_types.PRESET_CHANGED, { apiId: h.preset.apiId, name: h.preset.name });
    return h.toasts.slice(before).map(([kind, m]) => `${kind}: ${m.slice(0, 40)}`);
}

/** Reading the scripts: a pattern of several variables beside another script's long word list (other flags) takes no time worth naming. */
export async function manyMacros(h) {
    const names = ['a', 'b', 'c', 'd', 'e'];
    for (const n of names) h.st.variables[n] = `name-${n}`;
    await useScripts(h, [
        script({ findRegex: `/${names.map(n => `{{getvar::${n}}}`).join('|')}/g`, replaceString: '<b>$0</b>', substituteRegex: 1 }),
        script({ findRegex: `/\\b(?:${Array.from({ length: 200 }, (_, i) => 'word' + i).join('|')})\\b/gi`, replaceString: '[$0]' }),
    ]);
    const t0 = performance.now();
    const out = h.engine.getRegexedString('name-c met WORD7', P.AI);
    return { out, ms: performance.now() - t0 };
}

/** Find patterns that do not compile until a variable or a name changes: with a depth limit, and what the panel says of them. */
export async function patternLater(h) {
    applyProfile(h, { persist: false });
    h.st.setState({ name2: 'C++', chat: [msg('first'), msg('She is happy! now'), msg('x')] });
    const mood = script({ scriptName: 'Mood', findRegex: '{{getvar::mood}}', replaceString: '<b>$0</b>', substituteRegex: 1, markdownOnly: true, minDepth: 1 });
    await useScripts(h, [mood, script({ scriptName: 'Name', findRegex: '/{{char}}!/g', replaceString: '[$0]', substituteRegex: 1, markdownOnly: true }), script({ scriptName: 'Broken', findRegex: '/(/g' })]);
    const shown1 = () => h.st.messageFormatting(h.st.chat[1].mes, 'Char', false, false, 1);
    const out = [];
    h.st.chat.pop(); // the newest message: depth 0
    out.push(shown1());
    h.st.variables.mood = 'happy';
    h.st.chat.push(msg('one more'));
    await sleep(0);
    out.push(shown1());
    h.st.chat[1].mes = 'Alice! and C++!';
    await sleep(0);
    out.push(shown1());
    h.st.setState({ name2: 'Alice' });
    await sleep(0);
    out.push(shown1());
    const j = await json(h);
    return { out, invalid: j?.invalidPatterns.map(i => i.name) ?? null, rows: j?.rows.map(x => x.name).sort() ?? null };
}

/** Reading a script runs no macro that writes a variable, and none that changes of a script the user did not allow. */
export async function readingWritesNothing(h) {
    const card = [script({ scriptName: 'Card', findRegex: '/{{setvar::seen::1}}x/g', replaceString: 'y', substituteRegex: 1 }), script({ scriptName: 'Card dice', findRegex: '/{{random::p::q}}/g', replaceString: 'y', substituteRegex: 1 })];
    h.st.setState({ this_chid: 0, characters: [{ avatar: 'c.png', name: 'Char', data: { extensions: { regex_scripts: card } } }] });
    h.extension_settings.character_allowed_regex = [];
    const own = script({ scriptName: 'Own', findRegex: '/{{setvar::own::1}}cat/g', replaceString: 'dog', substituteRegex: 1, placement: [P.USER] });
    const plain = script({ findRegex: '/a/g', replaceString: 'b' });
    await useScripts(h, [own, plain]);
    h.engine.getRegexedString('a', P.AI);
    plain.replaceString = 'c';
    await sleep(0);
    h.engine.getRegexedString('a', P.AI);
    const read = { ...h.st.variables };
    const out = h.engine.getRegexedString('a cat', P.USER);
    return { read, out, after: { ...h.st.variables } };
}

/** A changing pattern that comes to equal another one written differently, and a card's script that is not allowed, run by /regex, that has the changing one's form. */
export async function sameFormOtherString(h) {
    applyProfile(h, { persist: false });
    h.st.variables.mood = 'calm';
    await useScripts(h, [
        script({ scriptName: 'Tag', findRegex: '/<happy>/', replaceString: 'TAG', markdownOnly: true }),
        script({ scriptName: 'Mood', findRegex: '<{{getvar::mood}}>', replaceString: 'MOOD', substituteRegex: 1, markdownOnly: true }),
        script({ scriptName: 'Any', findRegex: '/{{getvar::any}}/g', replaceString: 'ANY', substituteRegex: 1 }),
    ]);
    h.st.setState({ chat: [msg('x'), msg('<happy> <happy> <calm>')] });
    const render = () => h.st.messageFormatting(h.st.chat[1].mes, 'Char', false, false, 1);
    const out = [render()];
    h.st.variables.mood = 'happy';
    await sleep(0);
    out.push(render());
    h.st.variables.mood = 'calm';
    await sleep(0);
    out.push(render());
    const card = script({ findRegex: '/zed/g', replaceString: 'one' });
    h.st.setState({ this_chid: 0, characters: [{ avatar: 'c.png', name: 'Char', data: { extensions: { regex_scripts: [card] } } }] });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    out.push(h.engine.runRegexScript(card, 'a zed'));
    card.replaceString = 'two';
    await sleep(0);
    out.push(h.engine.runRegexScript(card, 'a zed'));
    return out;
}

/** Replacements with a group beside a brace or an angle bracket: kept where no macro comes of it, SillyTavern's own output where one does. */
export async function groupBesideBracket(h, opts) {
    applyProfile(h, { persist: false, ...(opts ?? {}) });
    h.st.reseed();
    await useScripts(h, [
        script({ scriptName: 'Colour', findRegex: '/\\[c=(\\w+)\\](.*?)\\[\\/c\\]/g', replaceString: '<font color=$1>$2</font>', markdownOnly: true }),
        script({ scriptName: 'Tag', findRegex: '/\\((\\w+)\\)/g', replaceString: '<$1>', markdownOnly: true }),
        script({ scriptName: 'Brace', findRegex: '/~(.+?)~/g', replaceString: '{$1}', markdownOnly: true }),
    ]);
    h.st.setState({ name1: 'Ann', chat: [msg('x'), msg('[c=red]hot[/c]'), msg('(b) and (user)'), msg('~{random::1::2::3}~'), msg('~plain~')] });
    const out = [];
    for (let k = 0; k < 6; k++) out.push(h.st.chat.map((m, i) => (i ? h.st.messageFormatting(m.mes, 'Char', false, false, i) : '')).slice(1));
    h.st.setState({ name1: 'Bob' });
    await sleep(0);
    out.push(h.st.messageFormatting(h.st.chat[2].mes, 'Char', false, false, 2));
    return { out, hits: (await json(h))?.pipeline.htmlHits ?? null };
}

/** Streams a text into message 1 as SillyTavern does, step characters at a time; what is on screen after each update. */
async function streamText(h, text, step, reasoning = '') {
    await generationStart(h);
    const sp = { messageId: 1, isFinished: false, isStopped: false, reasoningHandler: { reasoning: '' } };
    h.st.setState({ streamingProcessor: sp });
    const live = [];
    for (let n = step; n < text.length; n += step) {
        const m = h.st.chat[1];
        m.mes = text.slice(0, n);
        sp.reasoningHandler.reasoning = reasoning.slice(0, n);
        if (reasoning) h.st.messageFormatting(reasoning.slice(0, n), '', false, false, 1, {}, true);
        live.push(h.st.messageFormatting(m.mes, 'Char', false, false, 1));
    }
    sp.isFinished = true;
    h.st.chat[1].mes = text;
    const final = h.st.messageFormatting(text, 'Char', false, false, 1);
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h);
    return { live, final };
}

/** ④ paragraph cache: a block showdown converts by a conversion of its own (nested), a construct that splits differently late in the reply, a line of full-width spaces. */
export async function lateSplits(h, { mode, text }) {
    h.st.setConverter(mode);
    h.st.setState({ chat: [msg('x'), msg('')] });
    await useScripts(h, []);
    const { live, final } = await streamText(h, text, 5);
    return { live, final, paragraph: (await json(h))?.pipeline.paragraph ?? null, warnings: h.warnings.filter(w => w.includes('paragraph cache')).length };
}

/** ④ compromise: the finished lines get what the scripts make of them with more text after them: the live text once the last line is alone being written. */
export async function finishedLines(h, { findRegex, replaceString, text }) {
    applyProfile(h, { streamingThrottle: true, streamingThrottleMs: 0 });
    await useScripts(h, [script({ findRegex, replaceString, markdownOnly: true })]);
    h.st.setState({ chat: [msg('x'), msg('')] });
    const { live, final } = await streamText(h, text, 1);
    return { last: live.at(-1), final };
}

/** The updates of a streamed reply: ④'s rested ones are no measure of the regex stage; what they cost is told apart. */
export async function streamedFigures(h) {
    h.st.setConverter('para');
    await useScripts(h, [script({ scriptName: 'Costly', findRegex: '/word/g', replaceString: '{{slow}}w', markdownOnly: true })]);
    h.st.setState({ chat: [msg('word one'), msg('')] });
    h.st.messageFormatting('word one', 'Char', false, false, 0);
    const none = (await json(h)).streamed;
    await streamText(h, 'word '.repeat(60), 5, 'thinking '.repeat(40));
    const { pipeline, streamed } = await json(h);
    const line = (await report(h)).split('\n').find(l => l.startsWith('Last reply on screen')) ?? null;
    await generationStart(h, 'quiet');
    await generationEnd(h);
    const kept = (await json(h)).streamed?.updates;
    return { none, passes: pipeline.passes, regexPct: pipeline.regexPct, streamed, line, summary: panel(true).querySelector('#rpk_summary').textContent.includes('Last reply on screen'), kept };
}

/** Lint: a repeated choice between characters ⑩ makes safe can be saved as the class ⑩ runs. */
export async function saveClass(h) {
    const [one, macro, fine] = [
        script({ scriptName: 'Block', findRegex: '/<a>(.|\\s)*<\\/a>/g', replaceString: '' }),
        script({ scriptName: 'With a macro', findRegex: '/{{user}}(.|\\n)*x/g', replaceString: '', substituteRegex: 1 }),
        script({ scriptName: 'Fine', findRegex: '/<b>[\\s\\S]*?<\\/b>/g', replaceString: '' }),
    ];
    await useScripts(h, [one, macro, fine]);
    const rows = () => [...panel(true).querySelectorAll('#rpk_lint_list li[data-rule="slow-choice"]')];
    const before = rows().map(li => [li.dataset.script, li.querySelector('.rpk-fix')?.textContent ?? null]);
    rows()[0].querySelector('.rpk-fix').click();
    await until(() => h.extension_settings.regex[0].findRegex !== '/<a>(.|\\s)*<\\/a>/g');
    return { before, saved: h.extension_settings.regex.map(s => s.findRegex), popup: h.popups.at(-1).content.includes('([\\s\\S])*'), after: rows().map(li => li.dataset.script) };
}

/** Lint "missing g": not for a pattern that marks the one place to insert at, or takes no text the second time. */
export async function lintPlaces(h) {
    const list = [['Digit', '/\\d/'], ['Opens a block', '/(?=[^_])/'], ['At the end', '/\\n?$/'], ['Quote at the end', '/"?$/'], ['Break at the end', '/(<br>)?$/']];
    await useScripts(h, list.map(([scriptName, findRegex]) => script({ scriptName, findRegex, replaceString: '<hr>' })));
    for (let i = 0; i < 6; i++) h.engine.getRegexedString(`1 one, ${i} two "three"`, P.AI);
    return (await json(h)).lint.filter(l => l.rule === 'missing-g').map(l => l.script);
}

/** Order conflicts on inputs too long to run the later pattern on: what the earlier one matched as a whole is none either. */
export async function conflictLong(h) {
    const long = 'She looks at the sea. '.repeat(250);
    const said = async () => (await json(h)).orderConflicts.map(c => [`${c.earlier} > ${c.later}`, c.confirmed]);
    const run = (text) => { for (let i = 0; i < 3; i++) h.engine.getRegexedString(`${i} ${text}`, P.AI); };
    const strip = script({ scriptName: 'Leftover tags', findRegex: '/<\\/?status>/g', replaceString: '' });
    const out = {};
    await useScripts(h, [script({ scriptName: 'Card', findRegex: '/<status>([\\s\\S]*?)<\\/status>/g', replaceString: '<div>$1</div>' }), strip]);
    run(`${long}<status>HP 3</status>`);
    out.card = await said();
    await useScripts(h, [
        script({ scriptName: 'Hide thinking', findRegex: '/<think>[\\s\\S]*?<\\/think>\\s*/g', replaceString: '' }),
        script({ scriptName: 'Window', findRegex: '/<status>\\s*([\\s\\S]*?)\\s*<\\/status>/g', replaceString: '$1' }),
    ]);
    run('<think>The <status>HP</status> comes last.</think> She smiles.');
    out.mention = await said();
    await useScripts(h, [strip, script({ scriptName: 'Window', findRegex: '/<status>\\s*([\\s\\S]*?)\\s*<\\/status>/g', replaceString: '$1' })]);
    run(`${long}<status>HP 3</status>`);
    out.real = await said();
    return out;
}

/** A script that changes the saved text takes what a display script looks for: their order in the list makes no difference. */
export async function conflictSaved(h) {
    await useScripts(h, [
        script({ scriptName: 'Strip asterisks', findRegex: '/\\*/g', replaceString: '' }),
        script({ scriptName: 'Italic', findRegex: '/\\*([^*]+)\\*/g', replaceString: '<i>$1</i>', markdownOnly: true }),
        script({ scriptName: 'No bold', findRegex: '/\\*smiles\\*/g', replaceString: 'smiles', promptOnly: true }),
    ]);
    for (let i = 0; i < 3; i++) {
        const mes = h.engine.getRegexedString(`${i} She *smiles* and waves.`, P.AI);
        h.st.setState({ chat: [msg(mes)] });
        h.st.messageFormatting(mes, 'Char', false, false, 0);
        h.engine.getRegexedString(`${i} She *smiles* and waves.`, P.AI);
        h.engine.getRegexedString(mes, P.AI, { isPrompt: true, depth: 0 });
    }
    const root = panel(true);
    return {
        conflicts: (await json(h)).orderConflicts.map(({ earlier, later, count, saved }) => ({ earlier, later, count, saved })),
        advice: [...root.querySelectorAll('#rpk_summary p')].map(p => p.textContent).find(text => text.includes('as it is saved')) ?? null,
        report: (await report(h)).includes('"Strip asterisks" takes what "Italic" looks for out of the message as it is saved: 3 times'),
    };
}

/** ⑪: the runs its worker is told of, by script and text length. */
export async function watchedRuns(h) {
    applyProfile(h, { boost: false });
    const told = [];
    const { Worker } = globalThis;
    globalThis.Worker = class { postMessage(data) { if (data.run) told.push(data.run); } terminate() {} };
    const root = panel(true);
    setControl(root, 'rpk_freezeGuard', false);
    setControl(root, 'rpk_freezeGuard', true);
    globalThis.Worker = Worker;
    await useScripts(h, [
        script({ scriptName: 'One repeat', findRegex: '/<a>([\\s\\S]*?)<\\/a>/g', replaceString: '$1' }),
        script({ scriptName: 'Three', findRegex: '/<a>\\s*([\\s\\S]*?)\\s*<\\/a>/g', replaceString: '$1' }),
        script({ scriptName: 'Four', findRegex: '/<a>\\s*(.*?)\\s*\\|\\s*(.*?)\\s*<\\/a>/g', replaceString: '$1' }),
        script({ scriptName: 'Many', findRegex: '/<a>\\s*(.*?)\\s*\\|\\s*(.*?)\\s*\\|\\s*(.*?)\\s*<\\/a>/g', replaceString: '$1' }),
        script({ scriptName: 'Marked', findRegex: '/<a>(\\w+\\s?)+:/g', replaceString: '$1' }),
    ].map(s => ({ ...s, markdownOnly: true })));
    const out = [0, 25, 120].map((n) => {
        told.length = 0;
        // each script on the text as it is, not on what the one before made of it
        for (const s of h.extension_settings.regex) h.engine.runRegexScript(s, `<a>x | y | z</a> <a>w: ${'She waits. '.repeat(n)}`);
        return told.map(run => run.name);
    });
    setControl(root, 'rpk_freezeGuard', false);
    setControl(root, 'rpk_freezeGuard', true);
    return out;
}

/** Several scripts whose find patterns hold a changing macro, beside plain ones: each has its own row, and only they are to blame for what ⑤ and ⑨ cannot store. */
export async function changingRows(h) {
    const [place, rival] = ['place', 'rival'].map(name => script({ scriptName: name, findRegex: `/{{getvar::${name}}}/g`, replaceString: name.toUpperCase(), substituteRegex: 1, markdownOnly: true }));
    await useScripts(h, [bold(), place, rival, script({ scriptName: 'Never', findRegex: '/zzz/g', replaceString: 'z', markdownOnly: true })]);
    const out = [];
    for (const [a, b] of [['sea', 'hill'], ['cave', 'lake']]) {
        Object.assign(h.st.variables, { place: a, rival: b });
        h.st.setState({ chat: Array.from({ length: 3 }, (_, i) => msg(`**${i}** from the ${a} to the ${b}`)) });
        out.push(shownAll(h));
        await sleep(0);
    }
    const root = panel(true);
    if (!root) return { out };
    const { rows, pipeline } = await json(h);
    return {
        out, rows: rows.map(r => [r.name, r.runs, r.matched, r.unstored]).sort(), unstored: pipeline.unstored,
        stopwatches: ['Bold', 'place', 'rival', 'Never'].map(name => !!rowOf(root, name).querySelector('.rpk-measure-row')),
        said: [...root.querySelectorAll('#rpk_summary p')].map(p => p.textContent).find(text => text.includes('stored nothing')) ?? null,
    };
}

/** A script ⑪ found frozen in the last session, turned off in its row and on again. */
export async function frozenRow(h) {
    let worker = null;
    const { Worker } = globalThis;
    globalThis.Worker = class { constructor() { worker = this; } postMessage() {} terminate() {} };
    const root = panel(true);
    setControl(root, 'rpk_freezeGuard', false);
    setControl(root, 'rpk_freezeGuard', true);
    globalThis.Worker = Worker;
    const words = script({ scriptName: 'Words', findRegex: '/(\\w+\\s?)+:/g', replaceString: 'x', markdownOnly: true });
    await useScripts(h, [words]);
    worker.onmessage({ data: { key: '(\\w+\\s?)+:\0g', src: words.findRegex, name: 'Words', ids: [words.id], len: 60, messageId: 0 } });
    const buttons = () => { const row = rowOf(panel(true), 'Words'); return row && [...row.querySelectorAll('.rpk-off, .rpk-on')].map(b => b.classList.contains('rpk-off') ? 'off' : 'on').join(); };
    const out = [buttons()];
    for (const cls of ['.rpk-off', '.rpk-on']) {
        rowOf(panel(true), 'Words').querySelector(cls).click();
        await sleep(50);
        out.push(buttons(), h.extension_settings.regex[0].disabled);
    }
    return out;
}

/** Notes of runs that froze the page, read after an update: 0.13.0's (without the text's beginning) of a pattern ⑩ cures by now and of one it does not, and one of this version. Which scripts run, and whose note is taken back. */
export async function olderNotes(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    let worker = null;
    const forgotten = [];
    const { Worker } = globalThis;
    globalThis.Worker = class { constructor() { worker = this; } postMessage({ forget }) { if (forget) forgotten.push(forget); } terminate() {} };
    const root = panel(true);
    setControl(root, 'rpk_freezeGuard', false);
    setControl(root, 'rpk_freezeGuard', true);
    globalThis.Worker = Worker;
    const fields = (tag) => `<${tag}>\\s*` + 'abcdefghij'.replace(/./g, '$&:\\s*(.*)\\n') + `<\\/${tag}>`;
    const list = [
        script({ scriptName: 'Window', findRegex: `/${fields('w')}/g`, replaceString: 'W', markdownOnly: true }),
        script({ scriptName: 'Words', findRegex: '/(\\w+\\s?)+:!/g', replaceString: 'D', markdownOnly: true }),
        script({ scriptName: 'New', findRegex: `/${fields('n')}/g`, replaceString: 'N', markdownOnly: true }),
    ];
    await useScripts(h, list);
    const note = (s, more = {}) => worker.onmessage({ data: { key: s.findRegex.slice(1, -2) + '\0g', src: s.findRegex, name: s.scriptName, ids: [s.id], len: 300, messageId: 0, ...more } });
    note(list[0]);
    note(list[1]);
    note(list[2], { head: '<n>', chat: null });
    const window = (tag) => `<${tag}>\n` + 'abcdefghij'.replace(/./g, '$&: x\n') + `</${tag}>`;
    return { shown: h.engine.getRegexedString(`${window('w')} | one two:! | ${window('n')}`, P.AI, { isMarkdown: true }).split(' | ').map(part => part.slice(0, 3)), forgotten: forgotten.map(key => key.slice(0, 3)) };
}

/** A script ⑪ keeps off, turned on with the panel's power button (off and on) and with /regexperf on: whether it runs then. */
export async function frozenOn(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    let worker = null;
    const { Worker } = globalThis;
    globalThis.Worker = class { constructor() { worker = this; } postMessage() {} terminate() {} };
    const root = panel(true);
    setControl(root, 'rpk_freezeGuard', false);
    setControl(root, 'rpk_freezeGuard', true);
    globalThis.Worker = Worker;
    const words = script({ scriptName: 'Words', findRegex: '/(\\w+\\s?)+:/g', replaceString: 'x', markdownOnly: true });
    await useScripts(h, [words]);
    h.st.setState({ chat: [msg('one two: three')] });
    const freeze = () => worker.onmessage({ data: { key: '(\\w+\\s?)+:\0g', src: words.findRegex, name: 'Words', ids: [words.id], len: 60, messageId: 0 } });
    const runs = async () => { await sleep(50); return shown(h, 0).startsWith('x'); };
    freeze();
    const out = [await runs()];
    for (const cls of ['.rpk-off', '.rpk-on']) {
        rowOf(panel(true), 'Words').querySelector(cls).click();
        await sleep(50);
    }
    out.push(await runs());
    freeze();
    for (let i = 0; i < 2; i++) out.push(await runs(), await h.commands.regexperf.callback({}, 'on Words'));
    return [...out, await runs()];
}

/** The stress test and the check of a card's scripts, where a find pattern holds a macro that is not evaluated: its shape is tested all the same. */
export async function unreadPatterns(h) {
    const card = [script({ scriptName: 'Card dice', findRegex: '/{{random::p::q}}(\\w+\\s?)+$/g', substituteRegex: 1 })];
    h.st.setState({ this_chid: 0, characters: [{ avatar: 'd.png', name: 'Dora', data: { extensions: { regex_scripts: card } } }] });
    h.extension_settings.character_allowed_regex = [];
    const n = h.toasts.length;
    await useScripts(h, [script({ scriptName: 'Own', findRegex: '/{{setvar::own::1}}(a+)+$/g', substituteRegex: 1 })]);
    const toast = h.toasts.slice(n).map(([, text]) => text).find(text => text.includes('Dora')) ?? null;
    await h.commands.regexperf.callback({}, 'stress');
    return { toast, slow: (await json(h)).stress.filter(r => r.slow).flatMap(r => r.scripts).sort(), variables: { ...h.st.variables } };
}

/** ④ without the MessageFormatter hooks: what SillyTavern formats of the streamed message is not always the chat's text. */
export async function streamedForms(h) {
    applyProfile(h, { memo: false });
    const [shared, placement] = ['/\\bnew\\b/g', [P.AI, P.REASONING]]; // a prompt script has the first one's pattern too
    await useScripts(h, [script({ findRegex: shared, replaceString: 'NEW', placement, markdownOnly: true }), script({ findRegex: shared, replaceString: 'NEW', placement: [...placement], promptOnly: true }), bold({ placement: [...placement] })]);
    Object.assign(h.st.power_user, { user_prompt_bias: 'Sure: ', show_user_prompt_bias: false }); // hidden from the shown text
    h.st.setState({ chat: [msg('x'), msg('Sure: **a** new day', false, { extra: { reasoning: '**th' } })] });
    await generationStart(h);
    h.st.setState({ streamingProcessor: { messageId: 1, isFinished: false, isStopped: false, reasoningHandler: { reasoning: '**think** new ' } } });
    const show = (text, reasoning) => h.engine.getRegexedString(text, reasoning ? P.REASONING : P.AI, { isMarkdown: true, depth: 0 });
    const live = { text: show('Sure: **a** new day'), withoutPrefix: show('**a** new day'), reasoning: show('**think** new', true), other: show('**another** new one') };
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h);
    return live;
}

/** Replies that say nothing of a stream: one that came in a single piece, and a measurement beside a swipe. */
export async function fewUpdates(h) {
    h.st.setConverter('para');
    await useScripts(h, [bold()]);
    h.st.setState({ chat: Array.from({ length: 60 }, (_, i) => msg(`**${i}** ` + 'word '.repeat(200))) });
    const line = async () => (await report(h)).split('\n').find(l => l.startsWith('Last reply on screen')) ?? null;
    const stream = async (updates) => {
        await generationStart(h, 'swipe');
        const sp = { messageId: 59, isFinished: false, isStopped: false };
        h.st.setState({ streamingProcessor: sp });
        for (let k = 1; k <= updates; k++) {
            h.st.chat[59].mes = 'word '.repeat(k * 20);
            h.st.messageFormatting(h.st.chat[59].mes, 'Char', false, false, 59);
            await sleep(20);
        }
        sp.isFinished = true;
        h.st.messageFormatting(h.st.chat[59].mes, 'Char', false, false, 59);
        h.st.setState({ streamingProcessor: null });
        await generationEnd(h);
    };
    await stream(1);
    const one = await line();
    const measuring = measureCommand(h);
    await sleep(0);
    await stream(6);
    return { one, measured: await measuring, updates: (await json(h)).streamed.updates };
}

/** The toasts about a card's scripts while they are turned off and on, and once another one is added. */
export async function toldOnce(h) {
    const card = ['Words', 'Plain', 'More'].map((scriptName, i) => script({ scriptName, findRegex: ['/(\\w+\\s?)+$/g', '/a/g', '/(a+)+$/g'][i], replaceString: 'x', disabled: i === 2 }));
    h.st.setState({ this_chid: 0, characters: [{ avatar: 'once.png', name: 'Once', data: { extensions: { regex_scripts: card } } }] });
    const told = async () => {
        const n = h.toasts.length;
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        return h.toasts.slice(n).flatMap(([, text]) => /risk: ([^.;]*)/.exec(text)?.[1].split(', ') ?? []);
    };
    const out = [await told()];
    card[1].disabled = true;
    out.push(await told());
    card[1].disabled = false;
    out.push(await told());
    card[2].disabled = false;
    out.push(await told());
    return out;
}

/** Two chats, one of which sets the variable a find pattern holds: opened in turns. */
export async function variableChats(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    await useScripts(h, [bold(), script({ scriptName: 'Hero', findRegex: '/\\b{{getvar::hero}}\\b/g', replaceString: 'HERO', substituteRegex: 1, markdownOnly: true })]);
    const out = [];
    for (const hero of ['Mina', '', 'Mina', '', 'Mina']) {
        h.st.variables.hero = hero;
        h.st.setState({ chat: Array.from({ length: 12 }, (_, i) => msg(`**${i}** ${i % 3 ? 'Mina' : 'nobody'} waves`)) });
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        out.push(shownAll(h));
    }
    return { out, faults: (await json(h))?.faults?.count ?? 0 };
}

/** {$1} completes a macro where the group is one in single braces: never kept. In a message without one it completes none: kept. */
export async function completedMacros(h, beside) {
    const braces = { findRegex: '/\\[(.*?)\\]/g' };
    const own = script({ scriptName: 'Braces', ...braces, replaceString: '{$1}', markdownOnly: true });
    const others = {
        none: [], changing: [script({ scriptName: 'Word', findRegex: '/{{getvar::word}}/g', replaceString: 'w', substituteRegex: 1, promptOnly: true })],
        shared: [script({ scriptName: 'Hide', ...braces, replaceString: '', promptOnly: true })], card: [],
    }[beside];
    if (beside === 'card') {
        h.st.setState({ this_chid: 0, characters: [{ avatar: 'b.png', name: 'Char', data: { extensions: { regex_scripts: [script({ scriptName: 'Card', ...braces, replaceString: 'card' })] } } }] });
        h.extension_settings.character_allowed_regex = [];
    }
    await useScripts(h, [own, ...others]);
    h.st.setState({ chat: [msg('x'), msg('HP [{getvar::hp}] left'), msg('a [smile] here')] });
    const out = [];
    const served = [0, 0];
    for (const hp of ['5', '5', '4']) {
        h.st.variables.hp = hp;
        await sleep(0);
        for (const i of [1, 2]) {
            const before = (await json(h))?.pipeline.htmlHits ?? 0;
            const text = shown(h, i);
            if (i === 1) out.push(text);
            if (hp === '5' && out.length === 2) served[i - 1] = ((await json(h))?.pipeline.htmlHits ?? 0) - before;
        }
    }
    return { out, served };
}

/** The user's own scripts beside a card's script that is not allowed and could, by its form, be any pattern. */
export async function besideUnallowed(h) {
    applyProfile(h, { htmlMemo: false, persist: false });
    const card = [script({ scriptName: 'Card word', findRegex: '/{{getvar::word}}/g', replaceString: 'w', substituteRegex: 1 })];
    h.st.setState({ this_chid: 0, characters: [{ avatar: 'n.png', name: 'Char', data: { extensions: { regex_scripts: card } } }] });
    h.extension_settings.character_allowed_regex = [];
    await useScripts(h, [bold()]);
    h.st.setState({ chat: Array.from({ length: 5 }, (_, i) => msg(`**${i}** and **more**`)) });
    shownAll(h);
    await h.commands.regexperf.callback({}, 'reset');
    shownAll(h);
    const again = (await json(h)).rows.find(r => r.name === 'Bold');
    h.st.setState({ chat: Array.from({ length: 5 }, (_, i) => msg(`**${i}** other **text**`)) });
    shownAll(h);
    shownAll(h);
    return { hits: again.hits, fast: (await json(h)).rows.find(r => r.name === 'Bold').fastRuns };
}

/** A replacement with {{newline}} and a name: what is kept of it, and whether the row says that it cannot be. */
export async function newlineMacro(h) {
    await useScripts(h, [script({ scriptName: 'Line', findRegex: '/=(\\w+)=/g', replaceString: '{{user}}: <b>$1</b>{{newline}}end', markdownOnly: true })]);
    h.st.setState({ chat: ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map(w => msg(`=${w}=`)) }); // ⑥ checks its first runs
    applyProfile(h, { htmlMemo: false, persist: false });
    await sleep(0);
    const out = [shown(h, 0), shown(h, 0)];
    applyProfile(h, { htmlMemo: true, persist: false, memo: false });
    await sleep(0);
    out.push(...shownAll(h), ...shownAll(h));
    const j = await json(h);
    const row = j?.rows.find(r => r.name === 'Line');
    return { out, kept: row && { hits: row.hits, fast: row.fastRuns > 0, html: j.pipeline.htmlHits, marked: row.changingMacros.length > 0 } };
}

/** A reply whose every update finishes a paragraph, one whose paragraphs begin with full-width blanks: what was converted and sanitized, in characters. */
export async function fastReply(h) {
    h.st.setConverter('para');
    await useScripts(h, []);
    h.st.setState({ chat: [msg('hi'), msg('...')] });
    const { counters } = h.st;
    const out = [];
    const stream = async (texts) => {
        const from = { ...counters };
        await generationStart(h);
        h.st.setState({ streamingProcessor: { messageId: 1, isFinished: false, isStopped: false } });
        for (const text of texts) {
            h.st.chat[1].mes = text;
            out.push(shown(h, 1));
        }
        h.st.setState({ streamingProcessor: null });
        await generationEnd(h);
        return [counters.converterChars - from.converterChars, counters.sanitizeChars - from.sanitizeChars];
    };
    const line = (k) => `"Line ${k} of a talk," she says.`;
    const talk = await stream(Array.from({ length: 30 }, (_, k) => Array.from({ length: k + 1 }, (_, i) => line(i)).join('\n\n')));
    let text = line(0);
    const novel = [text];
    for (let k = 1; k < 8; k++) for (const more of ['\n\n\u3000\u3000', line(k), ' And on.']) novel.push(text += more);
    await stream(novel);
    return { out, talk, paragraph: (await json(h))?.pipeline.paragraph };
}

/** Two scripts with one find pattern, a card's and the user's own: the row's runs as the character comes and goes, and once the first is edited. */
export async function sharedRow(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    const own = bold();
    await useScripts(h, [own]);
    const card = { avatar: 'c.png', name: 'Char', data: { extensions: { regex_scripts: [script({ scriptName: 'Card', findRegex: own.findRegex, replaceString: '', promptOnly: true })] } } };
    h.extension_settings.character_allowed_regex = ['c.png'];
    h.st.setState({ chat: Array.from({ length: 4 }, (_, i) => msg(`**${i}**`)) });
    const runs = [];
    const print = async () => {
        await sleep(0);
        shownAll(h);
        runs.push((await json(h)).rows.find(r => r.name.includes('Bold')).runs);
    };
    for (const characters of [[card], [], [card]]) {
        h.st.setState({ this_chid: characters.length ? 0 : undefined, characters });
        await print();
    }
    own.replaceString = '<strong>$1</strong>';
    await print();
    return runs;
}

/** "Measure on this chat" with a pattern ② keeps from a long run of blanks, where it would take many seconds. */
export async function measureBlanks(h) {
    await useScripts(h, [bold(), script({ scriptName: 'Breaks', findRegex: '/\\s*\\n?\\s*<br\\s*\\/?>/gi', replaceString: '\n', markdownOnly: true })]);
    h.st.setState({ chat: [msg('**a**' + ' '.repeat(4000) + 'b'), msg('**c** short')] });
    const t0 = performance.now();
    const text = await measureCommand(h);
    return { ms: performance.now() - t0, measured: text.startsWith('Rendered') || /\d ms/.test(text) };
}

/** What is said of a script once it is turned off in the table, with nothing run since: its chip, the summary's line on changing macros; and ⑨'s count. */
export async function afterTurningOff(h) {
    const [prompt, dice] = [script({ scriptName: 'Prompt', findRegex: '/word/g', replaceString: 'w', promptOnly: true }), script({ scriptName: 'Dice', findRegex: '/roll/g', replaceString: '{{random::1::2}}', markdownOnly: true })];
    await useScripts(h, [prompt, dice]);
    for (const s of [prompt, dice]) $('#saved_regex_scripts').append(`<div class="regex-script-label" id="${s.id}"><div class="regex_script_name">${s.scriptName}</div></div>`);
    pinLists();
    const root = panel(true);
    h.st.setState({ chat: [msg('a roll'), msg('no word', false, { extra: { reasoning: 'thinking of it' } }), msg('plain')] });
    shownAll(h);
    h.st.messageFormatting('thinking of it', '', false, false, 1, {}, true);
    h.engine.getRegexedString('a word', P.AI, { isPrompt: true, depth: 0 });
    const chip = () => !!document.getElementById(prompt.id).querySelector('.rpk-chip');
    const said = () => root.querySelector('#rpk_summary').textContent.includes('stored nothing');
    await until(() => chip() && said());
    const before = [chip(), said()];
    for (const name of ['Prompt', 'Dice']) {
        rowOf(root, name).querySelector('.rpk-off').click();
        await sleep(50);
    }
    await until(() => !chip() && !said(), 4000);
    return { before, after: [chip(), said()], report: (await report(h)).includes('stored nothing'), messages: (await json(h)).memo.html.messages };
}

// ---- 0.14.0 ----

const CARD = `<div class="card">${'<span>row</span>\n'.repeat(500)}</div>`; // about 8,500 characters
/** Text display scripts add to a message: the mark, the chip, the summary and the reports; also in a chat served from ⑤, once it was measured. */
export async function addedText(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false, streamingSkip: false });
    const scripts = [
        script({ scriptName: 'Card', findRegex: '/\\[card\\]/g', replaceString: CARD, markdownOnly: true }),
        script({ scriptName: 'Small', findRegex: '/\\*\\*(.+?)\\*\\*/g', replaceString: '<b>$1</b>', markdownOnly: true }),
        script({ scriptName: 'Cut', findRegex: '/<x>[\\s\\S]*?<\\/x>/g', replaceString: '', markdownOnly: true }),
        script({ scriptName: 'Prompt', findRegex: '/plain/g', replaceString: 'p'.repeat(5000), promptOnly: true }),
    ];
    await useScripts(h, scripts);
    $('#saved_regex_scripts').append(`<div class="regex-script-label" id="${scripts[0].id}"><div class="regex_script_name">Card</div></div>`);
    pinLists();
    h.st.setState({ chat: [msg('a [card] here'), msg(`**b** <x>${'gone '.repeat(900)}</x>`), msg('plain'), msg('[card] and **c**')] });
    shownAll(h);
    h.st.chat.forEach(m => h.engine.getRegexedString(m.mes, P.AI, { isPrompt: true, depth: 0 }));
    // the last message streams in: its updates are not whole messages
    await generationStart(h);
    h.st.setState({ streamingProcessor: { messageId: 3, isFinished: false, isStopped: false } });
    for (const text of ['[card]', '[card] [card]', '[card] [card] [card]']) {
        h.st.chat[3].mes = text;
        h.st.messageFormatting(text, 'Char', false, false, 3);
    }
    h.st.setState({ streamingProcessor: null });
    await generationEnd(h, 'GENERATION_ENDED', 4);
    const chip = () => document.getElementById(scripts[0].id).querySelector('.rpk-chip')?.textContent ?? '';
    await until(() => chip().includes('+'), 5000);
    const root = panel(true);
    const rows = Object.fromEntries((await json(h)).rows.map(r => [r.name, r.addedChars]));
    const marks = (name) => [...rowOf(root, name)?.querySelectorAll('.rpk-badge') ?? []].filter(b => b.textContent.startsWith('+')).map(b => b.textContent);
    const line = [...root.querySelectorAll('#rpk_summary p')].find(p => p.textContent.includes('add a lot of text'))?.textContent ?? null;
    return { rows, card: CARD.length, marks: Object.fromEntries(scripts.map(s => [s.scriptName, marks(s.scriptName)])), chip: chip(), line, text: await report(h) };
}

/** A chat served from ⑤ runs no script: what they add is known once the chat was measured, whose other figures leave no trace. */
export async function addedOnceMeasured(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [script({ scriptName: 'Card', findRegex: '/\\[card\\]/g', replaceString: CARD, markdownOnly: true })]);
    h.st.setState({ chat: [msg('a [card] here'), msg('b')] });
    shownAll(h);
    await settle(h);
    h.engine.RegexProvider.instance.clear();
    await h.commands.regexperf.callback({}, 'reset');
    shownAll(h);
    const row = async () => { const r = (await json(h)).rows[0]; return { runs: r.runs, bypassed: r.bypassed, added: r.addedChars > 8000 }; };
    const before = await row();
    await measureCommand(h);
    return { before, after: await row() };
}

/** Scripts whose find pattern costs SillyTavern 2 ms of macros a message: the render without them, and without one of them, is without those. */
export async function measureMacros(h) {
    applyProfile(h, { persist: false });
    await useScripts(h, [1, 2].map(i => script({ scriptName: 'M' + i, findRegex: `/{{slow}}tag${i}/g`, replaceString: 'x', substituteRegex: 1, markdownOnly: true })));
    h.st.setState({ chat: Array.from({ length: 20 }, (_, i) => msg(`message ${i}`)) });
    printed(h);
    shownAll(h);
    await measureCommand(h);
    const { off, bare, stages } = (await json(h)).measured;
    const root = panel(true);
    rowOf(root, 'M1').querySelector('.rpk-measure-row').click();
    await until(() => rowOf(root, 'M1').querySelector('.rpk-row-ms'));
    return { off, bare, regex: stages && [stages.off.regex, stages.bare.regex], row: parseFloat(rowOf(root, 'M1').querySelector('.rpk-row-ms').textContent.replace('−', '-')) };
}

/** "Measure on this chat" also renders without any display script: what they cost in all, of it the regex stage. */
export async function measureBare(h) {
    applyProfile(h, { persist: false });
    h.st.setConverter('para');
    await useScripts(h, [script({ scriptName: 'Card', findRegex: '/\\[card\\]/g', replaceString: CARD, markdownOnly: true })]);
    const chat = Array.from({ length: 30 }, (_, i) => msg(`message ${i} [card]`));
    h.st.setState({ chat });
    printed(h);
    const text = await measureCommand(h);
    const m = (await json(h)).measured;
    const root = panel(true);
    return { text, off: m.off, bare: m.bare, stages: m.stages, slowest: m.slowest, verdict: [...root.querySelectorAll('#rpk_measure_result .rpk-verdict')].map(p => p.textContent), leaked: JSON.stringify(m).includes(h.st.chatId), same: h.st.chat.every((x, i) => x.mes === `message ${i} [card]`) };
}

/** A click on one of the slowest messages goes there, also after one before it was deleted; not once it is gone itself. */
export async function slowestClick(h) {
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('first'), msg('second'), msg(`the long one ${'**word** '.repeat(4000)}`), msg('last')] });
    printed(h);
    await measureCommand(h);
    const root = panel(true);
    const links = () => [...root.querySelectorAll('#rpk_measure_result .rpk-goto')];
    const scrollIntoView = Element.prototype.scrollIntoView;
    const went = [];
    Element.prototype.scrollIntoView = function () { went.push(this.getAttribute('mesid')); };
    const click = () => {
        const n = h.toasts.length;
        links()[0].click();
        return h.toasts.slice(n).map(([, text]) => text);
    };
    try {
        const first = { said: click(), went: went.splice(0) };
        h.st.chat.splice(0, 1);
        printed(h);
        const moved = { said: click(), went: went.splice(0) };
        h.st.chat.splice(1, 1);
        printed(h);
        const gone = { said: click(), went: went.splice(0) };
        return { links: links().map(a => a.textContent), first, moved, gone };
    } finally {
        Element.prototype.scrollIntoView = scrollIntoView;
    }
}

/** Where scripts are kept: the table's column, sorting by it, the time by source in the summary and the reports. */
export async function sources(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    const slow = (name, tag, props = {}) => script({ scriptName: name, findRegex: `/${tag}/g`, replaceString: '{{slow}}', markdownOnly: true, ...props });
    h.extension_settings.character_allowed_regex = ['c.png'];
    h.extension_settings.preset_allowed_regex = { [h.preset.apiId]: [h.preset.name] };
    h.preset.scripts = [slow('From preset', 'pp'), script({ scriptName: 'Twin P', findRegex: '/tt/g', replaceString: 'T', markdownOnly: true })];
    h.st.setState({ this_chid: 0, characters: [{ avatar: 'c.png', name: 'Char', data: { extensions: { regex_scripts: [slow('From card', 'cc')] } } }] });
    await useScripts(h, [slow('My own', 'gg'), script({ scriptName: 'Twin G', findRegex: '/tt/g', replaceString: 'T', markdownOnly: true })]);
    h.st.setState({ chat: [msg('gg pp pp pp cc cc tt'), msg('gg pp pp pp cc cc tt')] });
    shownAll(h);
    const root = panel(true);
    const column = () => [...root.querySelectorAll('#rpk_table tbody tr')].map(tr => [nameIn(tr), tr.querySelector('.rpk-col-src').textContent]);
    root.querySelector('th[data-col="src"]').click();
    const sorted = column();
    const data = await json(h);
    return {
        sorted,
        line: [...root.querySelectorAll('#rpk_summary p')].map(p => p.textContent).find(text => text.includes('By source')) ?? null,
        report: (await report(h)).split('\n').find(l => l.startsWith('By source')) ?? null,
        ms: data.totals.msBySource,
        total: data.totals.totalMs,
        data: Object.fromEntries(data.rows.map(r => [r.name, r.sources])),
        csv: (await h.commands.regexperf.callback({}, 'csv')).split('\r\n').slice(1).map(l => l.split(',').slice(1, 3)),
    };
}

/** Lint: HTML written into the text SillyTavern saves; the fix ticks "Alter Chat Display" of that script alone. */
export async function savedHtml(h) {
    const box = (name, find, props = {}) => script({ scriptName: name, findRegex: find, replaceString: '<div class="b">$1</div>', ...props });
    const scripts = [
        box('Saved', '/\\[(.+?)\\]/g'),
        box('Shown', '/\\{(.+?)\\}/g', { markdownOnly: true }),
        box('Sent', '/~(.+?)~/g', { promptOnly: true }),
        box('World', '/%(.+?)%/g', { placement: [P.WI] }),
        box('Dice', '/#(.+?)#/g', { replaceString: '<div>{{random::1::2}}</div>' }), // rolled once, when it is saved: shown only, it would roll at every render
        box('Plain', '/=(.+?)=/g', { replaceString: '*$1*' }),
        box('Twin saved', '/_(.+?)_/g'),
        box('Twin sent', '/_(.+?)_/g', { promptOnly: true }),
    ];
    await useScripts(h, scripts);
    h.st.setState({ chat: [msg('x')] });
    const root = panel(true);
    const found = () => lintOf(root).filter(l => l.rule === 'saved-html').map(l => l.script);
    const before = found();
    const n = h.popups.length;
    for (const name of before) {
        [...root.querySelectorAll('#rpk_lint_list li[data-rule="saved-html"]')].find(li => li.dataset.script === name).querySelector('.rpk-fix').click();
        await sleep(40);
        panel(true);
    }
    return {
        before,
        asked: h.popups.slice(n).map(p => $('<div>').html(p.content).text()),
        ticked: scripts.filter(s => s.markdownOnly).map(s => s.scriptName),
        after: found(),
        saved: h.engine.getRegexedString('[a]', P.AI),
        shown: h.engine.getRegexedString('[a]', P.AI, { isMarkdown: true }),
    };
}
/** The question of that fix: of a pattern that finds something in its own HTML, and of one that does not. */
export async function savedHtmlQuestion(h) {
    const say = (name, find, replaceString) => script({ scriptName: name, findRegex: find, replaceString });
    await useScripts(h, [
        say('Quotes', '/"(.+?)"/g', '<span class="say">"$1"</span>'),
        say('Level', '/Level (\\d+)/g', '<span class="level">Level $1</span>'),
        say('Match', '/word/g', '<span class="mark">{{match}}</span>'),
        say('Stars', '/\\*(.+?)\\*/g', '<span class="s">$1</span>'),
        say('Risky', '/((a+)+)"/g', '<span class="x">$1</span>'),
    ]);
    const items = () => [...panel(true).querySelectorAll('#rpk_lint_list li[data-rule="saved-html"]')];
    const asked = {};
    for (const name of items().map(li => li.dataset.script)) {
        const n = h.popups.length;
        items().find(li => li.dataset.script === name).querySelector('.rpk-fix').click();
        await until(() => h.popups.length > n);
        asked[name] = $('<div>').html(h.popups[n].content).text();
        await sleep(20);
    }
    return asked;
}
/** The lint list as the panel shows it. */
const lintOf = (root) => [...root.querySelectorAll('#rpk_lint_list li[data-rule]')].map(li => ({ rule: li.dataset.rule, script: li.dataset.script, fix: li.querySelector('.rpk-fix')?.textContent ?? null }));

/**
 * Stored results after the user is renamed, the persona's description edited and the character renamed: every render as
 * SillyTavern's, and how many of the six messages were served. how: 'html' (⑨), 'saved' (⑤'s HTML), 'text' (⑤ with ⑨ off).
 */
export async function namesInResults(h, how) {
    applyProfile(h, { persist: how !== 'html', htmlMemo: how !== 'text', memo: false });
    h.st.setState({ name1: 'Ann', name2: 'Cat' });
    await useScripts(h, [
        bold(),
        script({ scriptName: 'Me', findRegex: '/@me/g', replaceString: '<u>{{user}}</u>', markdownOnly: true }),
        script({ scriptName: 'Trim', findRegex: '/\\((.+?)\\)/g', replaceString: '[$1]', trimStrings: ['{{user}}'], markdownOnly: true }),
        script({ scriptName: 'Made', findRegex: '/#(\\{\\w+\\})#/g', replaceString: '{$1}', markdownOnly: true }), // completes {{user}}
        script({ scriptName: 'Broken', findRegex: '/~{{user}}/g', substituteRegex: 1, replaceString: '!', promptOnly: true }), // not for the display: the names in it do not matter
    ]);
    h.st.setState({ chat: [msg('**plain**'), msg('@me **here**'), msg('a **{{user}}** b'), msg('code {{user}} outside'), msg('#{user}# made'), msg('(Ann and Bob)')] });
    const steps = [];
    const served = async () => { const j = await json(h); return j ? (how === 'text' ? j.totals.persistHits : j.pipeline.htmlHits) : 0; };
    const print = async (name) => {
        await sleep(0);
        const before = await served();
        const out = shownAll(h);
        await settle(h);
        steps.push([name, out, await served() - before]);
        if (how === 'saved') clearHtmlMemo(); // only ⑤ can serve the next print
    };
    await print('first');
    await print('again');
    h.st.setState({ name1: 'Bob' });
    await print('user renamed');
    h.st.power_user.persona_description = 'tall';
    await print('persona edited');
    h.st.setState({ name2: 'Dog' });
    await print('character renamed');
    h.st.power_user.persona_description = '';
    return steps;
}

/** A display script whose pattern only compiles with one of two names: the messages are made again once it does. */
export async function nameThatCompiles(h) {
    applyProfile(h, { persist: true });
    h.st.setState({ name1: '(' });
    await useScripts(h, [script({ findRegex: '/<{{user}}>/g', substituteRegex: 1, replaceString: '[me]', markdownOnly: true })]);
    h.st.setState({ chat: [msg('a <Ann> b')] });
    const out = [shown(h, 0), shown(h, 0)];
    await settle(h);
    h.st.setState({ name1: 'Ann' });
    await sleep(0);
    out.push(shown(h, 0), shown(h, 0));
    h.st.setState({ name1: '(' });
    await sleep(0);
    out.push(shown(h, 0));
    return out;
}

/** The scripts whose runs ⑪'s worker is told of, on a short and on a long text that holds what each of them looks for. */
export async function watchedShapes(h, finds) {
    const told = [];
    const { Worker } = globalThis;
    globalThis.Worker = class { postMessage(data) { if (data.run) told.push(data.run.name); } terminate() {} };
    const root = panel(true);
    setControl(root, 'rpk_freezeGuard', false);
    setControl(root, 'rpk_freezeGuard', true);
    globalThis.Worker = Worker;
    const scripts = finds.map(findRegex => script({ scriptName: findRegex, findRegex, replaceString: '', markdownOnly: true }));
    await useScripts(h, scripts);
    const out = [20, 120].map((n) => {
        told.length = 0;
        for (const s of scripts) h.engine.runRegexScript(s, `<br> | "a" [[b]] Age: x <status>1</status> **c** ${'She waits. '.repeat(n)}`);
        return [...told];
    });
    setControl(root, 'rpk_freezeGuard', false);
    setControl(root, 'rpk_freezeGuard', true);
    return out;
}

/** A window of fields: a reply that has them all, and one whose values are aligned and whose last line is missing (SillyTavern alone never comes back from it). */
export async function alignedWindow(h, { find, fields }) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    await useScripts(h, [script({ scriptName: 'Window', findRegex: find, replaceString: `$10 ${fields.map((_, i) => `$${i + 1}`).join(', ')}`, markdownOnly: true })]);
    const values = ['Ann', '27', 'calm', 'the harbour', 'rain', 'a grey coat', 'fine', '12 silver', '19:40', 'He is late.'];
    const window = (pad) => '[Status]\n' + fields.map((f, i) => `${f}:`.padEnd(pad) + values[i] + '\n').join('');
    const run = (text) => h.engine.getRegexedString(text, P.AI, { isMarkdown: true });
    const out = { whole: run(window(18) + '[End]') + run(window(0) + '[End]') };
    if (!h.commands.regexperf) return out;
    const { postMessage } = Worker.prototype;
    Worker.prototype.postMessage = function (...args) { out.watched ||= !!args[0]?.run; return postMessage.apply(this, args); };
    out.text = window(18) + 'He looks up. [End]';
    const t0 = performance.now();
    out.lacking = run(out.text);
    out.ms = performance.now() - t0;
    h.st.setState({ chat: [msg(out.text), msg(out.text)] });
    out.measured = /^This chat \(2 messages/.test(await measureCommand(h));
    Worker.prototype.postMessage = postMessage;
    out.boosted = (await json(h)).rows[0].boostedRuns;
    out.stress = {};
    for (const how of ['on', 'off']) {
        applyProfile(h, { boost: how === 'on' });
        await h.commands.regexperf.callback({}, 'stress');
        out.stress[how] = (await json(h)).stress.filter(r => r.slow).flatMap(r => r.scripts);
    }
    return out;
}

/** The lint's rows for patterns ⑩ rewrites, and the one with shared blanks saved. */
export async function sharedBlanks(h) {
    await useScripts(h, [
        script({ scriptName: 'Loop', findRegex: '/(?:- *(.*)\\n)+<end>/g' }), script({ scriptName: 'Choice', findRegex: '/<a>(.|\\s)*<\\/a>/g' }),
        script({ scriptName: 'Unmarked', findRegex: '/a: *(.*)\\nb: *(.*)\\n/g' }),
        ...[6, 7].map(n => script({ scriptName: `Window of ${n}`, findRegex: `/${'abcdefg'.slice(0, n).replace(/./g, '$&:\\s*(.*)\\n')}/g` })),
    ]);
    const root = panel(true);
    const rows = [...root.querySelectorAll('#rpk_lint_list li[data-rule]')];
    const out = { rows: rows.map(li => [li.dataset.script, li.dataset.rule, li.querySelector('.rpk-fix')?.textContent]) };
    rows[0]?.querySelector('.rpk-fix')?.click();
    await until(() => h.extension_settings.regex[0].findRegex.includes('(?!'));
    return { ...out, saved: h.extension_settings.regex[0].findRegex };
}

/**
 * Other extensions that run copies of the listed scripts in ways of their own: a loop over the lists that asks each script's
 * placement as SillyTavern's does ({...script} shares that array), and a macro that runs one inside a render.
 */
export async function ownLoops(h) {
    const brackets = script({ scriptName: 'Brackets', findRegex: '/\\[(.*?)\\]/g', replaceString: '<b>$1</b>', markdownOnly: true });
    const named = script({ scriptName: 'Named', findRegex: '/{{char}}/g', replaceString: '<i>name</i>', substituteRegex: 1, markdownOnly: true });
    await useScripts(h, [brackets, named, script({ scriptName: 'Caller', findRegex: '/@/g', replaceString: '{{getvar::draft}}', markdownOnly: true })]);
    const { getRegexedString, runRegexScript } = h.engine;
    const text = `A [bracket] of ${h.st.name2}`;
    const out = [];
    const list = async () => {
        out.push(getRegexedString(text, P.AI, { isMarkdown: true }));
        await sleep(0);
    };
    for (let i = 0; i < 4; i++) await list();
    for (const change of [{ replaceString: '($0)' }, { trimStrings: ['a'] }, {}]) {
        out.push([brackets, named].reduce((s, one) => (one.placement.includes(P.AI) ? runRegexScript({ ...one, ...change }, s) : s), text));
        await sleep(0);
        await list();
    }
    Object.defineProperty(h.st.variables, 'draft', { configurable: true, enumerable: true, get: () => runRegexScript({ ...brackets, replaceString: '{$1}' }, 'one [bracket]') });
    try {
        h.st.setState({ chat: [msg('one [bracket] and @'), msg('@ of one [bracket]')] });
        out.push(...shownAll(h), ...shownAll(h));
    } finally {
        delete h.st.variables.draft;
    }
    return out;
}

/** The scripts the stress test names. */
export async function stressNames(h, finds) {
    await useScripts(h, finds.map(findRegex => script({ scriptName: findRegex, findRegex, replaceString: '', markdownOnly: true })));
    await h.commands.regexperf.callback({}, 'stress');
    return (await json(h)).stress.filter(run => run.slow).flatMap(run => run.scripts);
}

/**
 * What other extensions call: runRegexScript() with an edited copy of a script in the lists, right after the script itself, and
 * get() with a replacement of their own. The lists' own runs before and after are cached as ever.
 */
export async function callers(h) {
    const display = script({ scriptName: 'Brackets', findRegex: '/\\[(.*?)\\]/g', replaceString: '<b>$1</b>', markdownOnly: true });
    const both = script({ scriptName: 'Names', findRegex: '/@name/g', replaceString: '{{char}}+{{user}}', markdownOnly: true, promptOnly: true });
    const saved = script({ scriptName: 'Saved', findRegex: '/colou?r/gi', replaceString: 'hue' });
    const escaped = script({ scriptName: 'Escaped', findRegex: '/\\{x\\}/g', substituteRegex: 1, replaceString: 'X' });
    const off = script({ scriptName: 'Off', findRegex: '/zzz/g', replaceString: 'ZZZ', disabled: true });
    await useScripts(h, [display, both, saved, escaped, off]);
    const { getRegexedString, runRegexScript, RegexProvider } = h.engine;
    const text = 'A [bracket] and [two], @name, moon, Color {x} zzz.';
    const own = () => [getRegexedString(text, P.AI, { isMarkdown: true }), getRegexedString(text, P.AI, { isPrompt: true, depth: 0 }), getRegexedString(text, P.AI)];
    const out = [...own(), ...own(), ...own(), ...own(), ...own()]; // the first runs of ⑥ are checked, the later ones are not
    const hits = async () => (await json(h))?.totals.hits ?? 0;
    const before = await hits();
    for (const copy of [{ replaceString: '<i>$1</i>' }, { trimStrings: ['two'] }, {}]) out.push(runRegexScript(display, text), runRegexScript({ ...display, ...copy }, text), runRegexScript({ ...structuredClone(display), ...copy }, 'a new [text]'));
    out.push(runRegexScript({ ...both, replaceString: '({{user}})' }, text), runRegexScript({ ...saved, replaceString: 'tint' }, text), runRegexScript({ ...off, disabled: false, replaceString: 'on' }, text));
    let mine = await hits();
    own(); // the last script asked is off: a copy of it, turned on, is no script of the lists
    mine = await hits() - mine;
    out.push(runRegexScript({ ...off, disabled: false }, text));
    const get = () => RegexProvider.instance.get(display.findRegex);
    out.push(text.replace(get(), (_, g) => `{${g}}`), text.replace(get(), 'S($1)'), text.replaceAll(get(), (_, g) => g.toUpperCase()));
    // the RegExp after a replace, found or not, starts again from 0
    for (const s of ['none here', text]) {
        const re = get();
        re.exec(text);
        s.replace(re, '');
        out.push(re.lastIndex);
    }
    const foreign = await hits() - before - mine;
    out.push(...own());
    return { out, foreign, own: mine > 0, saved: JSON.stringify(h.extension_settings.regex).includes('includes'), copied: Object.hasOwn(structuredClone(display).placement, 'includes') };
}

/** SillyTavern 1.15 to 1.17: a chat printed right after a reply streamed; how long the panel says opening it took. */
export async function printAfterReply(h) {
    await useScripts(h, [script({ scriptName: 'Saved', findRegex: '/a/g', replaceString: 'b' })]);
    await sleep(1100); // the burst before is over
    await generationStart(h);
    for (let i = 0; i < 12; i++) {
        h.engine.getRegexedString('a reply that goes on ' + i, P.AI);
        await sleep(60);
    }
    await generationEnd(h, 'GENERATION_ENDED', 1);
    for (let i = 0; i < 5; i++) h.engine.getRegexedString('a message ' + i, P.AI, { isMarkdown: true });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    return (await json(h)).pipeline.loadMs;
}

/** A legacy marker whose brackets are two groups' and whose letters stand between them follows a rename. */
export async function betweenGroups(h, profile) {
    applyProfile(h, profile);
    h.st.setState({ name2: 'Cat', chat: [msg('<npc> waves')] });
    await useScripts(h, [script({ findRegex: '/(<)npc(>)/g', replaceString: '$1char$2', markdownOnly: true }), script({ findRegex: '/(<)me(>)/g', replaceString: '$1user$2' })]);
    const out = [];
    for (const name of ['Cat', 'Dog']) {
        h.st.setState({ name1: name + 'fan', name2: name });
        await sleep(0);
        for (let i = 0; i < 2; i++) out.push(shown(h, 0), h.engine.getRegexedString('<me> too', P.AI));
        await settle(h);
    }
    return out;
}

/** Names that begin with a digit or hold a $, right after a group reference or a $: text, not part of the reference, with and without trim strings. */
export async function digitNames(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    const forms = ['$1{{char}}', 'cost ${{char}}', '{{match}}{{user}} $2', '$1{{user}}$2'];
    const scripts = forms.flatMap((replaceString, i) => [[], ['x'], ['{{user}}']].map((trimStrings, k) => script({ scriptName: `${replaceString} ${k}`, findRegex: `/\\[${i}${k}:(\\w+)-(\\w+)\\]/g`, replaceString, trimStrings, markdownOnly: true })));
    await useScripts(h, scripts);
    const text = forms.map((_, i) => [0, 1, 2].map(k => `[${i}${k}:oxo-pax]`).join(' ')).join(' ');
    const out = [];
    for (const [name1, name2] of [['2B', '9S'], ['$1', '1$&'], ['Ann', '3']]) {
        h.st.setState({ name1, name2, chat: [msg(text, { name: name2 })] });
        await sleep(0);
        for (let i = 0; i < 5; i++) out.push(shown(h, 0));
    }
    const rows = (await json(h))?.rows ?? [];
    return { out, fast: rows.filter(r => r.fastRuns > 0).length, disagreed: h.warnings.filter(w => w.includes('disagreed')).length };
}

// ---- 0.14.0: the stream ----

/** The reply to a request, being written: update(text) formats it as an update on screen does, end() stops it; broken: with an error, without a final render. */
async function replyUnderWay(h, id) {
    await generationStart(h);
    const sp = { messageId: id, isFinished: false, isStopped: false, reasoningHandler: { reasoning: '' } };
    h.st.setState({ streamingProcessor: sp });
    const update = (mes, reasoning = false) => {
        h.st.chat[id].gen_finished = new Date(); // a new one for each update, as in SillyTavern
        if (reasoning) sp.reasoningHandler.reasoning = mes;
        else h.st.chat[id].mes = mes;
        return h.st.messageFormatting(mes, reasoning ? '' : 'Char', false, false, id, {}, reasoning);
    };
    /** event: whether SillyTavern announces the end. */
    const end = async ({ broken = false, event = true } = {}) => {
        sp[broken ? 'isStopped' : 'isFinished'] = true;
        const final = broken ? null : update(h.st.chat[id].mes);
        const before = h.st.counters.updateMessageBlock;
        h.st.setState({ streamingProcessor: null });
        if (event) await generationEnd(h, 'GENERATION_ENDED', h.st.chat.length);
        else await until(() => h.st.counters.updateMessageBlock > before); // the extension looks for the end itself
        await sleep(20);
        return { final, again: h.st.counters.updateMessageBlock - before };
    };
    return { sp, update, end };
}

/**
 * Without the hooks: a script for the display and one for the prompt with one pattern, a script for both, then another for
 * the display. An extension's request goes out while the reply streams, built from what there is of it.
 */
export async function twinsWithoutHooks(h) {
    const plan = '/<plan>.*?<\\/plan>/g';
    await useScripts(h, [
        script({ scriptName: 'Hide', findRegex: plan, replaceString: '', markdownOnly: true }), script({ scriptName: 'Not sent', findRegex: plan, replaceString: '-', promptOnly: true }),
        script({ scriptName: 'Both', findRegex: '/~(.+?)~/g', replaceString: '($1)', markdownOnly: true, promptOnly: true }), bold(),
    ]);
    h.st.setState({ chat: [msg('x'), msg('')] });
    const prompt = () => h.engine.getRegexedString(h.st.chat[1].mes, P.AI, { isPrompt: true, depth: 0 });
    const reply = await replyUnderWay(h, 1);
    const live = [reply.update('<plan>p</plan>'), reply.update('<plan>p</plan>**a** ~b~')];
    await h.eventSource.emit(h.event_types.GENERATION_AFTER_COMMANDS, 'quiet', {}, false);
    const sent = prompt();
    reply.update('<plan>p</plan>**a** ~b~ and');
    const { final, again } = await reply.end();
    return { live, sent, final, again };
}

/** Another chat of the character is opened while a reply streams: its message with the reply's number, which SillyTavern goes on to write the reply into. */
export async function otherChatMeanwhile(h) {
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('x'), msg('')] });
    const reply = await replyUnderWay(h, 1);
    reply.update('**re** and');
    h.st.setState({ chatId: h.st.chatId + '-other', chat: ['one', 'two', 'three'].map(n => msg(`old **${n}**`)) });
    const printed = shownAll(h);
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    const written = [reply.update('**reply**'), reply.update('**reply** goes on')];
    const { again } = await reply.end({ broken: true });
    return { printed, written, again, rows: (await idbRows(h)).length };
}

/** A message before the reply is deleted while it streams: SillyTavern's next update finds none with its number and the stream ends in an error. */
export async function deletedMeanwhile(h) {
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('one'), msg('two'), msg('')] });
    const made = [];
    h.MessageFormatter.addHook((mes, c) => { made.push([c.messageId, mes]); return mes; }, { stage: h.MessageFormatter.stage.AFTER_REGEX });
    const reply = await replyUnderWay(h, 2);
    reply.update('**half** of it');
    h.st.chat.splice(0, 1);
    made.length = 0;
    const { again } = await reply.end({ broken: true });
    return { again, made };
}

/** "Continue" on a message with a translation, which SillyTavern shows in its place: the stream breaks off. And a reply that does with the stop button hidden (a theme): no end is announced. */
export async function brokenContinue(h) {
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('one'), msg('**half**', { extra: { display_text: '**la mitad**' } }), msg('')] });
    const made = [];
    h.MessageFormatter.addHook((mes, c) => { made.push([c.messageId, mes]); return mes; }, { stage: h.MessageFormatter.stage.AFTER_REGEX });
    const reply = await replyUnderWay(h, 1);
    reply.update('**half** and more');
    made.length = 0;
    await reply.end({ broken: true });
    const continued = [...made];
    const next = await replyUnderWay(h, 2);
    next.update('**cut**');
    made.length = 0;
    delete document.body.dataset.generating;
    next.sp.isStopped = true;
    h.st.setState({ streamingProcessor: null });
    await sleep(20);
    return { continued, hidden: made, kept: h.st.chat[1].extra.display_text };
}

/** The last reply's figures after an impersonation, which writes into the input box only. */
export async function impersonation(h) {
    applyProfile(h, { memo: false });
    await useScripts(h, [script({ scriptName: 'Sent', findRegex: '/x/g', replaceString: 'y', promptOnly: true }), bold()]);
    h.st.setState({ chat: [msg('x'), msg('')] });
    const prompt = (n) => { for (let i = 0; i < n; i++) h.engine.getRegexedString(`x ${i}`, P.AI, { isPrompt: true }); };
    const figures = async () => { const { generation, streamed } = await json(h); return [generation?.runs, streamed?.updates]; };
    await generationStart(h);
    prompt(3);
    const reply = await replyUnderWay(h, 1);
    for (const mes of ['a', 'a b', 'a b c']) reply.update(mes);
    await reply.end();
    const before = await figures();
    await generationStart(h, 'impersonate');
    prompt(7);
    h.st.setState({ streamingProcessor: { messageId: -1, isFinished: true, isStopped: false } });
    await generationEnd(h);
    h.st.setState({ streamingProcessor: null });
    prompt(2);
    return { before, after: await figures() };
}

/**
 * A request of another extension that marks the page (/genraw lock=on) ends while a reply streams: ④ goes on and nothing
 * of the reply's states is stored. SillyTavern announces no end for the reply then. And a request that fails at once.
 */
export async function endOfAnother(h) {
    await useScripts(h, [bold(), script({ scriptName: 'Sent', findRegex: '/x/g', replaceString: 'y', promptOnly: true })]);
    h.st.setState({ chat: [msg('x'), msg('')] });
    const reply = await replyUnderWay(h, 1);
    const live = [reply.update('**a**')];
    await generationEnd(h, 'GENERATION_ENDED', 2);
    live.push(reply.update('**a** b'));
    await sleep(30);
    live.push(reply.update('**a** b **c**'));
    const { htmlStores: stored } = (await json(h)).pipeline;
    const { again } = await reply.end({ broken: true, event: false });
    const after = h.st.messageFormatting('**a** b **c**', 'Char', false, false, 1);
    // the backend refuses the next one: the event comes while its processor is still there
    await generationStart(h);
    h.st.setState({ streamingProcessor: { messageId: -1, isFinished: false, isStopped: false } });
    const ended = generationEnd(h, 'GENERATION_ENDED', 2);
    h.st.setState({ streamingProcessor: null });
    await ended;
    await sleep(30);
    const runs = async () => (await json(h)).generation?.runs ?? 0;
    const before = await runs();
    for (let i = 0; i < 5; i++) h.engine.getRegexedString(`x ${i}`, P.AI, { isPrompt: true });
    return { live, stored, again, after, counted: await runs() - before };
}

/** The last reply's figures when an extension's request (a summary) is made while the reply is prepared: the prompt goes on after it. */
export async function preparedAfterQuiet(h) {
    applyProfile(h, { memo: false });
    await useScripts(h, [script({ scriptName: 'Sent', findRegex: '/x/g', replaceString: 'y', promptOnly: true })]);
    let n = 0;
    const prompt = (times) => { for (let i = 0; i < times; i++) h.engine.getRegexedString(`x ${n++}`, P.AI, { isPrompt: true }); };
    const runs = async () => (await json(h)).generation?.runs ?? 0;
    await generationStart(h);
    prompt(2);
    await generationStart(h, 'quiet');
    prompt(3);
    await generationEnd(h);
    prompt(4); // the page is not marked any more: a reply that does not stream ends without an event
    const sent = await runs();
    await h.eventSource.emit(h.event_types.MESSAGE_RECEIVED, 1, 'normal');
    prompt(5);
    const after = await runs();
    // the next one: a slash command's message meanwhile is not the reply; once that is there, an extension makes a request of its own
    await generationStart(h);
    prompt(2);
    await h.eventSource.emit(h.event_types.MESSAGE_RECEIVED, 1, 'command');
    prompt(1);
    await h.eventSource.emit(h.event_types.MESSAGE_RECEIVED, 2, 'normal');
    await generationStart(h, 'quiet');
    prompt(3);
    await generationEnd(h);
    prompt(4);
    return { sent, after, beside: await runs() };
}

/** ③ with ④ off: what it keeps of a reply of which SillyTavern closes an open * for the moment, of its reasoning, and of three answers written at once. */
export async function statesKept(h) {
    applyProfile(h, { streamingSkip: false, htmlMemo: false, persist: false });
    await useScripts(h, [bold(), script({ scriptName: 'Thought', findRegex: '/step (\\d+)/g', replaceString: 'S$1', placement: [P.REASONING], markdownOnly: true }), script({ scriptName: 'Saved', findRegex: '/[“”]/g', replaceString: '"' })]);
    h.st.setState({ chat: [msg('x'), msg('')] });
    const entries = async () => (await json(h)).memo.entries;
    const text = 'She *nods* and **waves**, *smiles* once more. '.repeat(6);
    const reply = await replyUnderWay(h, 1);
    const from = await entries();
    for (let n = 5; n < text.length; n += 5) {
        const part = text.slice(0, n);
        reply.update('step 1, step 2'.slice(0, n), true);
        reply.update(part.split('*').length % 2 ? part : part.trimEnd() + '*');
    }
    const shownStates = await entries() - from;
    for (let n = 5; n < text.length; n += 5) for (const who of ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine']) h.engine.getRegexedString(`${who}: “${text.slice(0, n)}`, P.AI);
    const saved = await entries() - from - shownStates;
    await reply.end();
    return { shown: shownStates, saved };
}

/** ④ and scripts that take text out: a block with its tags, single characters, a block they put something in place of. */
export async function hiddenBlock(h) {
    await useScripts(h, [
        script({ scriptName: 'Plan', findRegex: '/<plan>[\\s\\S]*?<\\/plan>/g', markdownOnly: true }), script({ scriptName: 'Stars', findRegex: '/\\*/g', markdownOnly: true }),
        script({ scriptName: 'Card', findRegex: '/<x>(.*?)<\\/x>/g', replaceString: '<i>$1</i>', markdownOnly: true }),
        script({ scriptName: 'Notes', findRegex: '/<notes>[\\s\\S]*?(?:<\\/notes>|$)/g', markdownOnly: true }),
    ]);
    h.st.setState({ chat: [msg('x'), msg('')] });
    const texts = ['<plan>she le', '<plan>she leaves</plan> **Then**', '<plan>she leaves</plan> **Then** *she* le', '<x>x</x>', 'Now <notes>a thing to'];
    const reply = await replyUnderWay(h, 1);
    const live = texts.map(text => reply.update(text));
    h.st.chat[1].mes = texts[2];
    const { final } = await reply.end();
    applyProfile(h, { streamingThrottle: true, streamingThrottleMs: 0 });
    const next = await replyUnderWay(h, 1);
    for (const text of texts.slice(0, 3)) next.update(text);
    return { live, final, compromise: (await next.end()).final };
}

/** The button that clears the saved results of every chat: what it asked, and what is left. */
export async function clearAll(h, { store }) {
    if (store) {
        h.st.setState({ chatId: 'one more', chat: Array.from({ length: store }, (_, i) => msg(`more ${i} **b**`)) });
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        await settle(h);
        shownAll(h);
        await settle(h);
    }
    const before = h.toasts.length;
    panel().querySelector('#rpk_clear_all').click();
    await until(() => h.toasts.length > before, 5000);
    const asked = Number(/all chats \((\d+) results/.exec(h.popups.at(-1)?.content ?? '')?.[1] ?? 0);
    const { persist } = (await json(h)).memo;
    return { asked, left: (await idbRows(h, { all: true })).length, toast: h.toasts.at(-1)[1], memory: persist?.entries ?? 0 };
}

/** ④ paragraph cache: conversions for each update while a heading of the finished part comes again after it. */
export async function headingAgain(h) {
    h.st.setConverter('para');
    h.st.converter.addExtension((html) => { // showdown numbers a heading's id when it comes again
        const seen = {};
        return html.replace(/<h4>(.*?)<\/h4>/g, (_, title) => { const n = seen[title] = (seen[title] ?? -1) + 1; return `<h4 id="${title}${n ? '-' + n : ''}">${title}</h4>`; });
    });
    await useScripts(h, []);
    h.st.setState({ chat: [msg('x'), msg('')] });
    const reply = await replyUnderWay(h, 1);
    const out = [];
    const each = [];
    for (const mes of ['# Mood\n\nCalm.\n\n', '# Mood\n\nCalm.\n\n# Mood\nhappy', '# Mood\n\nCalm.\n\n# Mood\nhappy and', '# Mood\n\nCalm.\n\n# Mood\nhappy and well', '# Mood\n\nCalm.\n\n# Mood\nhappy and well.\n\n# Next\nyes', '# Mood\n\nCalm.\n\n# Mood\nhappy and well.\n\n# Next\nyes, more']) {
        const before = h.st.counters.makeHtml;
        out.push(reply.update(mes));
        each.push(h.st.counters.makeHtml - before);
    }
    await reply.end();
    return { out, each, hits: (await json(h))?.pipeline.paragraph.hits ?? null };
}

/** Another extension's hook after the scripts formats a note of its own, also while a reply streams (④). */
export async function noteWhileStreaming(h, profile) {
    applyProfile(h, profile);
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('x'), msg('')] });
    const notes = new Set();
    h.MessageFormatter.addHook((mes) => { notes.add(h.engine.getRegexedString('a **note**', P.AI, { isMarkdown: true })); return mes; }, { stage: h.MessageFormatter.stage.AFTER_REGEX });
    const reply = await replyUnderWay(h, 1);
    for (const mes of ['**a**', '**a**\nb', '**a**\nb\nc', '**a**\nb\nc and d']) reply.update(mes);
    await reply.end();
    return [...notes];
}

// ---- 0.14.0: beside other extensions ----

/**
 * Another extension's view of a reply as it streams (TavernHelper's template for streaming message UIs): formatted under the
 * message's number as each token comes, before SillyTavern's own update, and not again when the reply is finished.
 */
export async function viewOfReply(h, profile) {
    applyProfile(h, profile);
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('x'), msg('')] });
    const full = 'It **rains** and **pours** on.';
    const reply = await replyUnderWay(h, 1);
    let view = '';
    const live = [];
    for (let n = 4; n < full.length + 4; n += 4) {
        const text = full.slice(0, n);
        view = h.st.messageFormatting(text, 'Char', false, false, 1);
        live.push(reply.update(text));
    }
    const { final } = await reply.end();
    return { view, live, final, kept: (await json(h))?.memo.html.messages, rows: (await idbRows(h)).length };
}

/** The same for a reply that ends in a quote: SillyTavern has closed it already when the view gets the whole text. Its own updates before and after are raw. */
export async function viewOfQuote(h) {
    await useScripts(h, [bold(), script({ scriptName: 'Also', findRegex: '/<x>/g', replaceString: '+', markdownOnly: true })]);
    h.st.setState({ chat: [msg('x'), msg('')] });
    const text = 'She waves. "**Hi**, <x> you."';
    const reply = await replyUnderWay(h, 1);
    const out = [reply.update(text), h.st.messageFormatting(text, 'Char', false, false, 1), reply.update(text)];
    return [...out, (await reply.end()).final];
}

/** Edits of the persona's description that bring in or take out a macro that changes: how many of 5 messages without a name in their results are served again. */
export async function personaGainsMacro(h) {
    applyProfile(h, { persist: false });
    await useScripts(h, [bold()]);
    h.st.setState({ chat: Array.from({ length: 5 }, (_, i) => msg(`${i} **b**`)) });
    const served = [];
    for (const persona of ['A knight.', 'A knight. It is {{random}}.', 'A tall knight. It is {{random}}.', 'A knight.']) {
        h.st.power_user.persona_description = persona;
        const before = (await json(h)).pipeline.htmlHits;
        shownAll(h);
        served.push((await json(h)).pipeline.htmlHits - before);
    }
    return served;
}

/** A card's page formats a text of its own under the last message's number as the model writes it, without a reply of SillyTavern's, then two of them in turns: what ⑨ and ⑤ keep of them. */
export async function growingText(h) {
    await useScripts(h, [bold()]);
    h.st.setState({ chat: [msg('x'), msg('a **message**')] });
    shownAll(h);
    const messages = async () => (await json(h))?.memo.html.messages;
    const before = await messages();
    const text = 'A **line** of its own, and more of it. '.repeat(4);
    const out = [];
    for (let n = 3; n <= text.length; n += 3) out.push(h.st.messageFormatting(text.slice(0, n), 'Char', false, false, 1));
    out.push(h.st.messageFormatting(text.slice(0, 153), 'Char', false, false, 1));
    const kept = await messages() - before;
    for (let n = 3; n <= text.length; n += 3) out.push(...['first', 'second'].map(name => h.st.messageFormatting(`${name}: ${text.slice(0, n)}`, 'Char', false, false, 1)));
    return { out, kept, inTurns: await messages() - before - kept, rows: (await idbRows(h)).length };
}

/**
 * The last reply's figures beside requests other extensions make themselves: one announced like a reply, but without
 * SillyTavern's parameters and without an end (TavernHelper); one made, and ended, between a reply's announcement and its
 * preparation (Guided Generations).
 */
export async function requestsBeside(h) {
    applyProfile(h, { memo: false });
    await useScripts(h, [script({ scriptName: 'Sent', findRegex: '/x/g', replaceString: 'y', promptOnly: true })]);
    const prompt = (n) => { for (let i = 0; i < n; i++) h.engine.getRegexedString(`x ${i}`, P.AI, { isPrompt: true }); };
    const runs = async () => (await json(h)).generation?.runs ?? 0;
    await generationStart(h);
    prompt(5);
    await generationEnd(h);
    const out = [await runs()];
    await h.eventSource.emit(h.event_types.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
    prompt(2);
    out.push(await runs());
    await h.eventSource.emit(h.event_types.GENERATION_AFTER_COMMANDS, 'normal', { quiet_prompt: undefined }, false);
    await h.eventSource.emit(h.event_types.GENERATION_ENDED, 1); // the guide's
    document.body.dataset.generating = 'true';
    prompt(7);
    await generationEnd(h);
    out.push(await runs());
    prompt(3);
    return [...out, await runs()];
}

/** Without the hooks: a script with both boxes ticked counts for the reply's prompt; an earlier message that says what the reply says so far gets its scripts. */
export async function olderVersions(h) {
    applyProfile(h, { memo: false });
    await useScripts(h, [bold(), script({ scriptName: 'Both', findRegex: '/x/g', replaceString: 'y', markdownOnly: true, promptOnly: true })]);
    await generationStart(h);
    for (let i = 0; i < 4; i++) h.engine.getRegexedString(`x ${i}`, P.AI, { isPrompt: true });
    await generationEnd(h);
    const { runs } = (await json(h)).generation;
    h.st.setState({ chat: [msg('**nods**'), msg('')] });
    const reply = await replyUnderWay(h, 1);
    reply.update('**no');
    reply.update('**nods**');
    const earlier = shown(h, 0);
    const later = reply.update('**nods** and');
    return { runs, earlier, later, ...await reply.end() };
}

/** Two texts saved in one go, with another character's name between them. */
export async function namesInOneGo(h) {
    h.st.setState({ name2: 'Cat' });
    await useScripts(h, [script({ findRegex: '/@/g', replaceString: '{{char}}' })]);
    const out = [];
    for (const name of ['Cat', 'Dog', 'Cat']) {
        h.st.setState({ name2: name });
        out.push(h.engine.getRegexedString('hi @', P.AI));
    }
    return out;
}

// ---- 0.14.0: storage ----

/** ⑤'s count of rows and bytes while messages are stored again as the oldest rows are being dropped. */
export async function storedWhileDropping(h) {
    applyProfile(h, { persist: true, persistDbMaxMB: 1, sanitizeMemo: false });
    await useScripts(h, [bold()]);
    h.st.setState({ chat: Array.from({ length: 40 }, (_, i) => msg(`${i} **b** ` + 'x'.repeat(20000))) }); // about 40 KB a row, 26 rows in the limit
    let droppings = 0;
    const { openKeyCursor } = IDBIndex.prototype;
    IDBIndex.prototype.openKeyCursor = function (...args) {
        const req = openKeyCursor.apply(this, args);
        if (this.name === 'age' && this.objectStore.transaction.mode === 'readwrite' && ++droppings < 4) { // the oldest rows are about to go
            h.st.power_user.encode_tags = !h.st.power_user.encode_tags; // every message is made again
            shownAll(h);
        }
        return req;
    };
    shownAll(h);
    await settle(h);
    IDBIndex.prototype.openKeyCursor = openKeyCursor;
    const { dbRows, dbBytes } = (await json(h)).memo.persist;
    const rows = await idbRows(h, { all: true });
    return [[dbRows, dbBytes], [rows.length, rows.reduce((sum, r) => sum + r.n, 0)], droppings];
}

/** The same for a chat opened as its own rows, the oldest, are being dropped: it is shown before they are read, and its messages are stored anew. */
export async function openedWhileDropping(h) {
    applyProfile(h, { persist: true, persistDbMaxMB: 4, sanitizeMemo: false });
    await useScripts(h, [bold()]);
    const chatOf = (chatId, n) => ({ chatId, chat: Array.from({ length: n }, (_, i) => msg(`${chatId} ${i} **b** ` + 'x'.repeat(20000))) });
    const open = async (state) => {
        h.st.setState(state);
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        await settle(h);
    };
    const [oldest, other] = [chatOf('oldest', 20), chatOf('other', 10)];
    for (const state of [oldest, other]) {
        await open(state);
        shownAll(h);
        await settle(h);
    }
    let opened = false;
    const { openKeyCursor } = IDBIndex.prototype;
    IDBIndex.prototype.openKeyCursor = function (...args) {
        const req = openKeyCursor.apply(this, args);
        if (this.name === 'age' && this.objectStore.transaction.mode === 'readwrite' && !opened) {
            opened = true;
            h.st.setState(oldest);
            beforePrint(h);
            shownAll(h);
        }
        return req;
    };
    setControl(panel(), 'rpk_persistDbMaxMB', 1);
    h.st.setState({ chat: [...other.chat, msg('one more **b**')] });
    shownAll(h); // over the limit now
    await until(() => opened, 10000);
    await settle(h);
    IDBIndex.prototype.openKeyCursor = openKeyCursor;
    const { dbRows, dbBytes } = (await json(h)).memo.persist;
    const rows = await idbRows(h, { all: true });
    return { opened, said: [dbRows, dbBytes], there: [rows.length, rows.reduce((sum, r) => sum + r.n, 0)], own: rows.filter(r => r.chat.endsWith(':oldest')).length };
}

/** Stores 20 messages' results, and leaves the page before their moment to be written comes; and how many there are of that chat. */
export async function storeAndLeave(h) {
    applyProfile(h, { persist: true });
    await useScripts(h, [bold()]);
    // Chrome asks how much space there is at the first write in a while, and a page that is gone before the answer loses it
    h.st.setState({ chatId: 'left-before', chat: [msg('**b**')] });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    shownAll(h);
    await settle(h);
    h.st.setState({ chatId: 'left-behind', chat: Array.from({ length: 20 }, (_, i) => msg(`${i} **b**`)) });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    await settle(h);
    shownAll(h);
}
/** The same while a job on the database is under way that will not end before the page is gone. */
export async function leaveBusy(h) {
    await storeAndLeave(h);
    const { openKeyCursor } = IDBIndex.prototype;
    IDBIndex.prototype.openKeyCursor = function (...args) { // each step of a count takes long
        const req = openKeyCursor.apply(this, args);
        Object.defineProperty(req, 'onsuccess', { set() { } });
        return req;
    };
    panel().querySelector('#rpk_clear_persist').click(); // it waits for ever now
    await sleep(50);
    h.st.setState({ chatId: 'left-busy' });
    shownAll(h);
}
export async function rowsOf(h, chat) {
    return (await idbRows(h, { all: true })).filter(r => r.chat.endsWith(':' + chat)).length;
}

/** Another tab stores rows: this one's figure half a minute later, and the rows there are. */
export async function storeSome(h, { chatId, n, later = 0 }) {
    applyProfile(h, { persist: true });
    await useScripts(h, [bold()]);
    h.st.setState({ chatId, chat: Array.from({ length: n }, (_, i) => msg(`${i} **b**`)) });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    await settle(h);
    const { now } = Date;
    Date.now = () => now() + later;
    try {
        shownAll(h);
        await settle(h);
    } finally {
        Date.now = now;
    }
    return [(await json(h)).memo.persist.dbRows, (await idbRows(h, { all: true })).length];
}

/** ⑤ is off, with rows from when it was on: a chat SillyTavern deletes takes its rows along. */
export async function deletedWhileOff(h, name) {
    await h.eventSource.emit(h.event_types.CHAT_DELETED, name);
    let left = await rowsOf(h, name);
    for (let i = 0; left && i < 100; i++) {
        await sleep(20);
        left = await rowsOf(h, name);
    }
    return { left, on: h.extension_settings.regex_perf_kit.persist };
}

/** A group chat of 1100 messages, the last 100 of them printed, as SillyTavern opens it (its messages come after the announcement): whether its rows were waited for, and how many renders they served. */
export async function longGroup(h, print = 'some') {
    applyProfile(h, { persist: true });
    h.st.power_user.chat_truncation = 100;
    await useScripts(h, [bold()]);
    h.st.setState({ chatId: 'long-group', groupId: 'g1', groups: [{ id: 'g1', members: [], disabled_members: [] }], chat: [] });
    await beforePrint(h);
    const { loaded } = (await json(h)).memo.persist;
    h.st.setState({ chat: Array.from({ length: 1100 }, (_, i) => msg(`${i} **b**`)) });
    for (let i = print === 'all' ? 0 : 1000; i < 1100; i++) shown(h, i);
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    if (print === 'all') await settle(h);
    return { loaded, served: (await json(h)).pipeline.savedHits };
}
/**
 * What the opening of a chat waits for: not for a group chat's thousands of rows where ⑨ has what was printed of it;
 * and for a database that does not answer once, not for every chat.
 */
export async function waitsForRows(h) {
    applyProfile(h, { persist: true });
    h.st.power_user.chat_truncation = 100;
    h.st.setState({ groupId: 'g1', groups: [{ id: 'g1', members: [], disabled_members: [] }] });
    await useScripts(h, [bold()]);
    const id = 'group-' + h.st.chatId;
    const chat = Array.from({ length: 1100 }, (_, i) => msg(`${i} **b**`));
    const open = async (chatId, messages, group = true) => {
        h.st.setState({ chatId, chat: group ? [] : messages });
        const t0 = performance.now();
        await beforePrint(h);
        const waited = performance.now() - t0;
        h.st.setState({ chat: messages });
        await h.eventSource.emit(h.event_types.CHAT_CHANGED);
        return waited;
    };
    await open(id, chat);
    shownAll(h);
    await settle(h);
    await open(id + '-other', [msg('x')]);
    const { loaded } = (await open(id, chat), (await json(h)).memo.persist);
    await settle(h);
    const read = (await json(h)).memo.persist.entries;
    // another tab holds up the deletion of the database, and with it every opening
    h.st.setState({ groupId: undefined });
    const hold = await new Promise((ok) => { const req = indexedDB.open('regex_perf_kit'); req.onsuccess = () => ok(req.result); });
    indexedDB.deleteDatabase('regex_perf_kit');
    await sleep(100);
    const silent = [];
    for (const n of ['a', 'b', 'c']) silent.push(await open(`silent-${n}`, [msg(`${n} **b**`)], false));
    shown(h, 0);
    hold.close();
    await settle(h);
    const back = await open('silent-d', [msg('d **b**')], false);
    return { loaded, read, first: silent[0], later: Math.max(...silent.slice(1)), back, stored: await rowsOf(h, 'silent-c') };
}

// ---- 0.14.0: the figures and the panel ----

/** Runs fn with a clock that only the scripts' runs move: ms(source, text) for each. */
async function withClock(ms, fn) {
    const { now } = performance;
    const real = now.bind(performance);
    const replace = RegExp.prototype[Symbol.replace];
    let clock = real();
    performance.now = () => clock;
    RegExp.prototype[Symbol.replace] = function (...args) {
        clock += ms(this.source, String(args[0])) ?? 0;
        return replace.apply(this, args);
    };
    try {
        return await fn();
    } finally {
        performance.now = real;
        RegExp.prototype[Symbol.replace] = replace;
    }
}

/** ① times 1 run in 8 of a script past its first 1000: eight slow ones in a row, of which one is due. */
export async function slowUnsampled(h) {
    applyProfile(h, { profilerSampling: true, memo: false, htmlMemo: false, persist: false });
    await useScripts(h, [script({ scriptName: 'Word', findRegex: '/word\\d*/g', replaceString: 'w', promptOnly: true })]);
    const run = (text) => h.engine.getRegexedString(text, P.AI, { isPrompt: true });
    await withClock((source, text) => (!source.startsWith('word') ? 0 : text.startsWith('slow') ? 70 : 0.1), async () => {
        for (let i = 0; i < 1100; i++) run(`a word ${i}`);
        for (let i = 0; i < 8; i++) run(`slow word ${i}`);
    });
    const [row] = (await json(h)).rows;
    return { runs: row.runs, total: row.totalMs, max: row.maxMs, spikes: row.spikes.length, marks: [...rowOf(panel(true), 'Word').querySelectorAll('.rpk-badge')].map(b => b.textContent) };
}

/** "Macros in Find Regex": SillyTavern evaluates the pattern ({{slow}}: 2 ms) for every message, also where ② skips the run. */
export async function macroTime(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    await useScripts(h, [
        script({ scriptName: 'Costly', findRegex: '/{{slow}}zebra/g', replaceString: 'z', substituteRegex: 1, promptOnly: true }),
        script({ scriptName: 'Plain', findRegex: '/word/g', replaceString: 'w', promptOnly: true }),
    ]);
    await generationStart(h);
    for (let i = 0; i < 30; i++) h.engine.getRegexedString(`a word ${i}`, P.AI, { isPrompt: true, depth: i });
    await generationEnd(h);
    const { rows, totals, generation } = await json(h);
    const root = panel(true);
    return {
        rows: rows.map(r => [r.name, r.runs, r.skips]), ms: rows[0].totalMs, macroMs: rows[0].macroMs, plain: rows[1].macroMs, total: totals.totalMs, prompt: generation.ms, slowest: generation.slowest[0].name,
        title: rowOf(root, 'Costly').querySelector('.rpk-col-total').title, summary: root.querySelector('#rpk_summary').textContent,
    };
}

/** The lint on "Macros in Find Regex": on without a macro, and off with {{user}} in a pattern that never matched; each with its fix. */
export async function macroOption(h) {
    h.st.setState({ name1: 'Ann' });
    await useScripts(h, [
        script({ scriptName: 'Idle', findRegex: '/zebra/g', substituteRegex: 1 }), script({ scriptName: 'Used', findRegex: '/{{user}}!/g', substituteRegex: 2 }),
        script({ scriptName: 'Literal', findRegex: '/{{user}} waves/g', replaceString: '[$0]' }), script({ scriptName: 'Meant', findRegex: '/{{char}}/g', replaceString: 'the text' }),
    ]);
    const run = () => h.engine.getRegexedString('Ann waves, {{char}} does not. Ann!', P.AI);
    for (let i = 0; i < 25; i++) run();
    const rows = () => [...panel(true).querySelectorAll('#rpk_lint_list li[data-rule$="macro"], #rpk_lint_list li[data-rule$="macros"]')];
    const before = rows().map(li => [li.dataset.rule, li.dataset.script, li.querySelector('.rpk-fix')?.textContent]);
    for (const rule of ['idle-macros', 'literal-macro']) {
        rows().find(li => li.dataset.rule === rule)?.querySelector('.rpk-fix').click();
        await until(() => !rows().some(li => li.dataset.rule === rule));
    }
    return { before, after: rows().length, options: h.extension_settings.regex.map(s => s.substituteRegex), out: run(), asked: h.popups.slice(-2).map(p => p.content.replace(/<[^>]+>/g, '')) };
}

/** The lint on groups older browsers lack, and on an escaped parenthesis or a class before a tag, which are none. */
export async function groupsOrNot(h) {
    const finds = { Comment: '/\\(?<!--[\\s\\S]*?-->\\)?/g', Tags: '/\\(?<b>(.*?)<\\/b>\\)?\\s*\\(?<b>/g', Class: '/[(?<=>]/g', Behind: '/(?<=a)b/g', Twice: '/(?<n>a)|(?<n>b)/g' };
    await useScripts(h, Object.entries(finds).map(([scriptName, findRegex]) => script({ scriptName, findRegex })));
    return [...panel(true).querySelectorAll('#rpk_lint_list li[data-rule="browser-compat"]')].map(li => li.dataset.script);
}

/** A script that takes everything up to </think> out, and one for the leftover tags: no order conflict, though the first one's search is one this extension would not make on any text. */
export async function wholeBlockTaken(h) {
    await useScripts(h, [
        script({ scriptName: 'Thinking', findRegex: '/[\\s\\S]*<\\/think>\\s*/g', replaceString: '' }), script({ scriptName: 'Leftover', findRegex: '/<\\/?think>/g', replaceString: '' }),
        script({ scriptName: 'Mood off', findRegex: '/[\\s\\S]*?<mood>/', replaceString: '' }), script({ scriptName: 'Mood card', findRegex: '/<mood>(.*?)<\\/mood>/g', replaceString: 'M' }),
    ]);
    for (let i = 0; i < 6; i++) h.engine.getRegexedString(`<think>hm ${i}</think>\nShe smiles. <mood>calm</mood>`, P.AI);
    return (await json(h)).orderConflicts.map(c => [c.earlier, c.later, c.confirmed]);
}

/** Two display scripts of which the first can match nothing: the order check's look at it goes over an emoji, one character with the u flag. */
export async function emptyAtEmoji(h) {
    const out = [];
    for (const [first, second, text] of [
        ['/^[ \\t]*[-•]?[ \\t]*/gmu', '/- (.+)/g', '📍 The old pier\n- Go in\n- Wait outside'],
        ['/\\p{Emoji_Presentation}*/gu', '/📌\\s*(.+)/g', '🕯️ The room is dark.\n\n📌 She remembers the key.'],
    ]) {
        await useScripts(h, [script({ findRegex: first, replaceString: '', markdownOnly: true }), script({ findRegex: second, replaceString: '<li>$1</li>', markdownOnly: true })]);
        for (let i = 0; i < 5; i++) out.push(h.engine.getRegexedString(`${text} ${i}`, P.AI, { isMarkdown: true }));
    }
    return out;
}

const VALUES = ['Anna Kim', '23', 'female', 'barista', 'the old pier', 'light rain', 'calm', '62', 'grey coat', 'He is late again.'];
/**
 * A window whose values stand on lines of their own, where the reply goes on with sixty empty lines behind a second [Status]: the
 * searches SillyTavern does not make, for a second match (no g) and for the order check. Then what ⑪ and the stress test say of it.
 */
export async function valueLines(h) {
    const find = '\\[Status\\]' + '\\s*(.*)\\n'.repeat(10) + '\\s*\\[\\/Status\\]';
    const whole = `[Status]\n${VALUES.join('\n')}\n[/Status]`;
    const card = (flags) => script({ scriptName: 'Window', findRegex: `/${find}/${flags}`, replaceString: '<div>$1, $2</div>', markdownOnly: true });
    const gap = '\n'.repeat(60);
    let slowest = 0;
    const out = [];
    for (const [list, text] of [
        [[card('')], `She nods.\n\n${whole}\n\nShe waits.\n\n[Status]${gap}.`],
        [[script({ scriptName: 'Tags out', findRegex: '/\\[\\/?Status\\]/g', markdownOnly: true }), card('g')], `She waits.\n\n[Status]${gap}. [/Status]`],
    ]) {
        await useScripts(h, list);
        for (let i = 0; i < 5; i++) {
            const t0 = performance.now();
            out.push(h.engine.getRegexedString(`${text} ${i}`, P.AI, { isMarkdown: true }));
            slowest = Math.max(slowest, performance.now() - t0);
        }
    }
    return { out, slowest };
}

/** What is said of patterns ⑩ rewrites without taking every risk away, and of one it cures: the tooltip of the mark, the toast on a card that brings them, the lint. */
export async function curedOrNot(h) {
    const list = [
        script({ scriptName: 'Choices', findRegex: '/<choices>(?:\\s*(.+)\\n)+<\\/choices>/g' }),
        script({ scriptName: 'Form', findRegex: '/<s>' + 'abcdefghij'.replace(/./g, '$&\\s*:\\s*(.*?)\\s*\\n\\s*') + '<\\/s>/g' }),
        script({ scriptName: 'Dashes', findRegex: '/(?:- *(.+)\\n)+<end>/g' }),
    ];
    await useScripts(h, list);
    h.engine.getRegexedString('<s> <choices> - <end> a:b:c:d:e:f:g:h:i:j:\n</s></choices>', P.AI);
    const root = panel(true);
    const marks = Object.fromEntries(list.map(s => [s.scriptName, rowOf(root, s.scriptName).querySelector('.rpk-badge')?.title.match(/⑩[^.]*\./)?.[0] ?? null]));
    const lint = lintOf(root).map(l => [l.script, l.fix]);
    h.st.setState({ characters: [{ name: 'Carda', avatar: 'carda.png', data: { extensions: { regex_scripts: list } } }], this_chid: 0 });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    return { marks, lint, toast: h.toasts.map(([, m]) => m).find(m => m.startsWith('Scripts of Carda')) };
}

/** An order conflict after a script beside it is turned off, one of the two is edited (its name), and they are swapped; the messages come out of ⑨ where they can. */
export async function conflictStays(h) {
    const [first, second] = [script({ scriptName: 'Tags out', findRegex: '/<\\/?mood>/g', markdownOnly: true }), script({ scriptName: 'Card', findRegex: '/<mood>(.*?)<\\/mood>/g', replaceString: '<i>$1</i>', markdownOnly: true })];
    const beside = script({ scriptName: 'Sent', findRegex: '/zzz/g', promptOnly: true });
    await useScripts(h, [first, beside, second]);
    h.st.setState({ chat: Array.from({ length: 4 }, (_, i) => msg(`${i} <mood>calm</mood>`)) });
    const named = async () => {
        shownAll(h);
        await sleep(0);
        return (await json(h)).orderConflicts.map(c => [c.earlier, c.later]);
    };
    const out = [await named()];
    beside.disabled = true;
    out.push(await named());
    h.extension_settings.regex = [second, first, beside];
    out.push(await named());
    return out;
}

/** A group chat, in which SillyTavern lists a card's scripts only while its character writes (this_chid is set for that long): what the panel says of them between the turns, and in another chat. */
export async function groupScripts(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    const brought = [
        script({ scriptName: 'Tags out', findRegex: '/<\\/?mood>/g', markdownOnly: true }), script({ scriptName: 'Card', findRegex: '/<mood>(.*?)<\\/mood>/g', replaceString: '<i>$1</i>', markdownOnly: true }),
        script({ scriptName: 'Costly', findRegex: '/@/g', replaceString: '{{slow}}', markdownOnly: true }),
    ];
    h.extension_settings.character_allowed_regex = ['ann.png'];
    h.st.setState({
        chatId: 'group-chat', groupId: 'g1', groups: [{ id: 'g1', members: ['ann.png', 'bob.png'], disabled_members: [] }], this_chid: undefined,
        characters: [{ name: 'Ann', avatar: 'ann.png', data: { extensions: { regex_scripts: brought } } }, { name: 'Bob', avatar: 'bob.png', data: { extensions: {} } }],
        chat: Array.from({ length: 4 }, (_, i) => msg(`${i} <mood>calm</mood> **b** @`)),
    });
    await useScripts(h, [bold()]);
    const turn = async (id) => {
        h.st.setState({ this_chid: id });
        await sleep(0);
        shownAll(h);
        h.st.setState({ this_chid: undefined });
        await sleep(0);
    };
    const look = async () => {
        const root = panel(true);
        return {
            past: [...root.querySelectorAll('#rpk_table tbody tr.rpk-past')].map(nameIn).sort(), switches: [...root.querySelectorAll('#rpk_table tbody tr')].filter(tr => tr.querySelector('.rpk-off')).map(nameIn),
            slowest: /Slowest: ([^,]*),/.exec(root.querySelector('#rpk_summary').textContent)?.[1], conflicts: (await json(h)).orderConflicts.map(c => [c.earlier, c.later]),
        };
    };
    await turn(0);
    const out = [await look()];
    await turn(1);
    out.push(await look());
    h.st.setState({ chatId: 'another', groupId: undefined, groups: [], this_chid: 1 });
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    out.push(await look());
    return out;
}

/** Everything up to </think> is stripped by the second script, but the first one has taken that tag out. */
export async function tagTakenFirst(h) {
    const found = {};
    for (const [name, find] of [['tag', '/<\\/?think>/g'], ['html', '/<[^>]+>/g']]) {
        await useScripts(h, [script({ scriptName: name, findRegex: find }), script({ scriptName: 'Thinking', findRegex: '/[\\s\\S]*<\\/think>\\s*/g' })]);
        await h.commands.regexperf.callback({}, 'reset');
        for (let i = 0; i < 6; i++) h.engine.getRegexedString(`<think>She must not know ${i}.</think>\nShe smiles.`, P.AI);
        found[name] = (await json(h)).orderConflicts.map(c => [c.earlier, c.later, c.confirmed]);
    }
    return found;
}

/** The hint after a chat that took long to open: a script whose one run took most of it is named. */
export async function hintNames(h, slowOnes) {
    applyProfile(h, { loadHintMs: 100, htmlMemo: false, persist: false });
    await useScripts(h, [script({ scriptName: 'Costly', findRegex: '/@/g', replaceString: '{{slow}}', markdownOnly: true })]);
    if (slowOnes === 'before') h.engine.getRegexedString('@'.repeat(200), P.AI, { isMarkdown: true }); // the slowest run, no part of what follows
    await sleep(1100); // the burst before is over
    h.st.setState({ chatId: 'slow-chat', chat: Array.from({ length: 30 }, (_, i) => msg(slowOnes === 'one' ? (i === 7 ? '@'.repeat(70) : 'x') : '@@@')) });
    shownAll(h);
    await h.eventSource.emit(h.event_types.CHAT_CHANGED);
    return h.toasts.at(-1)?.[1] ?? null;
}

/** ⑪ with ① off: the runs its worker is told of after one that took over 50 ms. */
export async function slowWithoutProfiler(h) {
    applyProfile(h, { profiler: false, memo: false });
    const told = [];
    const { Worker } = globalThis;
    globalThis.Worker = class { postMessage(data) { if (data.run) told.push(data.run.len); } terminate() {} };
    const root = panel(true);
    setControl(root, 'rpk_freezeGuard', false);
    setControl(root, 'rpk_freezeGuard', true);
    globalThis.Worker = Worker;
    await useScripts(h, [script({ scriptName: 'Costly', findRegex: '/@/g', replaceString: '{{slow}}' })]);
    for (const text of ['@', '@'.repeat(40), '@@', '@@@']) h.engine.getRegexedString(text, P.AI);
    setControl(root, 'rpk_freezeGuard', false);
    setControl(root, 'rpk_freezeGuard', true);
    return told;
}

/** ⑪'s worker in this page and its notes, step by step: 'watch' takes hold of the worker, 'run' tells it of a run and waits until it is noted, 'ended' that it came back, 'forget' an Undo. */
export async function freezeNotes(h, step) {
    const run = { key: 'k+\0g', src: '/k+/g', name: 'K', ids: [], len: 5, head: 'kkkkk', messageId: null, chat: null };
    if (step === 'watch') {
        const { Worker } = globalThis;
        globalThis.Worker = class extends Worker { constructor(...args) { super(...args); h.watcher = this; } };
        setControl(panel(true), 'rpk_freezeGuard', false);
        setControl(panel(true), 'rpk_freezeGuard', true);
        globalThis.Worker = Worker;
        await sleep(300);
    } else {
        h.watcher.postMessage(step === 'run' ? { run } : step === 'forget' ? { forget: run.key } : {});
        await sleep(step === 'run' ? 3600 : 300);
    }
    return new Promise((ok) => { // how many notes there are
        const req = indexedDB.open('regex_perf_kit_freeze');
        req.onsuccess = () => {
            const count = req.result.objectStoreNames.contains('runs') ? req.result.transaction('runs').objectStore('runs').count() : null;
            req.result.close();
            if (count) count.onsuccess = () => ok(count.result);
            else ok(null);
        };
    });
}

/** The panel's lines on the stress test after a named pattern was mended. */
export async function mendedPattern(h) {
    await useScripts(h, [script({ scriptName: 'Bad', findRegex: '/(\\w+\\s?)+:/g' }), script({ scriptName: 'Good', findRegex: '/plain/g' })]);
    await h.commands.regexperf.callback({}, 'stress');
    const text = () => { const root = panel(true); return root.querySelector('#rpk_stress_result').textContent; };
    const before = text();
    h.extension_settings.regex[0].findRegex = '/[\\w\\s]+:/g';
    await sleep(0);
    const mended = text();
    h.extension_settings.regex = [];
    await sleep(0);
    return { before, mended, gone: text() };
}

/** The slowest script is turned off: whose share the summary, the table and the chips give then. */
export async function nextSlowest(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    const scripts = ['Slow', 'Next', 'Cheap'].map(n => script({ scriptName: n, findRegex: `/${n.toLowerCase()}\\d*/g`, replaceString: '' }));
    await useScripts(h, scripts);
    for (const s of scripts) $('#saved_regex_scripts').append(`<div class="regex-script-label" id="${s.id}"><div class="regex_script_name">${s.scriptName}</div></div>`);
    pinLists();
    await withClock((source) => ({ 'slow\\d*': 30, 'next\\d*': 9, 'cheap\\d*': 1 })[source], async () => { for (let i = 0; i < 10; i++) h.engine.getRegexedString(`slow next cheap ${i}`, P.AI); });
    const state = () => {
        const root = panel(true);
        return {
            line: /Slowest: [^.]*\./.exec(root.querySelector('#rpk_summary').textContent)?.[0], hot: [...root.querySelectorAll('tr.rpk-hot')].map(nameIn),
            chip: document.getElementById(scripts[1].id).querySelector('.rpk-chip')?.textContent.trim() ?? null,
        };
    };
    await until(() => state().chip);
    const before = state();
    rowOf(panel(true), 'Slow').querySelector('.rpk-off').click();
    await until(() => state().chip !== before.chip, 4000);
    return { before, after: state() };
}

/** ⑦ turned off: the messages it left raw are printed again, and none when it left none. */
export async function fuseOff(h) {
    applyProfile(h, { fuse: true, fuseLen: 1000, htmlMemo: false, persist: false, boost: false });
    await useScripts(h, [script({ scriptName: 'Items', findRegex: '/\\[item: ((?:\\w+\\s?)+)\\]/g', replaceString: '($1)', markdownOnly: true })]);
    const root = panel(true);
    const printed = async (id, value) => {
        const before = h.st.counters.reloadChat;
        setControl(root, id, value);
        await sleep(20);
        return h.st.counters.reloadChat - before;
    };
    const toggled = async () => {
        const n = await printed('rpk_fuse', false);
        setControl(root, 'rpk_fuse', true);
        return n;
    };
    h.st.setState({ chat: [msg('[item: one] ' + 'x'.repeat(200)), msg('[item: two] ' + 'x '.repeat(1000))] });
    const none = await toggled();
    return { none, shown: shownAll(h).map(html => html.slice(0, 11)), printed: await toggled(), raised: await printed('rpk_fuseLen', 5000) };
}

/** What the panel says when there is little to say: SillyTavern's Regex extension turned off, ① off, a pattern of another extension, a name that is a number. */
export async function plainWords(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    const root = panel();
    const text = () => { root.querySelector('#rpk_refresh').click(); return root.querySelector('#rpk_summary').textContent; };
    const out = {};
    await useScripts(h, [script({ scriptName: 42, findRegex: '/a/g', replaceString: 'b' }), script({ scriptName: 'Quotes', findRegex: '/"/g', replaceString: '”' })]);
    h.extension_settings.disabledExtensions = ['regex'];
    out.regexOff = [text(), root.querySelector('#rpk_head_status').textContent, root.querySelector('#rpk_table tbody').textContent.trim()];
    h.extension_settings.disabledExtensions = [];
    out.regexOn = [text().includes('Regex extension'), root.querySelector('#rpk_head_status').textContent];
    setControl(root, 'rpk_profiler', false);
    for (let i = 0; i < 5; i++) h.engine.getRegexedString(`"nothing" ${i}`, P.AI);
    out.untimed = text();
    out.untimedReport = await report(h);
    setControl(root, 'rpk_profiler', true);
    h.engine.getRegexedString('a "word"', P.AI);
    'another extension'.replace(h.engine.RegexProvider.instance.get('/ext\\w+/g'), 'E');
    text();
    const [foreign] = [...root.querySelectorAll('#rpk_table tbody tr')].filter(tr => tr.title.includes('ext'));
    out.foreign = [foreign.title, foreign.classList.contains('rpk-past')];
    const filter = root.querySelector('#rpk_filter');
    const typed = (value) => { filter.value = value; filter.dispatchEvent(new Event('input')); return [...root.querySelectorAll('#rpk_table tbody tr')].map(nameIn); };
    out.filtered = [typed('4'), typed('quo'), typed('')];
    root.querySelector('th[data-col="name"]').click();
    out.sorted = [...root.querySelectorAll('#rpk_table tbody tr')].map(nameIn);
    out.switched = await h.commands.regexperf.callback({}, 'off 42');
    return out;
}

/** /regexperf off and on for scripts the Regex extension lists though they do not run: a card's that is not allowed, one without a pattern. */
export async function switchListed(h) {
    const scripts = ['Card one', 'Card two', 'Twin'].map(n => script({ scriptName: n, findRegex: '/a/g', replaceString: 'b' }));
    h.st.setState({ characters: [{ name: 'Carda', avatar: 'carda.png', data: { extensions: { regex_scripts: scripts } } }], this_chid: 0 });
    await useScripts(h, [script({ scriptName: 'Empty' }), script({ scriptName: 'Twin', findRegex: '/c/g', replaceString: 'd' })]);
    const say = (text) => h.commands.regexperf.callback({}, text);
    const said = [await say('off Card one'), await say('on card one'), await say('on card one'), await say('off Empty'), await say('off Twin'), await say('off nothing')];
    return { said, counts: /\(.*\)/.exec(panel(true).querySelector('#rpk_summary').textContent)[0], off: [...scripts, ...h.extension_settings.regex].map(s => s.disabled) };
}

/** A script whose turn no run came of, as another one had taken the whole text out; then an edited copy of it is run, as an extension's preview does. */
export async function turnWithoutRun(h) {
    const scripts = [script({ scriptName: 'All out', findRegex: '/^gone.*/gs' }), script({ scriptName: 'Star', findRegex: '/\\*/g', replaceString: 'x', substituteRegex: 1 })];
    await useScripts(h, scripts);
    const out = [h.engine.getRegexedString('a * b', P.AI), h.engine.getRegexedString('gone *', P.AI)];
    await sleep(60);
    out.push(h.engine.runRegexScript({ ...scripts[1], replaceString: 'draft' }, 'a * b'));
    return { out, macroMs: (await json(h))?.rows.find(r => r.name === 'Star').macroMs };
}

/** What the panel says ② saved: with patterns the engine gives up at once, and with one that goes over the text from every character. */
export async function savedOrMore(h, findRegex) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false });
    await useScripts(h, [script({ scriptName: 'Tag', findRegex, replaceString: '' })]);
    for (let i = 0; i < 12; i++) h.engine.getRegexedString(i < 6 ? `a <x>${i}</x>` : `none ${i}`, P.AI);
    return [/6 runs were skipped[^.]*\d( ms)?[^.]*\./.exec(panel(true).querySelector('#rpk_summary').textContent)?.[0].replace(/[\d.]+ ms/, 'N ms'), /saved: .*? ms( or more)?/.exec(await report(h))?.[0].replace(/[\d.]+ ms/, 'N ms')];
}

/** ③ in a prompt: messages whose texts begin alike are no states of one text. The runs of a first prompt and of a second. */
export async function alikeInPrompt(h) {
    await useScripts(h, [script({ scriptName: 'Sent', findRegex: '/x/g', replaceString: 'y', promptOnly: true })]);
    const texts = Array.from({ length: 8 }, (_, i) => 'x '.repeat(i + 1).trim());
    const prompt = async () => {
        texts.forEach(text => h.engine.getRegexedString(text, P.AI, { isPrompt: true }));
        return (await json(h)).rows.find(r => r.name === 'Sent').runs;
    };
    const first = await prompt();
    return [first, await prompt() - first];
}

/** ③'s size with scripts that leave a long text as it is, and one that changes it at the end. */
export async function sharedTexts(h) {
    await useScripts(h, [...['[abc](?=[!?])', '[bcd](?=[!?])', '[cde](?=[!?])'].map(p => script({ findRegex: `/${p}/g`, replaceString: 'x' })), script({ findRegex: '/[.,]$/g', replaceString: '!' })]);
    h.engine.getRegexedString('word '.repeat(2000) + 'end.', P.AI);
    return (await json(h)).memo;
}

/** The order check's look at an earlier script whose run ⑩ ended early, on a text that goes on for long after its last match. */
export async function longAfterMatch(h) {
    await useScripts(h, [script({ scriptName: 'Thinking', findRegex: '/[\\s\\S]*?<\\/think>/g', replaceString: '' }), script({ scriptName: 'Plan', findRegex: '/<plan>.*?<\\/plan>/g', replaceString: 'P' })]);
    const tail = 'She walks on and on. '.repeat(10000);
    let slowest = 0;
    for (let i = 0; i < 6; i++) {
        const t0 = performance.now();
        h.engine.getRegexedString(`hm <plan>x</plan> ${i}</think>${tail}`, P.AI);
        slowest = Math.max(slowest, performance.now() - t0);
    }
    return { slowest, conflicts: (await json(h)).orderConflicts.length };
}

/** A script ⑧ keeps off is not the one to turn off. */
export async function trippedSlowest(h) {
    applyProfile(h, { memo: false, htmlMemo: false, persist: false, breaker: true, breakerMs: 50 });
    await useScripts(h, ['Slow', 'Next', 'Cheap'].map(n => script({ scriptName: n, findRegex: `/${n.toLowerCase()}\\d*/g`, replaceString: '' })));
    await withClock((source) => ({ 'slow\\d*': 60, 'next\\d*': 9, 'cheap\\d*': 1 })[source], async () => { for (let i = 0; i < 10; i++) h.engine.getRegexedString(`slow next cheap ${i}`, P.AI); });
    const root = panel(true);
    return [/Slowest: [^.]*\./.exec(root.querySelector('#rpk_summary').textContent)?.[0], [...root.querySelectorAll('tr.rpk-hot')].map(nameIn)];
}

/** "Reset stats" while ⑧ keeps a script off: its chip in the Regex list. */
export async function chipOfTripped(h) {
    applyProfile(h, { breaker: true, breakerMs: 10, breakerCount: 1, persist: false, htmlMemo: false });
    const slow = slowScript();
    await useScripts(h, [slow]);
    $('#saved_regex_scripts').append(`<div class="regex-script-label" id="${slow.id}"><div class="regex_script_name">${slow.scriptName}</div></div>`);
    pinLists();
    h.st.setState({ chat: [msg('@'.repeat(10))] });
    shown(h, 0);
    const chip = () => document.getElementById(slow.id).querySelector('.rpk-chip')?.textContent ?? '';
    await until(() => chip().includes('off'));
    await h.commands.regexperf.callback({}, 'reset');
    await until(() => !chip().includes('ms'));
    return chip().trim();
}

/** The advice on SillyTavern's own settings, for the settings as they are. */
export async function settingsAdvice(h, cases) {
    const { measureVerdict } = await extension();
    const m = { messages: 40, off: 12, on: 11, over16: { off: 0, on: 0 }, stages: null };
    return cases.map((power) => {
        Object.assign(h.st.power_user, power);
        return measureVerdict(m).find(l => l.startsWith('What helps more')) ?? null;
    });
}

/**
 * Regex Perf Kit — speeds up SillyTavern's built-in Regex extension without touching any regex script.
 *
 * RegexProvider.instance.get() is patched to return a RegExp subclass whose [Symbol.replace] adds ① profiler,
 * ② literal prefilter, ③ memo, ④ streaming skip, ⑥ fast path, ⑦ fuse and ⑧ circuit breaker. MessageFormatter hooks add
 * ⑤ a persisted display cache (IndexedDB), ⑨ an HTML cache (also of the sanitized HTML and the markdown conversion), ④'s
 * compromise mode (incremental formatting) and paragraph cache, and per-stage timing of the display pipeline. ⑩ runs slow
 * pattern shapes in a faster, equivalent way.
 * ⑪ keeps a script that froze the page off after a reload. No SillyTavern core file is modified.
 */

// The engine through a namespace: a named export an older SillyTavern lacks would fail the whole module
// (regexFromString is safe: the engine imports it too).
import * as engine from '../../regex/engine.js';
import { regexFromString } from '../../../utils.js';
// For what getContext() lacks (the showdown converter instance, updateMessageBlock()) and what the hot path reads
// without building one (the chat, the streaming processor).
import * as st from '../../../../script.js';
import * as extensionsModule from '../../../extensions.js';

const { RegexProvider, getScriptsByType, SCRIPT_TYPES } = engine;
const EXTRA_KEY = 'regex_perf_cache'; // where versions before 0.5.0 kept ⑤'s results in the chat file ("Clear saved results" removes them)
const ctx = () => SillyTavern.getContext();
// Fixed for the session; live state (chat, names, streaming) is read through ctx().
const { t, translate, extensionSettings, powerUserSettings, eventSource, event_types, getCurrentLocale, addLocaleData, saveSettingsDebounced } = ctx();

// ---- Settings ----

// Chromium reports the device's memory class in GB; other browsers report nothing.
const deviceMemory = Number(globalThis.navigator?.deviceMemory) || 0;
/** A default by memory class: up to 2 GB, up to 4 GB, more or not reported. */
const byMemory = (low, mid, high) => (!deviceMemory ? high : deviceMemory <= 2 ? low : deviceMemory <= 4 ? mid : high);
const MB = 1048576;

/**
 * Every setting in one table: its default, its kind (a switch, or a whole number held to [min, max]), its checkbox
 * where that is not #rpk_<key>, whether it needs SillyTavern's MessageFormatter hooks (its checkbox is disabled without
 * them), the feature it is an option of (under: its checkbox is dimmed while that one is off), and whether its default
 * depends on the device (device: see PER_DEVICE, with the values it can take where older versions saved them). Saved settings are
 * repaired against it when the extension loads, "Reset settings" restores it, and the panel's controls are bound from it.
 */
const SETTINGS = {
    profiler: { def: true }, // ①
    profilerSampling: { def: deviceMemory > 0 && deviceMemory <= 4, device: [false], under: 'profiler' }, // ① past 1000 runs of a script, time 1 in 8
    timeReplacer: { def: true, under: 'profiler' }, // ① the Replacer column
    adaptive: { def: true, hooks: true, under: 'profiler' }, // ① time 1 run in 64 once regex is a negligible share of the render
    frameStats: { def: false }, // ① stutter counters (late frames, long tasks)
    prefilter: { def: true }, // ②
    memo: { def: true }, // ③
    memoStatic: { def: true, under: 'memo' }, // ③ also scripts whose only macros are {{user}} {{char}} {{persona}} {{group}}
    memoPostHoc: { def: true, under: 'memo' }, // ③ also inputs with macro syntax outside the matched text
    memoHashKeys: { def: false }, // ③ keyed by hash64(input) + length instead of the input
    memoMaxEntries: { def: 3000, min: 0, max: 1e6 },
    memoMaxLen: { def: 20000, min: 0, max: 1e7 },
    memoMaxMB: { def: byMemory(16, 32, 64), device: [16, 32, 64], min: 0, max: 4096 },
    streamingSkip: { def: true, id: 'rpk_streaming' }, // ④
    streamingThrottle: { def: false, id: 'rpk_stream_throttle', hooks: true, under: 'streamingSkip' }, // ④ compromise mode
    streamingThrottleMs: { def: 500, min: 50, max: 60000 },
    streamingIncremental: { def: true, hooks: true, under: 'streamingThrottle' }, // ④ compromise: line-local scripts run on the new lines only
    streamingParagraphCache: { def: true, hooks: true }, // ④ markdown and sanitizing of a streamed reply on its last paragraph only (④ on or off)
    persist: { def: true, hooks: true }, // ⑤
    persistMaxLen: { def: 60000, min: 0, max: 1e8 },
    persistDbMaxMB: { def: 64, min: 1, max: 4096 }, // ⑤ all chats together
    fastPath: { def: true }, // ⑥
    fastPathStatic: { def: true, under: 'fastPath' }, // ⑥ also replacements whose only macros are the static ones
    fuse: { def: false }, // ⑦ changes the result: off by default
    fuseLen: { def: 20000, min: 1000, max: 1e7 },
    breaker: { def: false }, // ⑧
    breakerMs: { def: 500, min: 50, max: 60000 },
    breakerCount: { def: 3, min: 1, max: 100 },
    htmlMemo: { def: true, hooks: true }, // ⑨
    sanitizeMemo: { def: true, hooks: true, under: 'htmlMemo' }, // ⑨ also the sanitized HTML (and ⑤ saves it)
    markdownMemo: { def: true, hooks: true, under: 'htmlMemo' }, // ⑨ also the markdown conversion of a text (after the regex scripts)
    htmlMemoMaxEntries: { def: 2000, min: 0, max: 1e6 },
    htmlMemoMaxMB: { def: byMemory(8, 16, 32), device: [8, 16, 32], min: 0, max: 4096 },
    boost: { def: true }, // ⑩
    freezeGuard: { def: true }, // ⑪
    autoMeasure: { def: false },
    loadHintMs: { def: 3000, min: 100, max: 600000 },
    lint: { def: true },
    listBadges: { def: true },
    cardCheck: { def: true }, // a toast when a character's or a preset's scripts can freeze the page or do not compile
};
const SCHEMA = 2; // settings saved with an older one, or without (before 0.5.3), are migrated once below
const defaultOf = (keys) => Object.fromEntries(keys.map(key => [key, SETTINGS[key].def]));
// SillyTavern keeps one settings file for every browser that opens it, so a default that depends on the device stays out
// of the saved object until the user sets it, which inherits it meanwhile: the first device would decide for the others.
const PER_DEVICE = Object.keys(SETTINGS).filter(key => SETTINGS[key].device);
const defaultSettings = defaultOf(Object.keys(SETTINGS).filter(key => !SETTINGS[key].device));

/** A value as its setting's kind allows it, else the default: a boolean for a switch, a whole number within range. */
function settingValue(key, value) {
    const { def, min, max } = SETTINGS[key];
    if (min === undefined) return typeof value === 'boolean' ? value : def;
    const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
}

// SillyTavern keeps this object for the session, so it is resolved once (anything but a plain object starts afresh).
const savedSettings = extensionSettings.regex_perf_kit;
const settings = (extensionSettings.regex_perf_kit = savedSettings && typeof savedSettings === 'object' && !Array.isArray(savedSettings) ? savedSettings : {});
const savedSchema = Object.keys(settings).length ? Number(settings.schema) || 0 : SCHEMA;
Object.setPrototypeOf(settings, defaultOf(PER_DEVICE));
// 0.5.2 turned the stutter option off by default: older saved settings follow once, later choices are kept.
if (savedSchema < 1) settings.frameStats = false;
// Until 0.12.0 the defaults of one device were saved for all.
if (savedSchema < 2) for (const key of PER_DEVICE) if (SETTINGS[key].device.includes(settings[key])) delete settings[key];
// A value of the wrong kind or out of range (a hand-edited or damaged settings file) is repaired, not used: a null
// cache limit emptied ③ at every store, and a ⑤ limit of 0 deleted every saved result.
const repairs = [];
for (const key of Object.keys(SETTINGS)) {
    if (!Object.hasOwn(settings, key)) {
        if (!SETTINGS[key].device) settings[key] = SETTINGS[key].def;
        continue;
    }
    const value = settingValue(key, settings[key]);
    if (value === settings[key]) continue;
    repairs.push(`${key}: ${JSON.stringify(settings[key]) ?? String(settings[key])} → ${value}`);
    if (SETTINGS[key].device && value === SETTINGS[key].def) delete settings[key]; // this device's default is not saved for the others
    else settings[key] = value;
}
settings.schema = SCHEMA;
if (settings.ui !== undefined && (!settings.ui || typeof settings.ui !== 'object' || Array.isArray(settings.ui))) {
    repairs.push(`ui: ${JSON.stringify(settings.ui)} → {}`);
    settings.ui = {}; // the open sections of the panel
}
if (repairs.length) console.warn('[RegexPerf] saved settings repaired:', repairs.join('; '));
// What the hot path reads. A measurement swaps in an object inheriting from settings for one message's formatting, so
// the saved settings are never touched.
let cfg = settings;

// ---- Utilities ----

function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
}

/** Two independent 32-bit hashes in one pass (fnv1a and a multiply-xorshift mix), as one 64-bit key. */
function hash64(str) {
    let a = 0x811c9dc5;
    let b = 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        a = Math.imul(a ^ c, 0x01000193);
        b = Math.imul(b ^ c, 0x85ebca6b);
        b ^= b >>> 13;
    }
    return (a >>> 0).toString(36) + '-' + (b >>> 0).toString(36);
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' };
const esc = (s) => String(s).replace(/[&<>"']/g, c => ESCAPES[c]);

// ---- Fail-safe ----

// SillyTavern calls this extension's code inside its regex engine and display pipeline without catching what it
// throws there: an exception would stop a message from rendering, a user's message from being sent or a reply from
// being saved. Each such place catches its own errors and falls back to what SillyTavern does alone. The first error
// is logged; after FAULT_LIMIT of them the extension steps aside until the page is reloaded (the engine gets its own
// RegExps and the hooks pass messages through).
const FAULT_LIMIT = 20;
const faultLog = { count: 0, first: null }; // first: {where, message}
let inert = false; // stepped aside
function fault(where, e) {
    faultLog.count++;
    if (!faultLog.first) {
        faultLog.first = { where, message: String(e?.message ?? e) };
        console.error(`[RegexPerf] ${where} failed; SillyTavern's own processing was used instead`, e);
    }
    if (faultLog.count >= FAULT_LIMIT && !inert) {
        inert = true;
        console.error(`[RegexPerf] ${faultLog.count} internal errors: Regex Perf Kit steps aside until the page is reloaded`);
        globalThis.toastr?.error(t`Regex Perf Kit stopped after ${faultLog.count} internal errors: SillyTavern runs as without it until the page is reloaded. The console has the details.`, 'Regex Perf Kit');
    }
    statsDirty = true;
}

// True from a generation's start to GENERATION_ENDED / STOPPED (see startGeneration()).
// It starts at GENERATION_AFTER_COMMANDS: a slash command typed in the chat box emits GENERATION_STARTED and no end.
let generating = false;

/** The streaming processor while a stream is live, else null. */
function liveStream() {
    const sp = generating ? st.streamingProcessor : null;
    return sp && !sp.isFinished && !sp.isStopped ? sp : null;
}

/**
 * Without the MessageFormatter hooks, which tell the message: whether a display script is given the text of the message
 * being streamed, or of its reasoning. Notes that the message is shown raw, until a run on its text outside the stream.
 */
function isStreamed(str) {
    const sp = liveStream();
    const id = sp ? sp.messageId : streamSkippedMsg;
    if (id === null || !(str === streamedOut || isTextOf(str, st.chat?.[id], sp))) return false;
    streamSkippedMsg = sp ? id : null; // see rerenderSkipped()
    return !!sp;
}
let streamedOut = null; // what a script that ran on that text (one the prompt has too, say) made of it: the next one's input
function followStreamed(str, out) {
    const sp = liveStream();
    if (sp && (str === streamedOut || isTextOf(str, st.chat?.[sp.messageId], sp))) streamedOut = out;
}
/** Whether SillyTavern formats str for a message: its text, with or without a hidden "Start Reply With", or its reasoning, which the stream has before the chat. */
function isTextOf(str, message, sp) {
    const { mes, extra } = message ?? {};
    return str === mes || [extra?.reasoning, sp?.reasoningHandler?.reasoning].some(text => text && (str === text || str === text.trim()))
        || (!!powerUserSettings?.user_prompt_bias && !powerUserSettings.show_user_prompt_bias && !!mes && str.length < mes.length && mes.endsWith(str));
}

// SillyTavern's macro syntax: {{...}} and the legacy <USER> <BOT> <CHAR> <GROUP> <CHARIFNOTGROUP> markers.
const MACRO = /{{|<(?:user|bot|char(?:ifnotgroup)?|group)>/i;
// Macros whose value holds for a whole message render (and their legacy markers): scripts using only these are
// memoized per value set; any other macro keeps a script out of ③. {{persona}} gives the persona's description with its
// own macros evaluated: while that holds any other macro ({{random}}, {{time}}, {{getvar}}), it changes like them.
const STATIC_MACROS = /{{(?:user|char|persona|group|newline|noop)}}|<(?:user|bot|char|group)>/gi;
const STATIC_BUT_PERSONA = /{{(?:user|char|group|newline|noop)}}|<(?:user|bot|char|group)>/gi;
let staticMacro = STATIC_MACROS; // the one that holds for the current persona, see checkMacros()
let personaSeen;
let macroEngine; // SillyTavern's macro engine setting: the new one unescapes braces, the old one does not
/** Follows what macros depend on besides the names; true when what is kept of the scripts' results no longer holds. */
function checkMacros() {
    const { persona_description: persona, experimental_macro_engine: engine } = powerUserSettings ?? {};
    if (persona === personaSeen && engine === macroEngine) return false;
    const was = [staticMacro, macroEngine];
    [personaSeen, macroEngine] = [persona, engine];
    staticMacro = MACRO.test(String(persona ?? '').replace(STATIC_MACROS, '')) ? STATIC_BUT_PERSONA : STATIC_MACROS;
    return staticMacro !== was[0] || macroEngine !== was[1];
}

// SillyTavern's macro engine also turns \{ and \} into { and } in everything it is given, macros or not.
const ESCAPED_BRACE = /\\[{}]/;

/** re.test(), memoized for the last input: consecutive scripts usually see the same string. */
const testLast = (re) => {
    let last = null;
    let out = false;
    return (str) => {
        if (str !== last) {
            out = re.test(str);
            last = str;
        }
        return out;
    };
};
const hasMacro = testLast(MACRO);
const hasEscapedBrace = testLast(ESCAPED_BRACE);

/**
 * The macro syntax SillyTavern evaluates in one match (a replacer's arguments: the match, then its groups, which a
 * lookaround can fill from outside the match): 0 none, 1 static macros only, 2 any other.
 */
function macrosIn(args) {
    let found = 0;
    for (let k = 0; found < 2 && typeof args[k] !== 'number'; k++) { // the match's offset follows the groups
        if (args[k] && MACRO.test(args[k])) found = MACRO.test(args[k].replace(staticMacro, '')) ? 2 : 1;
    }
    return found;
}

// Macro values inside an ESCAPED (substituteRegex 2) pattern, as SillyTavern's sanitizeRegexMacro escapes them.
const REGEX_MACRO_ESCAPES = { '\n': '\\n', '\r': '\\r', '\t': '\\t', '\v': '\\v', '\f': '\\f', '\0': '\\0' };
const sanitizeRegexMacro = (x) => (x && typeof x === 'string'
    ? x.replace(/[\n\r\t\v\f\0.^$*+?{}[\]\\/|()]/g, (c) => REGEX_MACRO_ESCAPES[c] ?? '\\' + c)
    : x);

const CONTROL_ESCAPES = { n: '\n', t: '\t', r: '\r', f: '\f', v: '\v' };
const HEX_DIGITS = { u: 4, x: 2 }; // digits after \u and \x
const HEX = /^[0-9a-fA-F]+$/;
const ASCII_LETTER = /[a-zA-Z]/;
const BAIL = Symbol('bail');
const BRACE_QUANT = /\{(\d+)(,(\d*))?\}/y;
const GROUP_PREFIX = /^(?:<?[=!]|[a-z]*(?:-[a-z]*)?:)/; // after "(?": a lookaround, a modifier group, or the ":" of a plain one
const MATCH_MACRO = /{{match}}/gi; // $0, as runRegexScript() reads it
const NAMED_REF = /\$<[^>]+>/g;
const escapeRe = (s) => s.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

// ---- Pattern parser ----

/** The quantifier at source[i], lazy '?' included: {min, max, len} or null. */
function quantAt(source, i) {
    const c = source[i];
    let q = null;
    if (c === '?' || c === '*' || c === '+') {
        q = { min: c === '+' ? 1 : 0, max: c === '?' ? 1 : Infinity, len: 1 };
    } else if (c === '{') {
        BRACE_QUANT.lastIndex = i;
        const m = BRACE_QUANT.exec(source);
        if (m) q = { min: Number(m[1]), max: m[2] ? (m[3] === '' ? Infinity : Number(m[3])) : Number(m[1]), len: m[0].length };
    }
    if (q && source[i + q.len] === '?') q.len++;
    return q;
}
/** Index of the ']' that closes the class opening at source[i] (source.length when none does). */
function classEnd(source, i) {
    let j = i + 1;
    if (source[j] === '^') j++; // in JS "[]" is an empty class and "[^]" matches anything: a ']' right after closes it
    while (j < source.length && source[j] !== ']') {
        if (source[j] === '\\') j++;
        j++;
    }
    return j;
}
/** A pattern's capturing groups: how many, and their names. */
function countGroups(source) {
    let count = 0;
    const names = new Set();
    for (let i = 0; i < source.length; i++) {
        if (source[i] === '\\') {
            i++;
        } else if (source[i] === '[') {
            i = classEnd(source, i);
        } else if (source[i] === '(') {
            const name = /^\?<(?![=!])([^>]*)>/.exec(source.slice(i + 1, i + 200))?.[1];
            if (name !== undefined || source[i + 1] !== '?') count++;
            if (name !== undefined) names.add(name);
        }
    }
    return { count, names };
}

/**
 * Parses a valid pattern, as V8 reads it, into alternatives of sequences of {atom, q}; q = {min, max} or null.
 * atom.kind: 'char' (one character: lit when it is a literal, else null; len: its least UTF-16 units; src), 'group'
 * {alts, look, mods, at, src, no, name} (look: a lookaround; mods: a modifier group, (?s:...); at: its place in the source;
 * no and name: a capturing group's, else null), 'edge' (^ $), 'bound' (\b \B) or 'back' (a backreference to the group
 * numbered or named to). Throws BAIL on syntax it does not read (the v flag's classes).
 */
function parseRegex(source, flags) {
    const u = flags.includes('u');
    const n = source.length;
    let i = 0;
    let groups = null; // \1, \12 and \k<n> are read by the groups there are
    let capturing = 0;
    const char = (start, lit = null) => ({ kind: 'char', lit, len: lit?.length ?? 1, src: source.slice(start, i) });
    const skipPast = (end) => {
        i = source.indexOf(end, i) + 1;
        if (!i) throw BAIL;
    };
    const escape = (start) => { // source[start] is the backslash, source[i] what it escapes
        const c = source[i++];
        if (c === undefined) throw BAIL;
        if (c === 'b' || c === 'B') return { kind: 'bound', src: '\\' + c };
        if ('dDwWsS'.includes(c)) return char(start);
        if (c >= '0' && c <= '9') {
            const digits = /^\d+/.exec(source.slice(i - 1, i + 9))[0];
            if (c !== '0' && (u || Number(digits) <= (groups ??= countGroups(source)).count)) {
                i += digits.length - 1;
                return { kind: 'back', to: Number(digits), at: start };
            }
            if (c >= '8') return char(start, c);
            i += /^(?:[0-3][0-7]{0,2}|[4-7][0-7]?)/.exec(digits)[0].length - 1; // an octal escape (\12 is a newline)
            return char(start);
        }
        if (c === 'k' && (u || (groups ??= countGroups(source)).names.size)) {
            const open = i;
            skipPast('>');
            return { kind: 'back', to: source.slice(open + 1, i - 1), at: start };
        }
        if (u && 'pPu'.includes(c) && source[i] === '{') { // \p{..} \u{..}
            const open = i;
            skipPast('}');
            if (!/^\{[\w=]+\}$/.test(source.slice(open, i))) throw BAIL;
            return char(start);
        }
        const hex = HEX_DIGITS[c]; // \uXXXX \xXX; without the digits (and u) it is the letter itself
        const digits = hex ? source.slice(i, i + hex) : '';
        if (hex && digits.length === hex && HEX.test(digits)) {
            i += hex;
            if (u && /^d[89ab]/i.test(digits) && /^\\ud[c-f][\da-f]{2}/i.test(source.slice(i, i + 6))) i += 6; // with u, the two halves are one character
            return char(start);
        }
        if (c === 'c') {
            if (ASCII_LETTER.test(source[i] ?? '')) {
                i++;
                return char(start);
            }
            i--; // no control letter: the backslash is itself, and the c comes next
            return { kind: 'char', lit: '\\', len: 1, src: '\\\\' };
        }
        return char(start, CONTROL_ESCAPES[c] ?? c); // \n \t \r \f \v, or an escaped character
    };
    const group = (start) => {
        let look = false;
        let mods = false;
        let no = null;
        let name = null;
        if (source[i] === '?') {
            i++;
            const m = GROUP_PREFIX.exec(source.slice(i, i + 16));
            if (m) {
                i += m[0].length;
                look = !m[0].endsWith(':');
                mods = !look && m[0] !== ':';
            } else { // (?<name>
                const open = i;
                skipPast('>');
                no = ++capturing;
                name = source.slice(open + 1, i - 1);
            }
        } else {
            no = ++capturing;
        }
        const alts = alternation();
        if (source[i++] !== ')') throw BAIL;
        return { kind: 'group', alts, look, mods, at: start, src: source.slice(start, i), no, name };
    };
    const atom = () => {
        const start = i;
        const c = source[i++];
        if (c === '\\') return escape(start);
        if (c === '(') return group(start);
        if (c === '^' || c === '$') return { kind: 'edge', src: c };
        if (c === '[') {
            i = classEnd(source, start) + 1;
            return char(start);
        }
        if (c === '.' || c === '{') return char(start); // a '{' that starts no quantifier is itself: it only ends a run of literals
        if (u && c >= '\uD800' && c <= '\uDBFF' && source[i] >= '\uDC00' && source[i] <= '\uDFFF') i++; // with u, a surrogate pair is one character
        return char(start, source.slice(start, i));
    };
    const sequence = () => {
        const items = [];
        while (i < n && source[i] !== '|' && source[i] !== ')') {
            const a = atom();
            const q = quantAt(source, i);
            if (q) i += q.len;
            items.push({ atom: a, q });
        }
        return items;
    };
    const alternation = () => {
        const alts = [sequence()];
        while (source[i] === '|') {
            i++;
            alts.push(sequence());
        }
        return alts;
    };
    if (flags.includes('v')) throw BAIL;
    const alts = alternation();
    if (i < n) throw BAIL;
    return alts;
}
/** parseRegex(), or null where it bails or the groups are nested too deep for it. */
function tryParse(source, flags) {
    try {
        return parseRegex(source, flags);
    } catch (e) {
        if (e !== BAIL && !(e instanceof RangeError)) throw e;
        return null;
    }
}

// ---- ② Literals of a pattern ----

// Literal presence per input: each literal (or case-insensitive check) gets an id and an input's answers are kept by
// id, so a string flowing through every script is scanned once per literal. With keep (displayed messages, which
// re-render) the litCacheMax() most recent inputs are remembered.
const litCacheMax = () => Math.max(256, 2 * st.chat.length); // it grows with the chat
// The inputs it keeps are every text a display pass makes, one per script that changed it: without a limit in bytes it
// grew with the chat, counted in no limit (a 1000-message chat of 4000 characters each: 11 MB, where ③ did not hold them).
const LIT_CACHE_BYTES = byMemory(2, 4, 8) * MB;
const litIds = new Map(); // literal or "\0source/flags" -> id
const litCache = new Map(); // input -> answers by id
let litCacheBytes = 0; // its inputs' size, 2 bytes per UTF-16 unit
let litIn = null;
let litSeen = null;
const litId = (key) => {
    let id = litIds.get(key);
    if (id === undefined) litIds.set(key, id = litIds.size);
    return id;
};
function litPresent(str, id, lit, re, keep) {
    if (str !== litIn) {
        litIn = str;
        if (!keep || str.length > cfg.memoMaxLen) {
            litSeen = [];
        } else {
            litSeen = litCache.get(str);
            if (!litSeen) {
                litCache.set(str, litSeen = []);
                litCacheBytes += str.length * 2;
                trimLitCache();
            }
        }
    }
    let v = litSeen[id];
    if (v === undefined) litSeen[id] = v = re ? re.test(str) : str.includes(lit);
    return v;
}
/** Drops the oldest inputs until the literal cache fits its count and its size. */
function trimLitCache() {
    const max = litCacheMax();
    for (const key of litCache.keys()) {
        if (litCache.size <= max && litCacheBytes <= LIT_CACHE_BYTES) return;
        litCache.delete(key);
        litCacheBytes -= key.length * 2;
    }
}
const clearLitCache = () => {
    litCache.clear();
    litCacheBytes = 0;
    litIn = litSeen = null;
};

/**
 * What every match of a pattern contains: at least one of the literals of each of terms (a one-literal term is a
 * mandatory run, a longer one an alternation), in at least minLen UTF-16 units; test(str, keep) checks both. needles is
 * the single best term, or null with a NEEDLE_REASONS code in reason.
 * Conservative: classes, hex escapes, backreferences, lookarounds and modifier groups contribute no literal, and patterns
 * with the v flag or a case modifier ((?i:), (?-i:)) get nothing at all.
 * @param {string} source RegExp.source
 * @param {string} flags RegExp.flags
 * @param {object[][] | null} [parsed] tryParse() of them
 * @returns {{needles: string[] | null, reason: string | null, terms: string[][], minLen: number, test: ((str: string, keep?: boolean) => boolean) | null}}
 */
export function extractNeedle(source, flags, parsed = tryParse(source, flags)) {
    // V8 13.x has been seen to match literals outside a (?i:) group case-insensitively after many regexes ran in the
    // page, against the spec: such patterns are left to the engine.
    const refused = /\(\?[a-z-]*i[a-z-]*:/.test(source) ? 'case-modifier' : parsed ? null : 'syntax';
    if (refused) return { needles: null, reason: refused, terms: [], minLen: 0, test: null };
    let lits = 0; // literal characters outside lookarounds and modifier groups
    let opaqueLits = 0; // literal characters inside them

    // A needle set is better if its shortest needle is longer, then if it has fewer needles.
    const score = (set) => Math.min(...set.map(s => s.length));
    const better = (a, b) => {
        if (!b) return true;
        const sa = score(a);
        const sb = score(b);
        return sa > sb || (sa === sb && a.length < b.length);
    };

    // A sequence: pre/suf = literal run at its start/end, full = one literal run throughout, best = best needle set,
    // terms = what every match must satisfy, len = least match length; opaque: inside a lookaround or a modifier group.
    const sequence = (items, opaque) => {
        let cur = '';
        let pre = null;
        let best = null;
        let len = 0;
        let why = null; // why a mandatory group inside has no needle
        const terms = [];
        const consider = (set) => { if (set && better(set, best)) best = set; };
        const end = () => {
            pre ??= cur;
            if (cur) {
                consider([cur]);
                terms.push([cur]);
            }
            cur = '';
        };
        for (const { atom, q } of items) {
            const reps = q ? q.min : 1;
            if (atom.kind === 'group') {
                const hidden = atom.look || atom.mods; // these contribute no literal
                const g = alternation(atom.alts, opaque || hidden);
                if (!atom.look) len += g.len * reps;
                if (hidden || reps === 0) {
                    end();
                } else {
                    cur += g.pre;
                    if (q || !g.full) { // the first repetition continues the run before it, the last one starts the run after it
                        end();
                        consider(g.best);
                        terms.push(...g.terms);
                        cur = g.suf;
                    }
                    why ??= g.why;
                }
            } else if (atom.kind !== 'char') {
                end();
            } else {
                len += atom.len * reps;
                if (atom.lit !== null) {
                    if (opaque) opaqueLits++;
                    else lits++;
                }
                if (atom.lit === null || reps === 0) {
                    end();
                } else {
                    cur += atom.lit;
                    if (q) { // "ab+c": "ab" and "bc"
                        end();
                        cur = atom.lit;
                    }
                }
            }
        }
        const full = pre === null;
        const suf = cur;
        end();
        return { pre, suf, full, best, len, terms, why: best ? null : why };
    };
    const alternation = (alts, opaque) => {
        const seqs = alts.map(items => sequence(items, opaque));
        if (seqs.length === 1) return seqs[0];
        const union = seqs.every(s => s.best) ? [...new Set(seqs.flatMap(s => s.best))] : null;
        const best = union?.length <= 16 ? union : null;
        const why = best ? null : union ? 'too-many' : 'branch';
        return { pre: '', suf: '', full: false, best, len: Math.min(...seqs.map(s => s.len)), terms: best ? [best] : [], why };
    };

    const top = alternation(parsed, false);
    const terms = pruneTerms(top.terms);
    const minLen = top.len;
    const needles = top.best;
    const reason = needles ? null : !source ? 'empty' : top.why ?? (lits ? 'optional' : opaqueLits ? 'lookaround' : 'class-only');
    if (!terms.length && !minLen) return { needles, reason, terms, minLen, test: null };
    let has = null;
    if (terms.length && flags.includes('i')) {
        // Escaped literals under the pattern's i/u flags fold case exactly like it (toLowerCase() does not: σ/ς/Σ, ſ/s).
        const res = terms.map(set => new RegExp(set.map(escapeRe).join('|'), flags.includes('u') ? 'iu' : 'i'));
        const ids = res.map(re => litId('\0' + re.source + '/' + re.flags));
        has = res.length === 1 ? (str, keep) => litPresent(str, ids[0], null, res[0], keep) : (str, keep) => res.every((re, k) => litPresent(str, ids[k], null, re, keep));
    } else if (terms.length === 1 && terms[0].length === 1) {
        const [[lit]] = terms;
        const id = litId(lit);
        has = (str, keep) => litPresent(str, id, lit, null, keep);
    } else if (terms.length) {
        const ids = terms.map(set => set.map(litId));
        has = (str, keep) => terms.every((set, k) => set.some((lit, j) => litPresent(str, ids[k][j], lit, null, keep)));
    }
    const test = !minLen ? has : !has ? (str) => str.length >= minLen : (str, keep) => str.length >= minLen && has(str, keep);
    return { needles, reason, terms, minLen, test };
}

/** Why a pattern has no needle (extractNeedle().reason), in words. */
const NEEDLE_REASONS = {
    'case-modifier': () => t`Patterns with a case modifier group such as (?i:) are not analyzed`,
    'syntax': () => t`Unsupported syntax: the pattern could not be analyzed`,
    'empty': () => t`Empty pattern`,
    'branch': () => t`An alternation branch has no literal, so no single literal is certain`,
    'too-many': () => t`The alternation has more than 16 literals`,
    'class-only': () => t`Only classes, escapes or wildcards: no literal character`,
    'lookaround': () => t`Literals occur only inside lookarounds or modifier groups`,
    'optional': () => t`Every literal is optional or repeated zero or more times`,
};
const needleReason = (r) => (r.needle?.reason ? NEEDLE_REASONS[r.needle.reason]() : '');

/**
 * Drops terms another term implies and caps the count, so a check stays a few scans (and a pattern with thousands of
 * literals is read in a moment: the six longest are looked for, no more).
 * @param {string[][]} terms
 */
function pruneTerms(terms) {
    const singles = [];
    for (const s of [...new Set(terms.filter(t => t.length === 1).map(t => t[0]))].sort((a, b) => b.length - a.length)) {
        if (singles.length === 6) break;
        if (!singles.some(k => k.includes(s))) singles.push(s);
    }
    const sets = [];
    for (const set of terms.filter(t => t.length > 1)) {
        if (sets.length === 2) break;
        const key = JSON.stringify(set);
        if (!singles.some(k => set.some(s => k.includes(s))) && !sets.some(o => JSON.stringify(o) === key)) sets.push(set);
    }
    return [...singles.map(s => [s]), ...sets];
}

// ---- Catastrophic backtracking ----

// Character-class overlap is approximated on a sample: ASCII plus a few other scripts and an astral character, and the
// pattern's own characters (ownChars()): [^\n]* takes a 。 as it takes a full stop.
const REDOS_SAMPLE = [...Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)), '가', '한', '中', 'é', 'ß', 'Σ', '😀', '　', ' '];
const charSets = new Map(); // atom source + flags -> the characters of the sample (and the literal itself) it matches
let sampleExtra = ''; // ownChars() of the pattern being analyzed (analyse(), analyzeRedos(), attackTexts())
/** The characters a pattern reads a text as: without the u flag, an emoji is two of them, its halves. */
const unitsOf = (text, flags) => (flags.includes('u') ? [...text] : text.split(''));
/** The characters a pattern names that the sample may lack, as they are or as an escape. */
const ownChars = (source) => [...new Set(source.replace(/\\(?:u\{([\da-f]{1,6})\}|u([\da-f]{4})|x([\da-f]{2}))/gi, (m, ...hex) => {
    const code = parseInt(hex[0] ?? hex[1] ?? hex[2], 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
}))].filter(c => c > '\x7f').join('');
const charSet = (atom, flags) => cached(charSets, atom.src + '\u0000' + flags + '\u0000' + sampleExtra, () => {
    const s = new Set(atom.lit === null ? [] : [atom.lit]);
    try {
        const re = new RegExp('^(?:' + atom.src + ')$', flags.replace(/[gyd]/g, ''));
        for (const c of [...REDOS_SAMPLE, ...unitsOf(sampleExtra, flags)]) if (re.test(c)) s.add(c);
    } catch { /* nothing of the sample matches */ }
    return s;
}, 4000);
const overlaps = (a, b) => {
    for (const c of a) if (b.has(c)) return true;
    return false;
};
const unbounded = (q) => q?.max === Infinity;
/** An atom that takes up no text of its own: ^ $ \b \B and lookarounds. */
const isZeroWidth = (atom) => atom.kind === 'edge' || atom.kind === 'bound' || (atom.kind === 'group' && atom.look);

// What the group of a parsed pattern can match, read once: groups nest.
const groupFirsts = new WeakMap();
const groupLasts = new WeakMap();
const groupChars = new WeakMap();
const groupEmpty = new WeakMap();
const groupParts = new WeakMap();
/** Characters a sequence can start with, or end with (last): the ones of its first item that has to be there, and of those before it. */
function firstOfSeq(items, flags, last = false) {
    const s = new Set();
    for (const item of last ? [...items].reverse() : items) {
        if (isZeroWidth(item.atom)) continue;
        for (const c of firstOfAtom(item.atom, flags, last)) s.add(c);
        if (!canBeEmpty(item)) break;
    }
    return s;
}
function firstOfAtom(atom, flags, last) {
    if (atom.kind === 'char') return charSet(atom, flags);
    if (atom.kind !== 'group') return new Set();
    return cached(last ? groupLasts : groupFirsts, atom, () => new Set(atom.alts.flatMap(alt => [...firstOfSeq(alt, flags, last)])));
}
/** Every character an atom can match. */
function charsOf(atom, flags) {
    if (atom.kind === 'char') return charSet(atom, flags);
    if (atom.kind !== 'group' || atom.look) return new Set();
    return cached(groupChars, atom, () => new Set(atom.alts.flat().flatMap(item => [...charsOf(item.atom, flags)])));
}
const WORD = /\w/;
/**
 * Whether one of two sequences can begin with the other's text: their characters are compared place by place, up to the
 * first that is optional or repeated. <br> and <hr> differ in the second one, <b\b and <br in the third.
 */
function canShare(a, b, flags) {
    const plain = ({ atom, q }) => !q && atom.kind === 'char';
    let shared = []; // the characters both can have at the place before
    for (let k = 0; k < a.length && k < b.length; k++) {
        if (!plain(a[k]) || !plain(b[k])) {
            const [x, y] = [a, b].map(seq => {
                const first = firstOfSeq(seq.slice(k), flags);
                return k && seq[k].atom.src === '\\b' ? new Set([...first].filter(c => shared.some(p => WORD.test(p) !== WORD.test(c)))) : first;
            });
            return overlaps(x, y);
        }
        const other = charSet(b[k].atom, flags);
        shared = [...charSet(a[k].atom, flags)].filter(c => other.has(c));
        if (!shared.length) return false;
    }
    return a.length > 0 && b.length > 0;
}
/** Whether an item can stop a match: it has to match some text, or its condition can be false. */
const canFail = ({ atom, q }) => q?.min !== 0 || isZeroWidth(atom);
/** Whether an item can match no text at all. */
const canBeEmpty = ({ atom, q }) => q?.min === 0 || isZeroWidth(atom) || atom.kind === 'back' || (atom.kind === 'group' && cached(groupEmpty, atom, () => atom.alts.some(alt => alt.every(canBeEmpty))));
/** The groups a backreference names, as {item, sure, around}; not sure: a match can go past the group, and the reference is empty then; around: it stands in the
 * group, or the group in a lookaround, which has settled its text. */
function groupsNamed(ref, seqs, sure = true, found = [], ahead = false) {
    for (const items of seqs) {
        for (const item of items) {
            const { atom, q } = item;
            if (atom.kind !== 'group') continue;
            const around = atom.at < ref.at && ref.at < atom.at + atom.src.length; // a group that holds both: they are matched in the same round
            const always = around || (sure && q?.min !== 0);
            if (atom.no !== null && (atom.no === ref.to || atom.name === ref.to)) found.push({ item, sure: always && !around && atom.at < ref.at, around: around || ahead });
            groupsNamed(ref, atom.alts, always && atom.alts.length === 1, found, ahead || atom.look);
        }
    }
    return found;
}

const NO_REDOS = { severity: null, kind: null, snippet: null };
const REDOS_ALTS = 200; // branches of one alternation compared with each other
const REDOS_STEPS = 30000; // places looked at in one loop, see twoWays()
const REDOS_PARTS = 250; // a loop of more parts is not looked at in full
const REDOS_ROUNDS = 4; // a group repeated up to this often or more is a loop: (?:.*\n?){1,5} tries billions of ways too
const isLoop = (q) => q?.max >= REDOS_ROUNDS;
const REDOS_ROUNDS_NEEDED = 16; // a loop that needs this many rounds can run out of text, and then tries every way itself
/** The kind of a character, as a bit: 1 a line break, 2 one of a word, 4 any other. ^ $ \b and \B tell these apart. */
const kindOf = (c) => (WORD.test(c) ? 2 : c === '\n' ? 1 : 4);
const partsOf = (atom) => (atom.kind === 'group' ? cached(groupParts, atom, () => atom.alts.flat().reduce((n, item) => n + partsOf(item.atom), 1)) : 1);
/**
 * Whether a loop can read one text in two ways and be at the same place after it. Every such text doubles the ways, and
 * where what follows the loop does not match, the engine tries them all: (\w+\s?)+ reads "ab" in one round or in two.
 * Both ways are read together, one character at a time: exact for the characters of the sample, but for a lookaround,
 * taken as met, and a backreference, taken for any text of its group.
 * @param {object} group the loop's group
 * @param {string} flags
 * @param {object[][]} parsed the whole pattern, for its backreferences
 * @param {number | null} [ends] in a loop of few rounds a choice doubles the ways a few times only, a repeat of no fixed
 * length goes on: what can be there up to n times is read as if it never were (0) or always (1)
 * @returns {boolean | null} null: too large to look at in full
 */
function twoWays(group, flags, parsed, ends = null) {
    if (partsOf(group) > REDOS_PARTS) return null;
    const lines = flags.includes('m');
    let steps = REDOS_STEPS;
    // A place in the loop is what is left to read from there: an item and the place after it, one object for each.
    const places = new Map();
    const ids = new Map();
    const place = (atom, min, max, next) => cached(places, [cached(ids, atom, () => ids.size, Infinity), min, max, next?.id].join(), () => ({ atom, min, max, next, id: places.size }), Infinity);
    const before = (items, next) => items.reduceRight((after, { atom, q }) => {
        const [min, max] = [q?.min ?? 1, q?.max ?? 1];
        const fixed = ends !== null && max !== Infinity && max > min ? [min, max][ends] : null;
        return place(atom, fixed ?? min, fixed ?? max, after);
    }, next);
    const branches = (atom) => (atom.kind === 'group' ? atom.alts : cached(repeats, atom, () => {
        const named = groupsNamed(atom, parsed).filter(({ around }) => !around);
        const texts = named.flatMap(({ item }) => item.atom.alts.map(alt => alt.filter(i => i.atom.kind !== 'back')));
        return named.length && named.every(({ sure }) => sure) ? texts : [...texts, []]; // else it can be empty
    }));
    const repeats = new Map();
    /** The atoms that can take the next character at a place, as {atom, kinds: those the character may be of, next: the place after it}. at: the kind of the character before. */
    const takers = (from, at) => {
        const found = [];
        const go = (here, end, kinds) => { // the kinds the next character may be of where end is reached without one
            while (here !== end && kinds) {
                if (--steps < 0) return 0;
                const { atom, min, max, next } = here;
                let skip = min && !atom.look ? 0 : kinds;
                if (atom.kind === 'edge') {
                    skip = !lines ? 0 : atom.src === '$' ? kinds & 1 : at === 1 ? kinds : 0;
                } else if (atom.kind === 'bound') {
                    skip = kinds & ((atom.src === '\\b') === (at === 2) ? 5 : 2);
                } else if (max && !atom.look) {
                    const after = max > 1 ? place(atom, Math.max(0, min - 1), max > 8 ? Infinity : max - 1, next) : next;
                    if (atom.kind === 'char') found.push({ atom, kinds, next: after });
                    else for (const items of branches(atom)) skip |= go(before(items, after), after, kinds);
                }
                kinds = skip;
                here = next;
            }
            return kinds;
        };
        go(from, null, 7);
        return found;
    };
    const kindsOf = (chars) => [...chars].reduce((bits, c) => bits | kindOf(c), 0);
    const shared = new Map(); // two atoms -> the kinds of the characters both take
    const both = (a, b) => cached(shared, a.src + '\u0000' + b.src, () => kindsOf([...charSet(a, flags)].filter(c => charSet(b, flags).has(c))), Infinity);
    const loop = place(group, 0, Infinity, null);
    const seen = new Set();
    const queue = []; // [place, the other way's place (or the same: one way so far), at]
    /** Looks at two places a text can lead to; true when the two ways to them differ and they are one place. */
    const meet = (a, b, at, split) => {
        if (split && a === b) return true;
        const key = [Math.min(a.id, b.id), Math.max(a.id, b.id), at].join();
        if (!seen.has(key)) {
            seen.add(key);
            queue.push([a, b, at]);
        }
        return false;
    };
    const last = kindsOf(firstOfSeq([{ atom: group, q: null }], flags, true)); // a round begins behind another one
    for (const at of [1, 2, 4]) if (last & at) meet(loop, loop, at, false);
    while (queue.length) {
        const [a, b, at] = queue.pop();
        const [xs, ys] = [takers(a, at), takers(b, at)];
        for (const [i, x] of xs.entries()) {
            for (const [j, y] of ys.entries()) {
                if (--steps < 0) return null;
                if (a === b && j < i) continue;
                const kinds = both(x.atom, y.atom) & x.kinds & y.kinds;
                for (const kind of [1, 2, 4]) if (kinds & kind && meet(x.next, y.next, kind, a !== b || i !== j)) return true;
            }
        }
    }
    return steps < 0 ? null : false;
}
/**
 * Static ReDoS analysis: a loop that can read one text in two ways is exponential, (x+)+! and (\s*\n)+! but not (x+,)+!, and
 * (a|ab)+! but not (<br>|<hr>)+! (see twoWays()). Adjacent unbounded atoms that can match the same characters, \s*\s*!, are
 * polynomial, exponential many times over (HP:\s*(.*)\nMP:\s*(.*)\n ...). Something after them has to be able to fail: (x+)+
 * at a pattern's end takes the first way and never tries another. The characters are sampled: a verdict on the pattern's
 * shape, not a proof. kind 'dotalt' marks the linear but slow (.|\n)* (a suggestion, no severity; cls: the class to write
 * instead, where there is one).
 * @param {string} source
 * @param {string} flags
 * @param {object[][] | null} [parsed] tryParse() of them
 * @returns {{severity: 'exp' | 'poly' | null, kind: 'nested' | 'alternation' | 'adjacent' | 'dotalt' | null, snippet: string | null, cls?: string | null, unsure?: boolean}} unsure: too large to look at in full
 */
export function analyzeRedos(source, flags, parsed = tryParse(source, flags)) {
    if (!parsed) return NO_REDOS;
    sampleExtra = ownChars(source);
    let found = null;
    let unsure = false;
    const report = (severity, kind, snippet) => {
        if (!found || (severity === 'exp' && found.severity !== 'exp')) found = { severity, kind, snippet };
    };
    const quantText = (q) => (!q ? '' : q.max === Infinity ? (q.min > 1 ? `{${q.min},}` : q.min ? '+' : '*') : q.min === 0 && q.max === 1 ? '?' : `{${q.min === q.max ? q.min : `${q.min},${q.max}`}}`);
    const lines = flags.includes('m');
    const branches = (atom) => (atom.kind === 'group' ? atom.alts.slice(0, REDOS_ALTS) : [[{ atom, q: null }]]);
    /** Whether a group, or one in it, has two branches that can start with the same text. */
    const choice = (atom) => atom.kind === 'group' && !atom.look && (branches(atom).some((a, x) => branches(atom).slice(x + 1).some(b => canShare(a, b, flags))) || atom.alts.flat().some(item => choice(item.atom)));
    /** Whether a repeat of atom can take all the text that a round has to match. */
    const within = (round, atom) => round.every(item => canBeEmpty(item) || overlaps(charsOf(item.atom, flags), charsOf(atom, flags)));
    /**
     * Whether what the items match can always be made to end at the end of a line (of the text without the m flag), so that a
     * $ after them holds: .*$ and (?:\n> .*)*$. An item that need not be there is given up for it.
     */
    const reachesEnd = (items) => {
        const { atom, q } = items.at(-1) ?? {};
        if (!atom || atom.look) return false;
        if (atom.src === '$') return true;
        const all = atom.kind === 'group' ? atom.alts.every(reachesEnd)
            : atom.kind === 'char' && unbounded(q) && [...REDOS_SAMPLE, ...sampleExtra].every(c => c.length > 1 || (lines && LINE_BREAKS.includes(c)) || charSet(atom, flags).has(c));
        if (all && (atom.kind === 'char' || q?.min !== 0)) return true;
        return q?.min === 0 && (all || atom.kind === 'char' || !unbounded(q)) && reachesEnd(items.slice(0, -1));
    };
    const lastToFail = (items, needed) => items.findLastIndex((item, k) => (!needed || needed.has(item)) && canFail(item) && !(item.atom.src === '$' && reachesEnd(items.slice(0, k))));
    /** The items of a sequence with those of its groups of one round in their place: \s*(.*) is \s*.* (needed: takes those of no optional group). */
    const flat = (items, needed) => items.flatMap((item) => {
        if (item.atom.kind === 'group' && !item.atom.look && (item.q?.max ?? 1) === 1 && item.atom.alts.length === 1) return flat(item.atom.alts[0], item.q?.min === 0 ? undefined : needed);
        needed?.add(item);
        return [item];
    });
    const prose = (atom) => ['a', ' '].every(c => charsOf(atom, flags).has(c));
    /** Neighbouring repeats that can share a text, over and over or as part of what a backreference repeats: (.{20,})[\s\S]*?\1. */
    const neighbours = (items, fails) => {
        const needed = new Set(); // what fails in an optional group ends that group, not the match
        const all = flat(items, needed);
        const row = all.filter(({ atom }) => !isZeroWidth(atom));
        const last = lastToFail(all, needed);
        const pairs = row.flatMap((item, k) => (k && unbounded(item.q) && unbounded(row[k - 1].q) && (fails || all.indexOf(item) < last)
            && overlaps(charsOf(item.atom, flags), charsOf(row[k - 1].atom, flags)) ? [[row[k - 1], item]] : []));
        const text = (pair) => pair.map(({ atom, q }) => atom.src + quantText(q)).join('');
        if (pairs.length >= REDOS_ROUNDS_NEEDED) report('exp', 'adjacent', text(pairs[0]));
        for (const { atom } of row) {
            if (atom.kind !== 'back') continue;
            const held = groupsNamed(atom, parsed).flatMap(({ item }) => flat([{ ...item, q: null }]));
            const pair = pairs.find(two => two.every(item => prose(item.atom)) && two.some(item => held.includes(item)));
            if (pair) report('poly', 'adjacent', text(pair));
        }
    };
    // loop: the innermost repeated group around the sequences, {q, fails}, null outside one; fails: whether something after
    // them can fail, which sends the engine back to try other ways
    const walk = (seqs, loop, fails) => {
        for (const items of seqs) {
            neighbours(items, fails);
            const last = lastToFail(items);
            items.forEach(({ atom, q }, k) => {
                if (atom.kind === 'group' && atom.look) walk(atom.alts, null, false); // matched apart from what is around it
                if (isZeroWidth(atom) || atom.kind === 'back') return;
                if (atom.kind === 'group') {
                    const failsAfter = fails || last > k;
                    const inner = isLoop(q) ? { q, fails: failsAfter || q.min >= REDOS_ROUNDS_NEEDED } : loop;
                    // (…){2,}: the text can run out before the last round it needs
                    walk(atom.alts, inner, (isLoop(q) ? inner.fails : failsAfter) || (q?.min > 1 && atom.alts.some(alt => alt.some(canFail))));
                    if (isLoop(q) && inner.fails && found?.severity !== 'exp') {
                        const ways = (q.max < REDOS_ROUNDS_NEEDED ? [0, 1] : [null]).map(ends => twoWays(atom, flags, parsed, ends));
                        if (ways.includes(true)) report('exp', choice(atom) ? 'alternation' : 'nested', atom.src + quantText(q));
                        else if (ways.includes(null)) unsure = true;
                    }
                    if (!found && unbounded(q) && atom.alts.length > 1 && atom.alts.every(a => a.length === 1 && a[0].atom.kind === 'char' && !a[0].q)) found = { severity: null, kind: 'dotalt', snippet: atom.src + quantText(q), cls: unionClass(atom.alts.map(a => a[0].atom), flags) };
                }
                if (!unbounded(q)) return;
                let between = ''; // what can be missing between the two: \s*,?\s* is \s*\s* where there is no comma
                for (let j = k + 1; j < items.length; j++) {
                    const next = items[j];
                    if (isZeroWidth(next.atom) || next.atom.kind === 'back') break;
                    const text = next.atom.src + quantText(next.q);
                    if (unbounded(next.q) && (fails || last > j) && branches(atom).some(a => branches(next.atom).some(b => canShare(a, b, flags) && within(a, next.atom) && within(b, atom)))) {
                        report(loop && (loop.fails || loop.q.min >= REDOS_ROUNDS) ? 'exp' : 'poly', 'adjacent', atom.src + quantText(q) + between + text);
                        break;
                    }
                    if (next.q?.min !== 0) break;
                    between += text;
                }
            });
        }
    };
    walk(parsed, null, false);
    return unsure && !found?.severity ? { ...NO_REDOS, ...found, unsure } : found ?? NO_REDOS;
}

/** Whether a run of own characters ends in one place only: what has to come next, \s*(\d+), is none of them. */
function endsOnce(own, items, flags) {
    for (const { atom, q } of items) {
        if (isZeroWidth(atom)) continue;
        if (atom.kind === 'back') return false;
        if (!(atom.kind === 'char' ? !overlaps(own, charSet(atom, flags)) : atom.alts.every(alt => endsOnce(own, alt, flags)))) return false;
        if (q?.min !== 0) return true;
    }
    return false;
}
/**
 * In how many ways a search can go through a pattern from one place in a text of max characters, at most: a repeat's
 * lengths times those of the other repeats, and every round of a repeated group again (only the rounds it needs where
 * nothing after it can fail: (\s*\n){3,} stops trying at its third). A repeat has one length where
 * nothing after it can fail and where endsOnce() says so, but not inside a group after another repeat: it can run over
 * its text again for each of that one's lengths, \n[^<]*(?:\s*<br>)?<. It does not where that repeat cannot pass what a
 * match begins with (\[IMG:\s*([^\]]+)\]: other text from each place), or this one a character between (src="([^"]*)").
 * rest: what follows the sequences; loops: they are in a repeated group or a lookaround, whose end rest does not tell;
 * start: the characters a match begins with; open: after such a repeat, the sets of the characters between it and here.
 */
function waysThrough(seqs, flags, max, rest = [], loops = false, start = null, open = null) {
    const ways = seqs.map((items) => {
        const first = start ?? firstOfSeq(items, flags);
        let between = open;
        return items.reduce((n, { atom, q }, k) => {
            const least = q?.min ?? 1;
            const most = q?.max ?? 1;
            const after = most > least || atom.kind === 'group' ? [...items.slice(k + 1), ...rest] : [];
            const apart = loops || most > 1 || !!atom.look;
            const own = charsOf(atom, flags);
            const inner = atom.kind === 'group' ? waysThrough(atom.alts, flags, max, most > 1 || atom.look ? [] : after, apart, first, between) : 1;
            const again = open?.every(set => overlaps(set, own));
            const once = most === least || (!loops && !after.some(canFail)) || (!again && atom.kind === 'char' && endsOnce(own, after, flags));
            const lengths = inner > 1 ? inner ** (loops || after.some(canFail) ? most : least) + (least ? 0 : 1)
                : loops && seqs.length > 1 && atom.kind === 'back' ? max // whether another branch matches what it repeats is not known
                    : once ? 1 : Math.min(most, max) - Math.min(least, max) + 1;
            if (lengths > PROBE_WAYS && overlaps(first, own)) between = [];
            else if (between && least && atom.kind === 'char') between = [...between, own];
            return n * lengths;
        }, 1);
    });
    if (loops && seqs.some((a, k) => k < REDOS_ALTS && seqs.slice(k + 1, REDOS_ALTS).some(b => canShare(a, b, flags)))) return ways.reduce((a, b) => a + b);
    return Math.max(...ways);
}

// ---- Texts that make a pattern backtrack (the stress test's) ----

const ATTACK_PUMPS = 4; // characters tried in one repeat
const ATTACKS = 60; // texts for one pattern
const READABLE = ['a', '1', ' ', '\n', '!', '-']; // told apart by the pattern no better than others, these are taken

/** A short text an item can match (a guess, not a proof: lookarounds count as empty). held: the text each group took, for its backreferences. */
function sampleOf({ atom, q }, flags, held, least = 0) {
    let text = '';
    if (atom.kind === 'char') {
        const set = charSet(atom, flags);
        text = atom.lit ?? READABLE.find(c => set.has(c)) ?? [...set][0] ?? '';
    } else if (atom.kind === 'back') {
        text = held.get(atom.to) ?? '';
    } else if (atom.kind === 'group' && !atom.look) {
        text = sampleText(atom.alts.find(alt => alt.length) ?? [], flags, held, least);
        held.set(atom.no, text).set(atom.name, text);
    }
    return text.repeat(Math.min(Math.max(q?.min ?? 1, least), 100));
}
const sampleText = (items, flags, held = new Map(), least = 0) => items.map(item => sampleOf(item, flags, held, least)).join('');

/**
 * Texts on which a pattern's repeats have the most ways to share one run, as {before, pump, after}: before leads up to a
 * repeat of REDOS_ROUNDS or more, pump is what it repeats, and after is a character that lets the match fail there. A character more
 * parts of the pattern can match gives more ways, so those come first; what stands between two repeats, and a repeated
 * group's branches, are pumps too. So is a text of the whole pattern short of its last character, in which every repeat has
 * something to share; for a backreference, a text in which no part comes twice (once: it is cut to length, not repeated).
 * @param {string} source
 * @param {string} flags
 * @returns {{before: string, pump: string, after: string, once?: boolean}[]}
 */
function attackTexts(source, flags) {
    const parsed = tryParse(source, flags);
    if (!parsed) return [];
    sampleExtra = ownChars(source);
    const sets = [];
    const collect = (seqs) => {
        for (const { atom } of seqs.flat()) {
            if (atom.kind === 'char') sets.push(charSet(atom, flags));
            else if (atom.kind === 'group') collect(atom.alts);
        }
    };
    collect(parsed);
    // characters the same parts of the pattern match are the same to it: one of each kind, by how many parts match it
    const kinds = new Map();
    for (const c of new Set([...READABLE, ...REDOS_SAMPLE, ...unitsOf(sampleExtra, flags), ...sets.flatMap(set => (set.size < 9 ? [...set] : []))])) {
        const parts = sets.map(set => (set.has(c) ? 1 : 0));
        const key = parts.join('');
        if (!kinds.has(key)) kinds.set(key, { c, parts: parts.reduce((a, b) => a + b, 0) });
    }
    const chars = [...kinds.values()].sort((a, b) => b.parts - a.parts);
    const found = new Map();
    const add = (nth, before, pump, after, once = false) => {
        if (pump) found.set([before, pump, after].join('\u0000'), { nth, attack: { before, pump, after, once } });
    };
    const walk = (items, lead, held) => {
        let before = lead;
        items.forEach((item, k) => {
            const { atom, q } = item;
            if (atom.kind === 'group' && !atom.look) for (const alt of atom.alts) walk(alt, before, new Map(held));
            if (isLoop(q)) {
                const own = charsOf(atom, flags);
                const pumps = chars.filter(({ c }) => own.has(c)).slice(0, ATTACK_PUMPS).map(({ c }) => c);
                if (atom.kind === 'group') pumps.push(...atom.alts.slice(0, ATTACK_PUMPS).map(alt => sampleText(alt, flags, new Map(held), 1)));
                const next = items.findIndex((i, n) => n > k && isLoop(i.q));
                const between = next > 0 ? sampleText(items.slice(k + 1, next), flags, new Map(held)) : '';
                if (unitsOf(between, flags).every(c => own.has(c))) pumps.push(between);
                const after = chars.findLast(({ c }) => !own.has(c))?.c ?? '';
                pumps.forEach((pump, nth) => add(nth, before, pump, after));
            }
            before += sampleOf(item, flags, held);
        });
    };
    for (const alt of parsed) {
        walk(alt, '', new Map());
        add(0, '', sampleText(alt, flags, new Map(), 1).slice(0, -1), '');
    }
    if (/\\(?:[1-9]|k<)/.test(source)) add(0, '', Array.from({ length: 2000 }, (_, i) => i).join(' '), '', true);
    // every repeat's first text, then every one's second: a pattern with many of them is tried to its end
    return [...found.values()].sort((a, b) => a.nth - b.nth).slice(0, ATTACKS).map(({ attack }) => attack);
}
/**
 * Whether no match can contain or depend on a newline, so running the pattern on the text after a line break gives
 * the same replacements as on the whole text (④ incremental). Conservative: no character (lookarounds included) may
 * match "\n", ^ and $ need the m flag, g is required, y refused, as are modifier groups (their flags are not the
 * pattern's) and unparsed patterns.
 * @param {RegExp} re
 * @param {object[][] | null} [parsed] tryParse() of it
 * @returns {boolean}
 */
export function isLineLocal(re, parsed = tryParse(re.source, re.flags)) {
    const { flags } = re;
    if (!parsed || !flags.includes('g') || flags.includes('y')) return false;
    const ok = (seqs) => seqs.every(items => items.every(({ atom }) => {
        if (atom.kind === 'edge') return flags.includes('m'); // without m, ^ and $ are the text's ends
        if (atom.kind === 'char') return !charSet(atom, flags).has('\n');
        return atom.kind !== 'group' || (!atom.mods && ok(atom.alts)); // a backreference repeats a group, which holds no newline either
    }));
    return ok(parsed);
}

// ---- ⑩ Slow patterns in a faster, equivalent way ----

const LINE_BREAKS = ['\n', '\r', '\u2028', '\u2029']; // what . does not match without the s flag
/** A character inside a class. */
const classCode = (c) => {
    if (c >= ' ' && c <= '~') return (/[\\\]^-]/.test(c) ? '\\' : '') + c;
    const code = c.codePointAt(0);
    return { '\n': '\\n', '\r': '\\r' }[c] ?? (code > 0xffff ? `\\u{${code.toString(16)}}` : '\\u' + code.toString(16).padStart(4, '0'));
};
/** A one-character atom as the inside of a class, null where that is not certain to match the same. */
function classPart({ lit, src }, flags) {
    if (lit !== null) return classCode(lit);
    if (/^\\[dDsSwW]$/.test(src)) return src === '\\W' && flags.includes('u') && flags.includes('i') ? null : src; // \W with i and u differs inside a class
    if (/^\[(?![\^\-\]])[^\\]*[^\\-]\]$/.test(src)) return src.slice(1, -1); // a plain class: no escape, no - at its ends
    return null;
}
/** One class for a choice between single characters, (.|\s) or ([^<]|\n); null when it cannot be told. */
function unionClass(atoms, flags) {
    const one = (atom) => new RegExp('^(?:' + atom.src + ')$', flags.replace(/[gy]/g, ''));
    if (atoms.some(atom => atom.src === '.')) { // it matches all but line breaks, less those it or the others match
        const left = LINE_BREAKS.filter(c => !atoms.some(atom => one(atom).test(c)));
        return left.length ? `[^${left.map(classCode).join('')}]` : '[\\s\\S]';
    }
    const negated = atoms.filter(atom => atom.src.startsWith('[^'));
    if (!negated.length) {
        const parts = atoms.map(atom => classPart(atom, flags));
        return parts.includes(null) ? null : '[' + parts.join('') + ']';
    }
    // [^<] or others: what the negated one leaves out, less what the others match
    if (negated.length > 1 || flags.includes('i') || !/^\[\^[^\\\-\]\ud800-\udfff]+\]$/.test(negated[0].src)) return null;
    const others = atoms.filter(atom => atom !== negated[0]).map(one);
    const left = [...negated[0].src.slice(2, -1)].filter(c => !others.some(re => re.test(c)));
    return '[^' + left.map(classCode).join('') + ']';
}
/**
 * The pattern with every repeated choice between single characters written as a class: (.|\s)* as [...]*. Each round takes
 * one character either way, so the matches and the groups are the same; but a character two branches can take doubled the
 * ways to try on every one of them, which froze the page where the rest of the pattern did not match.
 * @returns {string | null} the new source, null when there is nothing to rewrite
 */
export function easeSource(source, flags, parsed = tryParse(source, flags)) {
    if (!parsed) return null;
    const edits = [];
    const walk = (seqs) => {
        for (const { atom, q } of seqs.flat()) {
            if (atom.kind !== 'group') continue;
            const single = atom.alts.length > 1 && !atom.look && !atom.mods && unbounded(q) && atom.alts.every(alt => alt.length === 1 && !alt[0].q && alt[0].atom.kind === 'char');
            const cls = single ? unionClass(atom.alts.map(alt => alt[0].atom), flags) : null;
            if (cls) edits.push({ at: atom.at, len: atom.src.length, text: /^\((?:\?(?::|<[^>]+>))?/.exec(atom.src)[0] + cls + ')' });
            else if (!atom.mods) walk(atom.alts); // inside (?s:) or (?i:) other flags hold than the classes are written for
        }
    };
    walk(parsed);
    if (!edits.length) return null;
    let out = '';
    let from = 0;
    for (const { at, len, text } of edits) {
        out += source.slice(from, at) + text;
        from = at + len;
    }
    return out + source.slice(from);
}

/** Whether a match can begin with an unbounded repeat, so that each place it does not match from costs a run over the text. */
function startsOpen(seqs, flags) {
    return seqs.some((items) => {
        for (const { atom, q } of items) {
            if (atom.kind === 'edge' && !flags.includes('m')) return false; // ^: one place only
            if (isZeroWidth(atom)) continue;
            if (unbounded(q) || (atom.kind === 'group' && startsOpen(atom.alts, flags))) return true;
            if (q?.min !== 0) return false;
        }
        return false;
    });
}
/**
 * For [\s\S]*<\/think> and the like: the last place of a text a match can begin at, as every match holds the pattern's
 * literals. Past it, the engine would run over the rest of the text once for each of its characters. null for a pattern
 * this says nothing of.
 * @returns {((str: string) => number) | null}
 */
export function lastStartOf(source, flags, parsed = tryParse(source, flags), { terms } = extractNeedle(source, flags, parsed)) {
    if (!parsed || !terms.length || !flags.includes('g') || flags.includes('y') || !startsOpen(parsed, flags)) return null;
    if (!flags.includes('i')) return (str) => Math.min(...terms.map(set => Math.max(...set.map(lit => str.lastIndexOf(lit)))));
    const res = terms.map(set => new RegExp(set.map(escapeRe).join('|'), flags.includes('u') ? 'giu' : 'gi')); // folds case as the pattern does
    return (str) => Math.min(...res.map((re) => {
        let last = -1;
        re.lastIndex = 0;
        for (let m; (m = re.exec(str));) {
            last = m.index;
            re.lastIndex = last + (str.codePointAt(last) > 0xffff ? 2 : 1); // the next one can overlap this one
        }
        return last;
    }));
}
/** A global replace that looks for no match beginning after last. by: a callback, or a buildTemplate() template. */
export function replaceUntil(re, str, by, last) {
    let out = '';
    let from = 0;
    re.lastIndex = 0;
    while (re.lastIndex <= last) {
        const m = re.exec(str);
        if (!m) break;
        const end = re.lastIndex; // past the match, never empty: it holds a literal. by() can run this pattern too
        const args = m.groups ? [...m, m.index, str, m.groups] : [...m, m.index, str];
        out += str.slice(from, m.index) + (typeof by === 'string' ? expandTemplate(by, args) : by(...args));
        from = re.lastIndex = end;
    }
    re.lastIndex = 0;
    return from ? out + str.slice(from) : str;
}
const BOOST_TAIL = 256; // characters after the last place: with fewer, the engine's own replace is as fast

/** The analyzer's verdict in words, and what to do about it. */
const REDOS_REASONS = {
    nested: (s) => t`nested quantifier ${s}`,
    alternation: (s) => t`alternation with overlapping branches ${s}`,
    adjacent: (s) => t`adjacent overlapping quantifiers ${s}`,
    // ([\s\S] is what people write; the exact class of (.|\n) leaves out \r and two rare line breaks)
    dotalt: (s, cls = '') => (cls ? t`${s} → the character class ${cls.replace(/^\[\^(?:\\r|\\u202[89])+\]$/, '[\\s\\S]')}` : t`${s} → one character class`),
};
const REDOS_SUGGESTIONS = { // for the exp / poly shapes; dotalt's reason is its suggestion
    nested: () => t`Repeat one thing only: (x+)+ → x+, (?:\\w+\\s?)* → [\\w\\s]*, (?:\\s*x\\n?)+ → (?:\\s*x)+`,
    alternation: () => t`Make the branches start with different characters, or merge them: (a|ab) → ab?`,
    adjacent: () => t`Merge them into one quantifier, or end the first at a character the second cannot match: .*.* → .*, \\s*(.*) → (.*)`,
};
const redosReason = (r) => REDOS_REASONS[r.kind]?.(r.snippet, r.cls) ?? '';
const redosSuggestion = (r) => REDOS_SUGGESTIONS[r.kind]?.() ?? '';

// ---- Script info: compiled pattern key -> script metadata ----

const keyOf = (re) => re.source + '\u0000' + re.flags;

// A RAW/ESCAPED find pattern with macros compiles differently when their values change. One with the name macros only
// ({{user}}) is read again when it does (namedMoved()), so the script info always has it as it compiles now. Any other
// ({{random}}, {{getvar}}) can compile to another pattern at every run: nothing is kept of its runs, and a shape in which
// each macro is any text tells whose they are.
const MACRO_SPLIT = /{{[^{}]*}}|<(?:user|bot|char(?:ifnotgroup)?|group)>/gi;
// A macro inside another one, or a block ({{if ...}}...{{/if}}): what stands between its parts can go with it.
const MACRO_BLOCK = /{{(?:(?!}})[\s\S])*{{|{{\s*(?:[#/]|(?:if|else|trim)\b)/i;
/** What a find pattern with changing macros can compile to, as a RegExp for pattern strings. */
function shapeOf(find) {
    const [, raw, flags] = /^([\s\S]*\/)([a-z]+)$/.exec(find) ?? [null, find, '']; // /x/ig compiles to the same as /x/gi
    const end = raw.lastIndexOf('}}') + 2;
    const texts = MACRO_BLOCK.test(raw) ? [raw.slice(0, raw.search(MACRO)), ...raw.slice(end).split(MACRO_SPLIT)] : raw.split(MACRO_SPLIT);
    // SillyTavern's macro engine takes the backslash off \{ and \}
    const parts = texts.map(text => escapeRe(text).replace(/\\\\\\([{}])/g, '(?:\\\\)?\\$1'));
    const last = parts.pop();
    // Every part but the last is taken at its first place, which says as much here: trying each combination of places
    // froze the page for 20 s on five macros and another script's list of 200 words.
    const lead = parts.map((part, k) => (k ? `(?=([\\s\\S]*?${part}))\\${k}` : part)).join('');
    return new RegExp('^' + lead + '[\\s\\S]*?' + last + (flags && `[${flags}]{${flags.length}}`) + '$');
}
// Macros that write a variable, by name ({{setvar}}, {{flushglobalvar}}, {{#setvarkey}}) or in the short form ({{.x = 1}}, {{$x++}}).
const WRITING_MACRO = /{{[\s!?~>/#]*(?:(?:set|add|inc|dec|delete|flush)(?:global)?var(?:key|index)?\b|banned\b|[.$][^{}]*(?:=|\+\+|--))/i;
// A macro as written, with macros inside it, for a reader.
const MACRO_TEXT = /{{(?:[^{}]|{{[^{}]*}})*}}|<(?:user|bot|char(?:ifnotgroup)?|group)>/gi;
/** The macros in texts whose value can differ between two renders of a message: all but the static ones. */
const changingMacros = (texts) => [...new Set(texts.flatMap(text => String(text).match(MACRO_TEXT) ?? []).filter(m => m.replace(staticMacro, '') !== '' && !/^{{\s*(?:\/|else\b)/i.test(m)))];
// ---- ⑥ Fast path ----

const VERIFY_RUNS = 3; // a script's first fast-path runs are compared with SillyTavern's callback
const fastPathOff = new Set(); // fast keys that disagreed once: the callback for the session
const INC_VERIFY_RUNS = 3; // ④ a script's first incremental runs are compared with a full run
const incOff = new Set(); // pattern keys whose incremental run disagreed once: full runs for the session

/**
 * SillyTavern's replacer (runRegexScript) as a native string template: {{match}} and $0 become $&, $n a two-digit $nn,
 * $<name> stays with named groups and is '' without, every other $ is escaped. A $n beyond the group count gives a
 * null template (the callback would read the match offset or input there); refs lists every reference for the lint.
 * @param {string} replaceString
 * @param {RegExp} re
 * @returns {{template: string | null, named: boolean, refs: {ref: string, ok: boolean}[]}}
 */
export function buildTemplate(replaceString, re) {
    const { count: groupCount, names } = countGroups(re.source);
    const named = names.size > 0;
    const refs = [];
    let ok = true;
    const template = replaceString.replace(MATCH_MACRO, '$0').replace(/\$(\d+)|\$<([^>]+)>|\$/g, (m, num, name) => {
        if (num) {
            const n = Number(num);
            if (n === 0) return '$&';
            const fits = n <= groupCount && n <= 99;
            refs.push({ ref: m, ok: fits, stray: !fits }); // stray: SillyTavern inserts the match's offset or the input
            ok &&= fits;
            return fits ? '$' + String(n).padStart(2, '0') : m;
        }
        if (name !== undefined) {
            refs.push({ ref: m, ok: names.has(name), stray: false }); // '' in SillyTavern when no group has the name
            return named ? m : '';
        }
        return '$$';
    });
    return { template: ok ? template : null, named, refs };
}

/**
 * What a native replace makes of a buildTemplate() template for one match (its callback arguments): $$, $&, two-digit
 * $nn and $<name> as GetSubstitution reads them. Used to verify the template against SillyTavern's callback per match.
 */
function expandTemplate(template, args) {
    const last = args[args.length - 1];
    const groups = typeof last === 'object' ? last : undefined;
    let out = '';
    for (let i = 0; i < template.length; i++) {
        const c = template[i];
        if (c !== '$') {
            out += c;
            continue;
        }
        const n = template[i + 1];
        if (n === '$') {
            out += '$';
            i++;
        } else if (n === '&') {
            out += args[0];
            i++;
        } else if (n === '<') {
            const e = template.indexOf('>', i);
            out += groups?.[template.slice(i + 2, e)] ?? '';
            i = e;
        } else {
            out += args[Number(template.slice(i + 1, i + 3))] ?? '';
            i += 2;
        }
    }
    return out;
}

/** The second tier: groups filled and trim strings removed as runRegexScript() does it, without substituteParams(). */
function buildTrimReplacer(replaceString, trims, named) {
    const normalized = replaceString.replace(MATCH_MACRO, '$0');
    return function () {
        const args = arguments;
        const groups = named ? args[args.length - 1] : null;
        return normalized.replaceAll(/\$(\d+)|\$<([^>]+)>/g, (_, num, name) => {
            let v = num ? args[Number(num)] : groups && groups[name];
            if (!v) return '';
            for (const trim of trims) v = v.replaceAll(trim, '');
            return v;
        });
    };
}

/** A ⑥ fast path: the template, or a lean callback when there are trim strings. */
const fastOf = (key, template, replaceString, trims, named) => ({
    key,
    template: trims.length ? null : template,
    replacer: trims.length ? buildTrimReplacer(replaceString, trims, named) : null,
    verify: VERIFY_RUNS,
});

/** What a fast path makes of a match; args: the callback's arguments. */
const resultOf = ({ template, replacer }, args) => (template !== null ? expandTemplate(template, args) : replacer(...args));

/** @type {{map: Map<string, object>, strings: Map<string, string>, named: object[], loose: object[], off: Set<string>, invalid: object[], counts: object, depthRules: number[][], display: object[], version: string, displayVersion: string, snapshot: object[], names: string[] | null, live: Map<string, object>} | null} */
let infoCache = null;
let infoCurrent = false; // compared with SillyTavern's script lists in this synchronous burst of calls, see ensureInfo()
let infoBuilds = 0; // in the JSON report

// Parsed patterns, needles and templates outlive a rebuild (re-parsing hundreds of scripts each time was a parse storm).
const CACHE_MAX = 2000;
const compiledCache = new Map(); // pattern string, as RegexProvider receives it -> RegExp | null
const analysisCache = new Map(); // "source\0flags" -> analysisOf()
const templateCache = new Map(); // fast key -> buildTemplate()
/** Adds a new key to a map holding at most max entries, dropping the oldest first. */
function setCapped(map, key, value, max) {
    if (map.size >= max) map.delete(map.keys().next().value);
    map.set(key, value);
}
function cached(map, key, make, max = CACHE_MAX) {
    let v = map.get(key);
    if (v === undefined) setCapped(map, key, v = make(), max);
    return v;
}
// regexFromString() swallows the engine's error: compiled again, split the same way, for the invalid-pattern list.
const compile = (pattern) => cached(compiledCache, pattern, () => {
    const re = regexFromString(pattern);
    if (re) return { re, error: null };
    let error = t`Not a valid pattern`;
    try {
        const m = /(\/?)(.+)\1([a-z]*)/i.exec(pattern);
        new RegExp(m ? m[2] : pattern, m ? m[3] : '');
    } catch (e) { error = String(e?.message ?? e); }
    return { re: null, error };
});
/**
 * What a pattern's source says: ②'s literals, the backtracking verdict, whether ④ can run it line by line, and for ⑩ its
 * equivalent form (eased; safe: that one has no backtracking risk) and the last place a match can begin at.
 */
const analysisOf = (re) => cached(analysisCache, keyOf(re), () => {
    try {
        return analyse(re);
    } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        // nested deeper than the analysers' stack allows: the pattern runs as it is, without ②, ④'s incremental runs or ⑩
        return { needle: extractNeedle(re.source, re.flags, null), redos: NO_REDOS, lineLocal: false, eased: null, safe: false, lastStart: null, calm: false, probe: false, watchFrom: 0 };
    }
});
function analyse(re) {
    const { source, flags } = re;
    const parsed = tryParse(source, flags);
    const needle = extractNeedle(source, flags, parsed);
    const redos = analyzeRedos(source, flags, parsed);
    const easedSource = easeSource(source, flags, parsed);
    let eased = null;
    if (easedSource !== null) try { eased = new RegExp(easedSource, flags); } catch { /* the pattern as it is */ }
    const easedParsed = eased && tryParse(easedSource, flags);
    const safe = !!eased && !!redos.severity && !analyzeRedos(easedSource, flags, easedParsed).severity;
    // calm: SillyTavern's own search may be made once more on the same text (the order check's look at an earlier script)
    const form = easedParsed || parsed; // the one it runs in
    const calm = !!form && !startsOpen(form, flags) && !redos.unsure && (!redos.severity || safe);
    const ways = form ? waysThrough(form, flags, CONFLICT_TEST_MAX) : Infinity;
    const few = ways <= PROBE_WAYS * (CONFLICT_TEST_MAX + 1);
    return {
        needle, redos, lineLocal: isLineLocal(re, parsed), eased, safe, lastStart: lastStartOf(source, flags, parsed, needle),
        calm, probe: calm && few, watchFrom: few ? Infinity : [1000, 200, 0, 0][(ways < 1e13 ? 0 : ways < 1e16 ? 1 : 2) + Number(startsOpen(form ?? [], flags))],
    };
}
/**
 * probe: whether this extension may run a calm pattern where SillyTavern does not (the lint's search for a second match, the
 * order check's run on an earlier script's input). Others can cost far more there than the run SillyTavern makes:
 * /(\w+\s?)+:/ matches at once in SillyTavern and froze the page searching the rest of the text, and a pattern that
 * begins with [\s\S]*? runs over the rest once for every character it fails at. The marks are read off a pattern's shape
 * and can miss one, so it also needs few ways through: a repeat's lengths times PROBE_WAYS, which is one repeat of any
 * length, and an optional item or two.
 * watchFrom: the length of a text from which ⑪ watches the runs of a pattern with more ways. Repeats that can share a text
 * go through about n^k/k! of them, k the repeats and n its length: a second's work is a run of 1000 blanks for the three in
 * <b>\s*(.*?)\s*<\/b>, 200 for four, and any text will do for more, or for a loop with a choice in it. A pattern that begins
 * with one of them tries again from every blank: as if it had one more.
 */
const PROBE_WAYS = 4;

/**
 * SillyTavern's script lists as {origin, list, runs}, in the engine's priority order (global, preset, scoped). A
 * preset's or a card's scripts the user did not allow come last, with runs false: only /regex runs those.
 */
function readGroups() {
    if (!patched) return [];
    const groups = [];
    const idle = [];
    try {
        for (const [name, type] of Object.entries(SCRIPT_TYPES)) {
            const origin = name.toLowerCase();
            const list = getScriptsByType(type, { allowedOnly: true });
            const all = getScriptsByType(type, { allowedOnly: false });
            groups.push({ origin, list, runs: true });
            if (all.length > list.length) idle.push({ origin, list: all, runs: false });
        }
    } catch (e) { console.warn('[RegexPerf] reading regex scripts failed', e); }
    return [...groups, ...idle];
}
const listOf = (value) => (Array.isArray(value) ? value : []);
/**
 * What the script info is made of, per script. SillyTavern's regex editor prints the chat again before any event says
 * that a script changed, so every field counts. (Fields are spelled out: a loop over their names took 5 times as long;
 * an unchanged string compares by reference.)
 */
const copyOf = (s) => ({
    id: s?.id, scriptName: s?.scriptName, disabled: s?.disabled, findRegex: s?.findRegex, replaceString: s?.replaceString,
    substituteRegex: s?.substituteRegex, markdownOnly: s?.markdownOnly, promptOnly: s?.promptOnly, minDepth: s?.minDepth, maxDepth: s?.maxDepth,
    trimStrings: [...listOf(s?.trimStrings)], placement: [...listOf(s?.placement)],
});
const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const sameScript = (a, s) => a.id === s?.id && a.scriptName === s?.scriptName && a.disabled === s?.disabled && a.findRegex === s?.findRegex
    && a.replaceString === s?.replaceString && a.substituteRegex === s?.substituteRegex && a.markdownOnly === s?.markdownOnly && a.promptOnly === s?.promptOnly
    && Object.is(a.minDepth, s?.minDepth) && Object.is(a.maxDepth, s?.maxDepth) // NaN from the editor's empty field
    && sameList(a.trimStrings, listOf(s?.trimStrings)) && sameList(a.placement, listOf(s?.placement));
const snapshotOf = (groups) => groups.map(({ list, runs }) => ({ runs, copies: list.map(copyOf) }));
const sameSnapshot = (groups, snapshot) => groups.length === snapshot.length
    && groups.every(({ list, runs }, g) => runs === snapshot[g].runs && list.length === snapshot[g].copies.length && list.every((s, i) => sameScript(snapshot[g].copies[i], s)));
// No macros in the replacement or trim strings: the output depends only on the input, so it can be memoized.
const pureOf = (rep, trims) => !MACRO.test(rep) && !trims.some(trim => MACRO.test(String(trim)));
// Group text can still join into macro syntax (SillyTavern substitutes it) where two references meet ($1$2), a brace
// stands beside one ({$1}), a legacy marker is completed around one (<$1>, <us$1 and "er>") or trim strings cut out what
// stood between two braces: each match of such a script is checked.
const GROUP_REF = /\$(?:\d+|<[^>]+>)/;
const assemblesOf = (rep, trims) => /\$(?:\d+|<[^>]+>)(?:[{}$]|[a-z]*>)|(?:\{|<[a-z]*)\$(?:\d|<)/i.test(rep) || (trims.length > 0 && GROUP_REF.test(rep));

/**
 * The script info, read again when a script changed, whatever event SillyTavern sends and when: the lists are compared
 * with their snapshot once per synchronous burst (a chat's print, a prompt, a streaming tick), in which nothing changes.
 * Runs on every RegexProvider.get().
 */
function ensureInfo() {
    const names = infoCache?.names; // a pattern with a name in it compiles to another one after a rename
    const renamed = !!names && (names[0] !== st.name1 || names[1] !== st.name2);
    if (infoCurrent && !renamed) return infoCache;
    const groups = readGroups();
    if (checkMacros() || renamed || !infoCache || !sameSnapshot(groups, infoCache.snapshot) || namedMoved(infoCache.named)) {
        const t0 = performance.now();
        infoCache = buildInfo(groups);
        setupMs += performance.now() - t0;
    }
    infoCurrent = true;
    queueMicrotask(() => { infoCurrent = false; });
    return infoCache;
}

/**
 * A script's find pattern as runRegexScript() compiles it now: {re, error, pattern, mode, dynamic, changing}; dynamic:
 * macros go into it, changing: some of them can change within a render (the static ones are in the ⑨/⑤ key). Reading a
 * script must change nothing: a pattern with a macro that writes a variable is not compiled here, nor any with a changing
 * macro where the script may not run (runs); like: the pattern with a word in place of each macro, for the checks of its shape.
 */
function compileFind(s, substituteParamsExtended, runs = true) {
    let pattern = s.findRegex;
    const mode = Number(s.substituteRegex); // 1 RAW, 2 ESCAPED
    const substituted = mode === 1 || mode === 2;
    const dynamic = substituted && MACRO.test(pattern);
    const changing = dynamic && MACRO.test(pattern.replace(staticMacro, ''));
    if (changing && (!runs || WRITING_MACRO.test(pattern))) return { re: null, like: compile(pattern.replace(MACRO_TEXT, 'x')).re, error: null, pattern: null, mode, dynamic, changing };
    if (substituted) {
        try { pattern = substituteParamsExtended(pattern, {}, mode === 2 ? sanitizeRegexMacro : undefined); } catch { /* keep the raw pattern */ }
    }
    return { ...compile(pattern), pattern, mode, dynamic, changing };
}
/** The changing pattern that a pattern string comes from: the one that is that string now, else (a {{random}}) one that can be it. */
function looseInfo(regexString, all) {
    const loose = displayPass ? all.filter(({ info }) => info.shows) : all;
    if (loose.length > 1) {
        const { substituteParamsExtended } = ctx();
        const now = loose.find(({ script }) => compileFind(script, substituteParamsExtended).pattern === regexString);
        if (now) return now.info;
    }
    return loose.find(({ shape }) => shape.test(regexString))?.info;
}
/** What a script replaces with, as a short key. */
const replaceSigOf = (s) => fnv1a(String(s.replaceString ?? '') + '\u0001' + listOf(s.trimStrings).join('\u0002'));

/** Whether a find pattern with name macros only compiles to another string now (another persona, group or name). */
function namedMoved(named) {
    if (!named.length) return false;
    const { substituteParamsExtended } = ctx();
    return named.some(({ raw, substitute, compiled }) => {
        try {
            return substituteParamsExtended(raw, {}, substitute === 2 ? sanitizeRegexMacro : undefined) !== compiled;
        } catch {
            return false;
        }
    });
}

function buildInfo(groups) {
    infoBuilds++;
    const { substituteParamsExtended } = ctx();
    const map = new Map(); // compiled pattern -> the info of the scripts that have it
    const strings = new Map(); // the pattern strings RegexProvider gets for them -> compiled pattern
    const named = []; // {raw, substitute, compiled} of the patterns with name macros, see namedMoved()
    const loose = []; // {script, shape, info} of the scripts whose pattern has a changing macro, see looseInfo()
    const counts = { total: 0, active: 0, noNeedle: 0, redos: 0, redosExp: 0, invalid: 0, types: {} };
    const invalid = []; // {id, name, type, error, pattern} of scripts whose pattern does not compile
    // which macros count as static (a persona description with a macro of another kind makes {{persona}} one of those)
    const macroState = String(macroEngine) + (staticMacro === STATIC_MACROS ? '' : '-persona');
    const versionParts = [macroState];
    const displayParts = [macroState]; // the parts that can change a display result: the ⑤ key's version
    const depthRules = []; // [min, max] of display scripts with depth limits, for the ⑤ key
    const display = []; // {info, placement, min, max} per display script, in order: what a ⑨/⑤ hit stands in for

    for (const { origin, list, runs } of groups) {
        if (!runs) continue;
        const tally = { total: list.length, active: 0 };
        counts.types[origin] = tally;
        counts.total += list.length;
        for (const s of list) {
            if (!s?.findRegex || s.disabled) continue;
            tally.active++;
            counts.active++;

            const name = s.scriptName || t`(no name)`;
            const { re, error, pattern, mode, dynamic, changing } = compileFind(s, substituteParamsExtended);
            if (dynamic && !changing) named.push({ raw: s.findRegex, substitute: mode, compiled: pattern });
            if (!re && !changing) { // SillyTavern silently does nothing for such a script: listed in the panel
                invalid.push({ id: s.id, name, type: origin, error, pattern });
                counts.invalid++;
                if (!dynamic) continue;
            }

            const replaceString = String(s.replaceString ?? '');
            const trims = listOf(s.trimStrings);
            // The depth limits getRegexedString() applies, for display scripts (what ⑤ stores).
            const min = !isNaN(s.minDepth) && s.minDepth !== null && s.minDepth >= -1 ? Number(s.minDepth) : -Infinity;
            const max = !isNaN(s.maxDepth) && s.maxDepth !== null && s.maxDepth >= 0 ? Number(s.maxDepth) : Infinity;
            // A pattern with macros is versioned by its raw form and how they go in, whether it compiles now or not: its
            // compiled form can change on every rebuild. (One with names only changes with them, and can become another
            // script's pattern: the wrappers are linked again.)
            const find = dynamic ? mode + s.findRegex : re.source + '\u0003' + re.flags;
            const part = [find, replaceString, trims.join('\u0002'), String(!!s.markdownOnly), String(!!s.promptOnly), String(min), String(max), String(s.placement)].join('\u0003');
            versionParts.push(dynamic && !changing ? part + '\u0003' + pattern : part);
            if (s.markdownOnly) {
                displayParts.push(part); // with "Alter Outgoing Prompt" ticked as well or not
                if (min > -Infinity || max < Infinity) depthRules.push([min, max]);
            }
            if (!re && !changing) continue;

            const key = re && keyOf(re);
            const twin = changing ? loose.find(d => d.info.raw === s.findRegex) : null;
            const prev = changing ? twin?.info : map.get(key);
            // a group reference is filled before the macros are: $<char> holds no <char>
            const replacement = replaceString.replace(MATCH_MACRO, '$0').replace(NAMED_REF, () => '$1');
            const pure = !changing && pureOf(replacement, trims);
            // semiPure: pure once the static macros are taken out (the output depends on the input and their values)
            const strippedTrims = trims.map(trim => String(trim).replace(staticMacro, ''));
            const semiPure = !changing && !pure && pureOf(replacement.replace(staticMacro, ''), strippedTrims);
            const info = {
                name,
                markdownOnly: !!s.markdownOnly, // every script with this pattern formats the display
                shows: !!s.markdownOnly, // one of them does
                saves: !s.markdownOnly && !s.promptOnly, // one of them changes the text SillyTavern saves
                pure,
                semiPure,
                assembles: (pure || semiPure) && assemblesOf(replacement, trims),
                // two renders of the same text can differ ({{random}}, {{getvar}}): ⑨ and ⑤ keep no message it matched
                volatile: !pure && !semiPure,
                changing, // so can two runs of the pattern: ⑨ and ⑤ keep no message it ran on
                macros: changingMacros([dynamic ? s.findRegex : '', replacement, ...trims]), // what makes it so, for the ↻ mark
                semiPureTrims: semiPure && strippedTrims.some((trim, k) => trim !== String(trims[k])), // a trim string holds a static macro
                replaceSig: replaceSigOf(s),
                sigs: new Map([...prev?.sigs ?? [], [s.id ?? name, replaceSigOf(s)]]), // of each script with this pattern, to notice an edit
                ids: s.id ? [s.id] : [], // for the row actions in the table; scripts without one cannot be told apart by it
                shared: !!prev, // several scripts have this pattern
                strayRef: false, // a reference past the last group: SillyTavern inserts the match's offset or the whole input
                statKey: dynamic ? '\u0004' + s.findRegex : key, // patterns with macros are counted under the raw pattern
                raw: dynamic ? s.findRegex : null,
            };
            if (prev) { // scripts sharing a pattern share one wrapper: keep only what holds for all of them
                info.name = prev.name + ', ' + info.name;
                info.ids = [...prev.ids, ...info.ids];
                info.markdownOnly &&= prev.markdownOnly;
                info.shows ||= prev.shows;
                info.saves ||= prev.saves;
                info.pure &&= prev.pure && prev.replaceSig === info.replaceSig;
                info.semiPure &&= prev.semiPure && prev.replaceSig === info.replaceSig;
                info.semiPureTrims &&= info.semiPure;
                info.assembles ||= prev.assembles;
                info.volatile ||= prev.volatile;
                info.macros = [...new Set([...prev.macros, ...info.macros])];
                info.statKey = prev.statKey;
                info.raw = prev.raw;
            }
            if (re) {
                const { needle, redos, lineLocal } = analysisOf(re);
                if (!needle.needles) counts.noNeedle++;
                if (redos.severity) {
                    counts.redos++;
                    if (redos.severity === 'exp') counts.redosExp++;
                }
                const fastKey = key + '\u0001' + info.replaceSig;
                const tpl = cached(templateCache, fastKey, () => buildTemplate(replaceString, re));
                info.refs = [...prev?.refs ?? [], ...tpl.refs]; // for the lint
                info.strayRef = info.refs.some(r => r.stray);
                info.find = !prev || prev.find === s.findRegex ? s.findRegex : null; // null: written differently by the scripts sharing it
                info.source = re.source;
                info.flags = re.flags;
                // ⑥ needs text the macro engine leaves as it is: an escaped brace in the replacement or a trim string is not
                const fastable = tpl.template !== null && trims.every(trim => typeof trim === 'string') && ![replaceString, ...trims].some(text => ESCAPED_BRACE.test(String(text)));
                // what a match becomes with each script that has the pattern, to see whether its groups complete a macro: null where that cannot be told
                const known = tpl.template !== null && trims.every(trim => typeof trim === 'string' && !MACRO.test(trim) && !ESCAPED_BRACE.test(trim));
                info.checks = known && (!prev || prev.checks) ? [...prev?.checks ?? [], fastOf(fastKey, tpl.template, replaceString, trims, tpl.named)] : null;
                info.fast = info.pure && fastable ? fastOf(fastKey, tpl.template, replaceString, trims, tpl.named) : null;
                // ⑥ with static macros: the template is finished per value set (staticFastFor)
                info.fastStatic = info.semiPure && fastable ? {
                    key: fastKey, template: tpl.template, replaceString, trims, named: tpl.named,
                    level: info.semiPureTrims ? 2 : 1, byKey: new Map(),
                } : null;
                // ④ incremental: no match of this pattern crosses a line and a line's result holds for the whole stream (one
                // replacement for every script sharing the pattern, no macro but the static ones): new lines are formatted alone
                info.lineLocal = (info.pure || info.semiPure) && !info.strayRef && needle.minLen > 0 && lineLocal;
            }
            if (changing) {
                if (twin) twin.info = info;
                else loose.push({ script: s, shape: shapeOf(s.findRegex), info });
                continue;
            }
            map.set(key, info);
            strings.set(pattern, key);
            if (s.markdownOnly) display.push({ info, placement: listOf(s.placement), min, max });
        }
    }
    // The wrapper of a pattern string cannot tell whose run it makes. Where another script can come with the same string (one
    // with a changing macro, or one that is not allowed to run and that /regex runs) with another replacement, nothing is
    // kept or templated for it; and where that one formats the display, no pass through the wrapper is stored.
    const unkept = { pure: false, semiPure: false, semiPureTrims: false, fast: null, fastStatic: null, lineLocal: false };
    const others = [...loose];
    for (const s of groups.flatMap(({ list, runs }) => (runs ? [] : list))) {
        if (!s?.findRegex || s.disabled) continue;
        const { pattern, changing } = compileFind(s, substituteParamsExtended, false);
        if (changing) { // (one with no text of its own could be any pattern: the chance that it is one of these is not worth their caches)
            if (/[^/^$|()?:*+.\s]/.test(s.findRegex.replace(MACRO_TEXT, '').replace(/\/[a-z]*$/, ''))) others.push({ shape: shapeOf(s.findRegex), info: null });
            continue;
        }
        const info = map.get(strings.get(pattern));
        if (!info || info.replaceSig === replaceSigOf(s)) continue;
        Object.assign(info, unkept);
        versionParts.push(pattern);
    }
    for (const [string, key] of strings) {
        const info = map.get(key);
        for (const other of others) {
            if (!other.shape.test(string)) continue;
            const seen = !!other.info?.shows;
            Object.assign(info, unkept, { volatile: info.volatile || seen, changing: info.changing || seen });
            versionParts.push(string);
        }
    }
    const version = fnv1a(versionParts.join('\u0003'));
    if (version !== infoCache?.version) { // other scripts or another order: other literals, other conflicts
        clearLitCache();
        conflicts.clear();
        conflictsRev++;
    }
    // a rename changes no version, so no wrapper is linked again: the stats take the scripts' names here
    const infos = [...map.values(), ...loose.map(d => d.info)];
    for (const info of infos) {
        const stat = stats.get(info.statKey);
        if (stat) linkStat(stat, info);
    }
    // a later script sharing a pattern takes over its wrapper's info: the display entries follow
    for (const d of display) d.info = map.get(keyOf(d.info)) ?? d.info;
    const off = new Set(groups.flatMap(g => g.list).filter(s => s?.disabled && s.id).map(s => s.id)); // a row of one of these offers to turn it back on
    return { map, strings, named, loose, off, invalid, counts, depthRules, display, version, displayVersion: fnv1a(displayParts.join('\u0003')), snapshot: snapshotOf(groups), names: named.length ? [st.name1, st.name2] : null, live: new Map(infos.map(info => [info.statKey, info])) };
}

// ---- Instrumented RegExp ----

// Regex calls come in bursts; the burst that ends at CHAT_CHANGED is the chat's first render (the load hint's length
// where display passes are not timed).
const BURST_GAP_MS = 1000;
let burstStart = 0;
let lastCall = -Infinity;
const SPIKE_MS = 50; // a run slower than this is flagged, with a sample of its input
const SPIKE_HEAD = 80; // characters of the input kept in the sample
const SPIKE_KEEP = 20; // spikes kept per script
let passMessageId = null; // the message a display pass formats (null outside one)
const SAMPLE_AFTER = 1000; // ① with profilerSampling, a script past this many runs is timed on 1 run in SAMPLE_EVERY
const SAMPLE_EVERY = 8;
let statsDirty = false; // the stats changed since the last refresh tick, which hands it to the panel and the chips
let panelDirty = false; // the panel has changes it has not drawn (it was off screen)
let tripSeq = 0; // ⑧ ⑪ ids for the Undo controls

/** ⑧ ⑪ Turns a script off (⑧: for the session) and says why, with Undo and Open script in the toast. */
function trip(stat, why) {
    stat.tripped = true;
    statsDirty = true;
    const control = (cls, text) => ` <span class="${cls} interactable" role="button" tabindex="0" data-trip="${stat.tripId}">${esc(text)}</span>`;
    toastr.warning(esc(why)
        + control('rpk-undo', t`Undo`) + (stat.ids.length ? control('rpk-open', t`Open script`) : ''), 'Regex Perf Kit', { timeOut: 0, extendedTimeOut: 0, escapeHtml: false, closeButton: true });
}
function untrip(stat) {
    if (stat.froze) freezeWorker?.postMessage({ forget: stat.key });
    stat.tripped = false;
    stat.froze = null;
    stat.slowRuns = 0;
    statsDirty = true;
}
/** The Undo / Open script controls of the breaker's toasts and badges. */
function onTripControl(e) {
    const el = e.target.closest?.('.rpk-undo, .rpk-open');
    if (!el) return;
    const stat = [...stats.values()].find(s => String(s.tripId) === el.dataset.trip);
    if (!stat) return;
    if (el.classList.contains('rpk-undo')) {
        untrip(stat);
        printChat();
    } else {
        openScript(stat);
    }
    renderPanel();
}
const stats = new Map(); // pattern key -> counters, see getStat()
let statsSince = Date.now();
const persistStats = { hits: 0, stores: 0 };
let bypass = false; // this pass shows a text ⑤ stored while ⑨ was off: its display scripts are skipped (stored HTML runs none, see serveHtml())
let bypassOld = false; // that text was stored before the stats began
let skipStat = null; // the pattern a per-row measurement renders the chat without
// The previous call: when a call's input is the previous call's output, the two scripts are neighbours in one pass
// (to spot an earlier script removing what a later one looks for).
let prevStat = null;
let prevIn = null;
let prevOut = null;
const conflicts = new Map(); // "earlierSrc\0laterSrc" -> {earlier, later, count, confirmed, sample}
let conflictsRev = 0; // bumped when an entry is added or the map is refilled (see conflictsOf())
let passRest = false; // ④ this pass rests the display scripts (every script of a display pass is one)
let streamApply = false; // a ④ compromise pass that does run the display scripts
let streamSkippedMsg = null; // ④ the message last shown raw, in part or as a whole, while streaming, until its final render
let displayPass = false; // a message is being formatted for display
// ① The last reply's regex work outside display passes: its prompt (every message through the prompt scripts, world
// info) and the message saved at its end, from GENERATION_AFTER_COMMANDS on. ms and runs are the timed runs scaled as the
// stats are; avoided counts ②'s skips and ③'s reuses; byStat: script -> ms.
const newPrep = () => ({ ms: 0, runs: 0, avoided: 0, byStat: new Map() });
let genPrep = newPrep();
// ① Its updates on screen while it streamed: how many, the time formatting them took, the longest, the last one, and when the
// first and the last began. SillyTavern formats the reasoning, then the text; part: what the update under way has taken so far.
const newLive = () => ({ updates: 0, ms: 0, maxMs: 0, lastMs: 0, part: 0, from: 0, last: 0 });
let genLive = newLive();
function noteUpdate(what, start, end) {
    const live = genLive;
    const close = () => {
        live.updates++;
        live.ms += live.part;
        live.maxMs = Math.max(live.maxMs, live.part);
        live.lastMs = live.part;
        live.part = 0;
    };
    if (what === 'reasoning' && live.part) close(); // the update before had no text yet
    live.from ||= start;
    if (!live.part) live.last = start;
    live.part += end - start;
    if (what === 'text') close();
}
let prepping = false; // a reply is under way, not a quiet request of an extension (a summary, an expression)
let passVolatile = false; // a volatile script matched in this pass
let passBlockers = null; // the stats of the scripts that made it so with macros of their own (null: none)
/** A run whose result can be another one the next time: ⑨ and ⑤ keep nothing of this display pass. changes: by macros of the script itself. */
function blockPass({ stat, changes }) {
    passVolatile = true;
    if (changes) (passBlockers ??= new Set()).add(stat);
}
/** A pass ⑨ or ⑤ was about to store came out volatile by the macros of these scripts: counted, also on each of them (the ↻ mark). */
function noteUnstored(blockers) {
    if (!blockers) return; // a macro in the text itself, or a script that ⑦, ⑧ or ⑪ kept from running
    pipe.unstored++;
    for (const stat of blockers) stat.unstored++;
    statsDirty = true;
}

// ③ for static-macro scripts: what {{user}} {{char}} {{persona}} {{group}} resolve to in this display pass (null
// outside one), for a replacement and, with the message author as {{char}}, for a trim string.
let passChName = null; // the message author of the display pass (null outside one)
let passStatic = null;
let passStaticTrim = null;
let staticChName = null; // the author the trim-string values were resolved for
const staticByFp = new Map(); // fingerprint -> values: alternating authors both stay resolved
const memberAt = new Map(); // avatar -> its place among SillyTavern's characters, checked on every use
/** The current name of a group member, without going through every character for each message. */
function memberName(characters, avatar) {
    let i = memberAt.get(avatar);
    if (characters?.[i]?.avatar !== avatar) setCapped(memberAt, avatar, i = characters?.findIndex?.(c => c?.avatar === avatar), 1000);
    return characters?.[i]?.name ?? avatar;
}
/** The key for a static-macro script in this pass (level 2: a trim string holds one), resolved on first use. */
function staticKeyFor(level, context) {
    if (passStatic === null) setPassStatic(passChName, context);
    return level === 2 ? passStaticTrim : passStatic;
}
function setPassStatic(chName, context = ctx()) {
    [passStatic, passStaticTrim] = staticValuesOf(chName, context);
    staticChName = chName; // only once the values are known (should substituteParams() throw, the next pass tries again)
}
/** [the values of a replacement's static macros, the same with chName as a trim string's {{char}}], as hashes. */
function staticValuesOf(chName, context) {
    const { name1, name2, groupId, groups, characters, substituteParams } = context;
    const group = groupId ? groups?.find?.(g => g.id === groupId) : null;
    // {{group}} resolves to the members' names, so a renamed member changes the values
    const memberNames = group?.members?.map(avatar => memberName(characters, avatar)).join();
    const fp = [name1, name2, chName, groupId, group?.members?.join(), memberNames, group?.disabled_members?.join(), powerUserSettings?.persona_description, powerUserSettings?.collapse_newlines, macroEngine].join('\u0000');
    let vals = staticByFp.get(fp);
    if (!vals) {
        const base = substituteParams('{{user}}\u0000{{char}}\u0000{{group}}' + (staticMacro === STATIC_MACROS ? '\u0000{{persona}}' : ''));
        vals = [fnv1a(base), fnv1a(base + '\u0000' + substituteParams('{{char}}', { name2Override: chName }))];
        setCapped(staticByFp, fp, vals, 32);
    }
    return vals;
}
// Outside a display pass (a prompt being built, a message being saved, world info) SillyTavern resolves a replacement's
// static macros the same way, with no message author. The values are read once per synchronous stretch: a whole prompt
// is built in one. A trim string's {{char}} can be a /sendas name there, which runs cannot see: level 1 only.
let outsideStatic = null;
function outsideStaticKey() {
    if (outsideStatic === null) {
        outsideStatic = staticValuesOf(undefined, ctx())[0];
        queueMicrotask(() => { outsideStatic = null; });
    }
    return outsideStatic;
}
/** The ③/⑥ key of a static-macro script's values for this run, null where they cannot be known. */
const staticKeyOfRun = (level) => (passChName !== null ? staticKeyFor(level) : level === 1 ? outsideStaticKey() : null);
/**
 * ⑥ for a static-macro script: the template with the static macros replaced by this pass's values (a trim string's
 * {{char}} is the message author, as filterString() resolves it), built once per value set and verified like any fast
 * path. null where the values cannot be known (staticKeyOfRun).
 */
function staticFastFor(meta) {
    const fs = meta.fastStatic;
    if (!fs || !cfg.fastPathStatic) return null;
    const key = staticKeyOfRun(fs.level);
    if (key === null) return null;
    let f = fs.byKey.get(key);
    if (f === undefined && fastPathOff.has(fs.key + '\u0001' + key)) f = null; // disagreed once this session
    if (f === undefined) {
        const { substituteParams } = ctx();
        const value = (m) => String(substituteParams(m) ?? '');
        const trimValue = (m) => String(substituteParams(m, { name2Override: staticChName }) ?? '');
        const macros = new RegExp(NAMED_REF.source + '|' + staticMacro.source, 'gi'); // $<char> is a group reference
        const fill = (text, by) => text.replace(macros, m => (m.startsWith('$') ? m : by(m)));
        if (fs.trims.length && fs.replaceString.replace(NAMED_REF, '').match(staticMacro)?.some(m => value(m).includes('$'))) {
            f = null; // with trim strings the groups are filled in after the values: a $ there would be read as a reference
        } else {
            // a $ in a value is text, not a group reference
            const template = fill(fs.template, m => value(m).replace(/\$/g, '$$$$'));
            const replacement = fill(fs.replaceString, value);
            const trims = fs.trims.map(trim => String(trim).replace(staticMacro, trimValue));
            f = fastOf(fs.key + '\u0001' + key, template, replacement, trims, fs.named);
            f.staticKey = key;
        }
        setCapped(fs.byKey, key, f, 8);
    }
    return f;
}

// ③ Memo: memoPrefix -> Map(key -> entry). The key is the input itself (no key built per call; V8 caches string
// hashes) or, with memoHashKeys, its 64-bit hash and length (half the memory, at the cost of hashing every input).
// memoLru orders all entries, least recently used first; memoBytes estimates their size (2 bytes per UTF-16 unit).
const memo = new Map();
const memoLru = new Set();
let memoBytes = 0;
const clearMemo = () => {
    memo.clear();
    memoLru.clear();
    memoBytes = 0;
};

/** Evicts least recently used entries until the memo fits both its entry and its memory limit. */
function trimMemo() {
    const maxBytes = cfg.memoMaxMB * MB;
    while (memoLru.size && (memoLru.size > cfg.memoMaxEntries || memoBytes > maxBytes)) dropMemo(memoLru.values().next().value);
}
/** Takes an entry out of the memo, unless it is gone already. */
function dropMemo(entry) {
    if (!memoLru.delete(entry)) return;
    entry.bucket.delete(entry.key);
    if (!entry.bucket.size) memo.delete(entry.prefix); // a volatile find pattern compiles to a new bucket on every run: empty ones do not pile up
    memoBytes -= entry.size;
}

function getStat(key, re) {
    let stat = stats.get(key);
    if (!stat) {
        stat = {
            key,
            native: null, // the pattern as it last ran, set with the wrapper's meta
            name: t`(unknown)`,
            src: '/' + re.source + '/' + re.flags,
            calls: 0, totalMs: 0, maxMs: 0, replMs: 0, matched: 0, changed: 0,
            firstRuns: 0, firstMs: 0, firstReplMs: 0, // the part of calls, totalMs and replMs of its first FIRST_RUNS timed runs, see runCost()
            skipped: 0, hits: 0, streamSkipped: 0, fast: 0,
            boosted: 0, // ⑩ runs in the faster way
            safe: false, // ⑩ the pattern's risk is gone in its equivalent form
            bypass: 0, // runs skipped while a stored result was shown (⑤ or ⑨)
            htmlBypass: 0, // the part of them ⑨ served from memory
            incremental: 0, // ④ runs on the new lines only
            seen: 0, // every executed run, sampled or not
            seenMatched: 0, // runs known to have matched (changed the text, or seen matching), sampled or not, and ③'s reuses of them
            unstored: 0, // display passes ⑨ and ⑤ could not store because a macro of this script can change (the ↻ mark)
            unseen: 0, // runs skipped for a result stored before the stats began: whether the script matched there is not known
            spike: null, // {ms, len, head, messageId, chat, of}: the newest run over SPIKE_MS (chat: ⑤'s key of the open one, of: messageMark())
            spikes: [], // the SPIKE_KEEP newest such runs, newest first
            moreMatches: 0, // runs without g that would have matched again (lint "missing g")
            gProbes: 0, // runs searched for a second match (lint "missing g"), at most G_PROBES
            needle: null, redos: NO_REDOS, calm: false, // set with the wrapper's meta (calm: see analyse())
            probe: false, watchFrom: Infinity, // see PROBE_WAYS (set with the wrapper's meta)
            saves: false, // a script with this pattern changes the text SillyTavern saves (neither box ticked)
            fused: 0, // ⑦ inputs skipped
            broken: 0, // ⑧ runs skipped since the breaker tripped
            slowRuns: 0, // ⑧ runs over breakerMs
            tripped: false,
            froze: null, // ⑪ {len, messageId, told}: the run that froze the page, the script is off for it
            tripId: ++tripSeq,
            ids: [], // scripts with this pattern
            sigs: new Map(), // what each of these scripts replaces with, as last seen: an edit starts the figures afresh
        };
        stats.set(key, stat);
    }
    return stat;
}

// A regex that matches leaves its text in RegExp.$_, so a mark put there before a run tells afterwards whether the pattern
// matched, without running it a second time.
const NO_MATCH = '\u0000rpk';
const LAST_MATCH_MARK = /^/;
const FIRST_RUNS = 3; // a script's first runs compile its pattern (V8 does it twice) and check ⑥: they say nothing of the later ones
const GOLDEN = (Math.sqrt(5) - 1) / 2; // ① which runs are timed: n × this, mod 1, spreads evenly without a period
const MORE_MATCHES = 3; // runs that make the lint's "missing g" certain
const G_PROBES = 16; // matched runs of a script searched for a second match: the search is work SillyTavern does not do

// How far the current replace got, for its fail-safe (saved and restored around each call: a replacer can run scripts
// of its own): 0 this extension's code before the replace, 1 SillyTavern's replacer can be running, 2 the output exists.
let replacePhase = 0;
let replaceOut = null;
let runWatched = false; // ⑪'s worker was told of the current run

class PerfRegExp extends RegExp {
    constructor(source, flags) {
        super(source, flags);
        this._meta = null; // set by RegexProvider.get() per script-info version
        this._version = null;
        // V8 takes its fast replace path on plain RegExps only: matching runs on an unsubclassed twin.
        this._native = new RegExp(source, flags);
        this._all = null; // the pattern with g, for the lint's "missing g"
    }

    [Symbol.replace](str, replacer) {
        const meta = this._meta;
        if (!meta) return super[Symbol.replace](str, replacer); // a copy made with this constructor: a plain RegExp
        if (inert) return this.plain(str, replacer);
        const outerPhase = replacePhase;
        const outerOut = replaceOut;
        const outerWatched = runWatched;
        replacePhase = 0;
        runWatched = false;
        try {
            return streamApply && str.endsWith(LINES_END) ? this.runLines(meta, str, replacer) : this.run(meta, str, replacer);
        } catch (e) {
            if (replacePhase === 1) throw e; // from SillyTavern's replacer: thrown as it is without this extension
            fault(t`A regex run`, e);
            if (displayPass) passVolatile = true; // ⑨ and ⑤ keep nothing of this pass
            return replacePhase === 2 ? replaceOut : this.plain(str, replacer); // nothing of SillyTavern's ran yet
        } finally {
            if (runWatched) freezeWorker?.postMessage({}); // it came back
            runWatched = outerWatched;
            replacePhase = outerPhase;
            replaceOut = outerOut;
        }
    }

    /** SillyTavern's replace on the unsubclassed twin, leaving lastIndex as it would. */
    plain(str, replacer) {
        const native = this._native;
        native.lastIndex = 0;
        const out = native[Symbol.replace](str, replacer);
        this.lastIndex = native.lastIndex;
        return out;
    }

    /** ④ compromise: the finished lines, with the mark at their end. It is no text of theirs: a script that takes it for some (it wraps each line, say) runs without it. */
    runLines(meta, str, replacer) {
        if (!meta.lineLocal) {
            const out = this.run(meta, str, replacer);
            if (out.endsWith(LINES_END)) return out;
            replacePhase = 0;
        }
        return this.run(meta, str.slice(0, -1), replacer) + LINES_END;
    }

    /** The instrumented replace: ① to ⑧ (see [Symbol.replace] for what happens when it throws). */
    run(meta, str, replacer) {
        const { stat, markdownOnly, test, memoPrefix, memoStatic } = meta;

        if (stat === skipStat) return str;
        if (bypass && displayPass) {
            stat.bypass++;
            if (bypassOld) stat.unseen++;
            statsDirty = true;
            return str;
        }
        if (stat.tripped && (cfg.breaker || stat.froze)) { // ⑧ (off, as in a measurement's features-off pass: nothing is skipped), ⑪
            stat.broken++;
            if (stat.froze) tellFrozen(stat);
            passVolatile = true; // a pass with a skipped script is not the message's result
            return unchanged(stat, str);
        }
        const boost = cfg.boost;
        if (cfg.fuse && stat.redos.severity && !(boost && stat.safe) && str.length > cfg.fuseLen) { // ⑦
            stat.fused++;
            passVolatile = true;
            return unchanged(stat, str);
        }
        // ④ the streamed message only
        if (passRest || (!hooksAvailable && cfg.streamingSkip && markdownOnly && isStreamed(str))) {
            stat.streamSkipped++;
            return unchanged(stat, str);
        }
        if (displayPass && meta.changing) blockPass(meta); // another render may compile another pattern
        // ④ incremental: a line-local script that formatted a prefix of this stream up to a line break runs on the
        // lines after it only and reuses the rest of its output (not with macro syntax in the text: it may be evaluated).
        const incremental = streamApply && cfg.streamingIncremental && meta.lineLocal && !hasMacro(str);
        // displayed messages re-render: their literal answers are kept (a stream's prefixes do not come back, here and in ③)
        const keep = (markdownOnly || displayPass) && !streamApply;
        const prep = prepping && !displayPass && (hooksAvailable || !markdownOnly) && !liveStream() ? genPrep : null; // not a streamed reply's updates: they are cleaned up as they grow
        // A measurement's features-off pass keeps ② (and ⑩, below) where a run could take long: on a text ② keeps the pattern
        // from, it froze the page the measurement was asked on.
        const prefilter = cfg.prefilter || (measurePass && settings.prefilter && str.length >= Math.min(stat.watchFrom, { exp: 0, poly: 1000 }[stat.redos.severity] ?? Infinity));
        if (prefilter && test && !test(str, keep)) {
            stat.skipped++;
            if (prep) prep.avoided++;
            if (prevOut === str && prevIn !== str && prevStat !== stat) noteConflict(prevStat, stat, prevIn, keep);
            if (incremental) meta.inc.set(streamKey, { in: str, out: str });
            return unchanged(stat, str);
        }
        let inc = null; // the prefix already formatted, when the new text continues it after a line break
        let incIn = str; // what the regex really runs on
        if (incremental) {
            const prev = meta.inc.get(streamKey); // the reasoning and the body keep prefixes of their own
            if (prev && str.length > prev.in.length && prev.in.endsWith('\n') && str.startsWith(prev.in)) {
                inc = prev;
                incIn = str.slice(prev.in.length);
            }
        }

        let memoKey = null; // ③ null: the result is not kept
        // A static-macro script is keyed by their values (a trim string's only inside a display pass).
        const staticKey = memoStatic === 0 ? '' : cfg.memoStatic ? staticKeyOfRun(memoStatic) : null;
        if (!streamApply && cfg.memo && memoPrefix && staticKey !== null && str.length <= cfg.memoMaxLen
            && (!hasMacro(str) || (cfg.memoPostHoc && typeof replacer === 'function'))) {
            memoKey = cfg.memoHashKeys ? hash64(str) + ':' + str.length : str;
            if (staticKey) memoKey = staticKey + '\u0000' + memoKey;
            const hit = memo.get(memoPrefix)?.get(memoKey);
            if (hit) {
                memoLru.delete(hit); // most recently used
                memoLru.add(hit);
                stat.hits++;
                if (prep) prep.avoided++;
                if (hit.matched) stat.seenMatched++;
                return done(stat, str, hit.same ? str : hit.out);
            }
        }

        // ⑩; its rewrite of a pattern whose exponential risk it removes stays in a measurement's features-off pass, or that
        // pattern froze the page the measurement was asked on
        const eased = boost || (measurePass && stat.safe && settings.boost) ? meta.eased : null;
        const native = eased ?? this._native;
        native.lastIndex = 0;
        // ① sampling: 1 run in SAMPLE_EVERY past SAMPLE_AFTER runs, 1 in LIGHT_EVERY when adaptive; each timed run
        // counts for all of them. The runs timed follow the golden ratio, not every nth run: a script that alternates
        // between two kinds of input (a reply's reasoning and its body) gets both timed. Adaptive: display runs only, as its
        // 2% is of the display renders, and past a script's first LIGHT_EVERY runs, or a new one would show no run at all.
        stat.seen++;
        const every = cfg.adaptive && adaptiveLight && displayPass && stat.seen > LIGHT_EVERY ? LIGHT_EVERY : cfg.profilerSampling && stat.seen > SAMPLE_AFTER ? SAMPLE_EVERY : 0;
        const profile = cfg.profiler && (!every || (stat.seen * GOLDEN) % 1 < 1 / every);
        const weight = every || 1;
        const timeRepl = profile && cfg.timeReplacer;
        // ⑪ a run that may never come back is told to the worker before it starts
        if (freezeWorker && ((stat.redos.severity && !(eased && stat.safe)) || stat.maxMs > SPIKE_MS || incIn.length >= stat.watchFrom)) {
            runWatched = true;
            freezeWorker.postMessage({ run: { key: stat.key, src: stat.src, name: stat.name, ids: stat.ids, len: incIn.length, messageId: passMessageId } });
        }
        const t0 = profile || cfg.breaker ? performance.now() : 0; // ⑩'s search below is part of the run
        const lastStart = boost && meta.lastStart && incIn.length > BOOST_TAIL ? meta.lastStart(incIn) : Infinity;
        const early = incIn.length - lastStart > BOOST_TAIL;
        /** The replace itself; by: a callback or ⑥'s template. */
        const replace = (by) => (early ? replaceUntil(native, incIn, by, lastStart) : native[Symbol.replace](incIn, by));
        let replMs = 0;
        let matched = false; // the pattern matched (even if the text came out the same)
        let fn = replacer;
        let out;
        let fastRun = false;
        // Macro syntax in a match is evaluated by SillyTavern: ③ keeps no such result, and ⑨ and ⑤ no pass with another
        // macro than the static ones (their values are in the key).
        const stores = displayPass && (cfg.htmlMemo || cfg.persist);
        const watchMacros = typeof replacer === 'function' && hasMacro(str) && (memoKey !== null || stores);
        let macroSeen = 0; // see macrosIn()
        // ⑥ Without macro syntax in the input, SillyTavern's per-match callback amounts to a template V8 applies without
        // a JS call per match; should group text assemble macro syntax anyway, the callback runs instead. With ⑥ off,
        // the template still checks each match of a script whose groups can assemble it, before ③ keeps the output. A text
        // with escaped braces is left to the callback too: SillyTavern unescapes the ones in a match.
        const tpl = typeof replacer === 'function' && !hasMacro(str) && (cfg.fastPath || (meta.assembles && (memoKey !== null || stores))) ? meta.fast ?? staticFastFor(meta) : null;
        if (meta.assembles && !tpl) memoKey = null; // nothing to check the matches with: not kept
        const checks = meta.assembles && !tpl && stores && typeof replacer === 'function' ? meta.checks : null; // for ⑨ and ⑤
        const fast = cfg.fastPath && tpl && !hasEscapedBrace(str) ? tpl : null;
        let fastAlive = !!fast;
        if (profile) LAST_MATCH_MARK.test(NO_MATCH); // after the checks above, which run regexes of their own
        if (fast && fast.verify <= 0) {
            out = replace(fast.template ?? fast.replacer);
            if (out !== str && (MACRO.test(out) || ESCAPED_BRACE.test(out))) {
                out = undefined;
                native.lastIndex = 0;
            } else {
                fastRun = true;
            }
        }
        if (!fastRun) {
            // The replacer is timed apart from the matching. On a fast-path script's first runs each match's template
            // result is compared with the callback's: one difference turns ⑥ off for the script.
            let checked = false;
            if (typeof replacer === 'function' && (profile || tpl || watchMacros || checks || (displayPass && meta.volatile))) {
                fn = function () {
                    matched = true;
                    const t1 = timeRepl ? performance.now() : 0;
                    const r = replacer.apply(this, arguments);
                    if (timeRepl) replMs += performance.now() - t1;
                    if (watchMacros && macroSeen < 2) macroSeen = meta.strayRef ? 2 : Math.max(macroSeen, macrosIn(arguments));
                    if (checks && macroSeen < 2 && checks.some(check => MACRO.test(resultOf(check, arguments).replace(staticMacro, '')))) macroSeen = 2;
                    if (fastAlive || (tpl && meta.assembles && !macroSeen)) {
                        const mine = resultOf(tpl, arguments);
                        if (MACRO.test(mine)) { // the fast path would fall back here; SillyTavern substituted the macro
                            macroSeen = 2;
                            return r;
                        }
                        if (!fastAlive || ESCAPED_BRACE.test(mine)) return r; // here too
                        checked = true;
                        if (mine !== r) {
                            fastAlive = false;
                            fastPathOff.add(fast.key);
                            if (fast.staticKey !== undefined) meta.fastStatic?.byKey.set(fast.staticKey, null);
                            else meta.fast = null;
                            console.warn(`[RegexPerf] fast path disagreed with SillyTavern for "${stat.name}": back to the callback for this script`, { match: String(arguments[0]).slice(0, 200), expected: r.slice(0, 200), got: mine.slice(0, 200) });
                        }
                    }
                    return r;
                };
            }
            replacePhase = 1; // SillyTavern's replacer runs in this replace: an error from here on is its own
            out = typeof fn === 'function' ? replace(fn) : native[Symbol.replace](incIn, fn);
            if (checked && fastAlive) fast.verify--;
        }
        let checkMs = 0; // ④'s comparison with a full run: this extension's work, left out of the script's time
        if (inc) {
            out = inc.out + out;
            if (meta.incVerify > 0) {
                const tc = t0 ? performance.now() : 0;
                const whole = native[Symbol.replace](str, fastRun ? fast.template ?? fast.replacer : replacer);
                if (t0) checkMs = performance.now() - tc;
                if (whole !== out) {
                    incOff.add(keyOf(this));
                    meta.lineLocal = false;
                    console.warn(`[RegexPerf] incremental formatting disagreed with a full run for "${stat.name}": off for this script`, { pattern: stat.src, expected: whole.slice(-200), got: out.slice(-200) });
                    out = whole;
                } else {
                    meta.incVerify--;
                }
            }
        }
        replacePhase = 2;
        replaceOut = out;
        if (incremental) meta.inc.set(streamKey, { in: str, out });
        const dt = t0 ? performance.now() - t0 - checkMs : 0;
        if (cfg.breaker && !measurePass && dt > cfg.breakerMs && ++stat.slowRuns >= cfg.breakerCount) { // ⑧
            trip(stat, t`"${stat.name}" was turned off for this session: ${stat.slowRuns} runs took over ${cfg.breakerMs} ms.`);
        }
        if (profile) {
            if (t0 - lastCall > BURST_GAP_MS) burstStart = t0;
            lastCall = t0 + dt;
            if (stat.calls < FIRST_RUNS) {
                stat.firstRuns += weight;
                stat.firstMs += dt * weight;
                stat.firstReplMs += replMs * weight;
            }
            stat.calls += weight;
            stat.totalMs += dt * weight;
            stat.replMs += replMs * weight;
            if (fastRun) stat.fast += weight;
            if (eased || early) stat.boosted += weight;
            if (inc) stat.incremental += weight;
            if (dt > stat.maxMs) stat.maxMs = dt;
            if (prep) {
                prep.runs += weight;
                prep.ms += dt * weight;
                prep.byStat.set(stat, (prep.byStat.get(stat) ?? 0) + dt * weight);
            }
            if (dt > SPIKE_MS) {
                stat.spike = { ms: dt, len: incIn.length, head: incIn.slice(0, SPIKE_HEAD), messageId: passMessageId, chat: persistChatKeyNow(), of: messageMark(st.chat?.[passMessageId]) };
                stat.spikes.unshift(stat.spike);
                if (stat.spikes.length > SPIKE_KEEP) stat.spikes.length = SPIKE_KEEP;
            }
            if (out !== str) stat.changed += weight;
            matched ||= out !== str || RegExp.$_ !== NO_MATCH;
            if (matched) stat.matched += weight;
            // lint "missing g": SillyTavern looks for the first match only, so the search past it is this extension's own
            // work. Short inputs, patterns cheap to search (probe) in their ⑩ form, G_PROBES runs a script at most.
            if (matched && !native.global && meta.probe && stat.moreMatches < MORE_MATCHES && stat.gProbes < G_PROBES && str.length <= CONFLICT_TEST_MAX) {
                stat.gProbes++;
                const probe = meta.eased ?? this._native;
                probe.lastIndex = 0;
                const m = probe.exec(str);
                if (m?.[0]) { // a pattern that takes no text, (?=[^_]) or $, marks the one place to insert at
                    const all = this._all ??= new RegExp(probe.source, probe.flags + 'g');
                    all.lastIndex = m.index + m[0].length;
                    if (all.exec(str)?.[0]) stat.moreMatches++;
                }
            }
        }
        if (matched || out !== str) stat.seenMatched++; // on unsampled runs too: ∅ is a verdict, not an estimate
        // a volatile script that matched, or a match with such a macro: ⑨ and ⑤ store nothing for this pass
        if (displayPass) {
            const hit = matched || out !== str || typeof replacer !== 'function';
            if (meta.volatile && hit) blockPass(meta);
            else if (macroSeen === 2 || (meta.assembles && !tpl && !checks && hit)) passVolatile = true; // the matched text's own macro: no script's doing
        }
        this.lastIndex = native.lastIndex; // leave this regex as a native replace would

        if (memoKey !== null && !macroSeen) {
            // an unchanged output is a marker, so it is not counted twice
            const same = out === str;
            const size = (memoKey.length + (same ? 0 : out.length)) * 2;
            if (size <= cfg.memoMaxMB * MB) { // a larger entry would flush the memo
                let bucket = memo.get(memoPrefix);
                if (!bucket) memo.set(memoPrefix, bucket = new Map());
                const entry = { bucket, prefix: memoPrefix, key: memoKey, out: same ? null : out, same, matched: matched || !same, size };
                bucket.set(memoKey, entry);
                memoLru.add(entry);
                memoBytes += size;
                // a text that goes on from the last one kept is a reply being written: its shorter state does not come back
                if (meta.kept && str.length > meta.kept.str.length && str.startsWith(meta.kept.str)) dropMemo(meta.kept.entry);
                meta.kept = { str, entry };
                trimMemo();
            }
        }
        return done(stat, str, out);
    }
}

/** Records a call's input and output for the order-conflict check (see prevStat) and returns the output. */
function done(stat, str, out) {
    statsDirty = true;
    if (!hooksAvailable && out !== str) followStreamed(str, out);
    if (out === str && prevOut === str) return out; // the script that made this text stays the one to name
    prevStat = stat;
    prevIn = str;
    prevOut = out;
    return out;
}
const unchanged = (stat, str) => done(stat, str, str);

const CONFLICT_TEST_MAX = 4000; // inputs up to this long are run to confirm a match

/**
 * The later script was skipped on the earlier one's output although its needle was in the earlier one's input: the
 * earlier script removed it (confirmed by runs on short inputs). Not a conflict where the earlier one matched that text
 * as a whole: a card formatted first, stray tags cleaned up after it. saved: the earlier one changes the text SillyTavern
 * saves, the later one what is shown or sent, so the order they are listed in makes no difference.
 */
function noteConflict(earlier, later, input, keep) {
    const seen = [litIn, litSeen]; // the current input stays the ② fast path
    try {
        if (!later.needle.test(input, keep)) return;
        // SillyTavern never runs the later pattern on this input: only short inputs and patterns cheap to search there
        // (probe) are run to confirm the match
        const confirmed = input.length <= CONFLICT_TEST_MAX && earlier.calm && later.probe;
        let m = null;
        if (confirmed) {
            later.native.lastIndex = 0;
            m = later.native.exec(input);
            later.native.lastIndex = 0;
            if (!m) return;
        }
        if (earlier.calm) { // the search SillyTavern just made on this text. Without the later one's match, its literals tell
            const again = new RegExp(earlier.native.source, earlier.native.flags);
            for (const e of again.global ? input.matchAll(again) : [again.exec(input)]) {
                if (!e || e.index > m?.index) break;
                if (m ? e.index + e[0].length >= m.index + m[0].length : later.needle.test(e[0])) return;
            }
        }
        const key = earlier.src + '\0' + later.src;
        let c = conflicts.get(key);
        if (!c) {
            conflicts.set(key, c = { earlier, later, count: 0, confirmed: false, saved: earlier.saves && !later.saves, sample: input.slice(0, SPIKE_HEAD) });
            conflictsRev++;
        }
        c.count++;
        c.confirmed ||= confirmed;
    } finally {
        [litIn, litSeen] = seen;
    }
}

/** A worker whose whole code is fn, called with args: its source text runs there, so it uses nothing from outside itself. */
const startWorker = (fn, ...args) => new Worker(URL.createObjectURL(new Blob([`(${fn})(${args.map(a => JSON.stringify(a)).join(', ')})`], { type: 'text/javascript' })));

// ---- ⑪ Freeze guard ----

// A pattern that backtracks without end never comes back: ⑧ has no finished run to count, the page stops answering, and
// it does so again whenever the chat is opened, before the script can be turned off. A worker still runs meanwhile. It is
// told before and after each run of a script with a backtracking risk, of one that took over SPIKE_MS before, and of any that
// has many ways through the text (watchFrom); it notes a run that is still going after FREEZE_MS in a small database of its
// own, and takes the note back should the run end. A note found when the page is loaded is a run that never did: its script
// is off from then on, until Undo. A note is kept by the pattern, so an edited pattern runs again.
const FREEZE_MS = 3000;
const FREEZE_DB = 'regex_perf_kit_freeze';
// Safari and every browser on iOS hand a worker's database calls to the page's own thread, which is the one that hangs: no
// note is written there.
const notesLost = () => /AppleWebKit/.test(navigator.userAgent) && !/Chrom(?:e|ium)\//.test(navigator.userAgent);
let freezeWorker = null;

/** The worker's code: told {run} before a run, {} after it, {forget: key} at an Undo. Its notes go to the page at once. */
function freezeWatcher(name, ms) {
    const notes = (use) => new Promise((ok) => {
        const opening = indexedDB.open(name, 1);
        opening.onupgradeneeded = () => opening.result.createObjectStore('runs');
        opening.onsuccess = () => {
            const db = opening.result;
            const tx = db.transaction('runs', 'readwrite');
            const req = use(tx.objectStore('runs'));
            tx.oncomplete = () => {
                db.close();
                ok(req.result);
            };
        };
    });
    const forget = (key) => notes(store => store.delete(key));
    let timer = 0;
    let noted = null; // the key of the run under way, once it is noted
    globalThis.onmessage = ({ data }) => {
        if (data.forget) {
            forget(data.forget);
            return;
        }
        clearTimeout(timer);
        if (noted !== null) forget(noted);
        noted = null;
        const { run } = data;
        if (run) {
            timer = setTimeout(() => {
                noted = run.key;
                notes(store => store.put(run, run.key));
            }, ms);
        }
    };
    notes(store => store.getAll()).then(runs => runs.forEach(run => globalThis.postMessage(run)));
}

/** Starts or stops the worker, as the setting says. Without workers or IndexedDB nothing is watched. */
function watchFreezes() {
    if (!settings.freezeGuard) {
        endFreezeGuard();
    } else if (!freezeWorker && typeof Worker === 'function') {
        try {
            freezeWorker = startWorker(freezeWatcher, FREEZE_DB, FREEZE_MS);
            freezeWorker.onmessage = ({ data }) => keepFrozenOff(data);
        } catch (e) { console.warn('[RegexPerf] ⑪ could not start its worker', e); }
    }
}
/** Stops the worker and drops its notes. */
function endFreezeGuard() {
    freezeWorker?.terminate();
    freezeWorker = null;
    try { indexedDB.deleteDatabase(FREEZE_DB); } catch { /* no IndexedDB, no notes */ }
}

/** A noted run: its script is off, whether its chat is open yet or not. The toast comes when it is skipped (tellFrozen()). */
function keepFrozenOff(run) {
    if (!settings.freezeGuard) return;
    const stat = getStat(run.key, { source: '', flags: '' });
    Object.assign(stat, { src: run.src, name: run.name, ids: run.ids, tripped: true, froze: run });
    for (const id of run.ids) statById.set(id, stat);
    statsDirty = true;
}
/** Says once a page why the script is skipped. */
function tellFrozen(stat) {
    const { len, messageId, told } = stat.froze;
    if (told) return;
    stat.froze.told = true;
    const where = messageId === null ? '' : ' ' + t`(message #${messageId})`;
    trip(stat, t`"${stat.name}" froze the page: it had not finished on ${len} characters${where} after ${FREEZE_MS / 1000} s. It is off until you turn it back on or edit its pattern.`);
}

// ---- Patch RegexProvider.instance ----

/** @type {Map<string, PerfRegExp>} */
const wrapped = new Map();
let patched = false;
let patchedGet = null; // to notice a later replacement
let wrapperWarning = ''; // shown once in the panel and the console

/**
 * Whether SillyTavern's regex editor is open: its Test Mode runs an unsaved copy of a script with the saved one's
 * pattern, which get() cannot tell apart, so runs outside a display pass are left to SillyTavern meanwhile.
 */
const editorOpen = () => !!globalThis.document?.getElementById('regex_test_mode');

function patchProvider() {
    const inst = RegexProvider?.instance;
    if (!inst || typeof inst.get !== 'function') {
        console.warn('[RegexPerf] RegexProvider.instance not found — this ST version is not supported.');
        return;
    }
    // SillyTavern's get() is the class method; an own property on the instance is another extension's wrapper.
    if (inst.get !== Object.getPrototypeOf(inst)?.get) warnWrapper(t`Another extension had already replaced the regex engine's get() when Regex Perf Kit loaded: its runs may be measured twice or not at all.`);
    const origGet = inst.get.bind(inst);
    const origClear = inst.clear.bind(inst);

    inst.get = patchedGet = function (regexString) {
        const base = origGet(regexString);
        if (!base) { // SillyTavern skips the script. With a macro in its pattern that changes, it may not the next time
            if (displayPass && !inert) {
                const { invalid, loose } = ensureInfo();
                if (loose.length && !invalid.some(i => i.pattern === regexString)) { // else it is broken as it is written
                    passVolatile = true;
                    for (const { info } of loose) if (info.shows && info.source === undefined) blockPass({ stat: linkStat(getStat(info.statKey, { source: '', flags: '' }), info), changes: true });
                }
            }
            return null;
        }
        if (inert || (!displayPass && editorOpen())) return base;
        try {
            return wrapperFor(regexString, base);
        } catch (e) {
            fault(t`Linking a script to the regex engine`, e);
            return base;
        }
    };

    inst.clear = function () {
        origClear();
        wrapped.clear();
    };

    patched = true;
}

/** The wrapper of a compiled pattern, linked to its script's info and stats (again whenever the script info changes). */
function wrapperFor(regexString, base) {
    const { map, strings, loose, version } = ensureInfo();
    let w = wrapped.get(regexString);
    if (!w) {
        w = new PerfRegExp(base.source, base.flags); // base compiled with the same source and flags
        setCapped(wrapped, regexString, w, 1000);
    }
    // re-linked whenever the script info changes, so an edit takes effect without RegexProvider.clear()
    if (w._version !== version) {
        const t0 = performance.now();
        const key = keyOf(base);
        // Only a script's own string gets what is kept of its results. Any other comes from a pattern whose macro changes, or
        // from a caller this extension does not know: whose runs they are is told for the table alone.
        const own = strings.has(regexString) ? map.get(key) : null;
        const info = own ?? looseInfo(regexString, loose) ?? map.get(key);
        const stat = getStat(info?.statKey ?? key, base);
        if (info) linkStat(stat, info);
        else stat.ids = [];
        const { needle, redos, eased, safe, lastStart, calm, probe, watchFrom } = analysisOf(base);
        const sigs = [...info?.sigs ?? []];
        if (sigs.some(([id, sig]) => stat.sigs.has(id) && stat.sigs.get(id) !== sig)) { // a script does something else now: the figures start afresh
            if (stat.tripped && !stat.froze) untrip(stat); // ⑧
            for (const c of COUNTERS) stat[c] = zeroOf(c);
            rowMeasures.delete(stat);
        }
        for (const [id, sig] of sigs) stat.sigs.set(id, sig);
        w._meta = {
            stat,
            looks: { needle, redos, safe, calm, probe, watchFrom, native: eased ?? w._native },
            markdownOnly: !!info?.markdownOnly,
            test: needle.test,
            eased, lastStart, // ⑩
            probe, // see PROBE_WAYS
            memoPrefix: own?.pure || own?.semiPure ? key + '\u0001' + own.replaceSig + (own.pure ? '\u0001' : '\u0002') + macroEngine : null,
            memoStatic: own?.semiPure ? (own.semiPureTrims ? 2 : 1) : 0, // 2: a trim string holds a static macro
            fast: !own || fastPathOff.has(own.fast?.key) ? null : own.fast,
            fastStatic: own?.fastStatic ?? null,
            assembles: !!own?.assembles,
            checks: own?.checks ?? null,
            strayRef: !!info?.strayRef,
            volatile: own ? own.volatile : true,
            changing: own ? own.changing : true, // the find pattern itself can change between renders
            changes: !!info?.macros.length, // the script has macros that can change (another one's pattern can come to equal this one)
            lineLocal: !!own?.lineLocal && !incOff.has(key),
            inc: new Map(), // ④ stream key -> {in, out}: the last prefix this script formatted in that stream
            incVerify: w._meta?.incVerify ?? INC_VERIFY_RUNS,
            kept: null, // ③ {str, entry}: the last result kept
        };
        w._version = version;
        setupMs += performance.now() - t0;
    }
    // a script whose pattern changes has one row for all it compiles to: what is known of the pattern is of the one that runs
    const { stat, looks } = w._meta;
    if (stat.native !== looks.native) Object.assign(stat, looks);
    w.lastIndex = 0;
    return w;
}

function warnWrapper(text) {
    if (wrapperWarning) return;
    wrapperWarning = text;
    console.warn('[RegexPerf] ' + text);
}
/** If another extension replaced get() after us, our features no longer apply. */
function checkWrapper() {
    if (patched && RegexProvider.instance?.get !== patchedGet) warnWrapper(t`Another extension replaced the regex engine's get() after Regex Perf Kit: the features may no longer apply. Check the extension load order.`);
}

// ---- Display pipeline timing (regex / markdown / sanitize) and what a user feels ----

// messageFormatting() runs, per message: BEFORE_REGEX hooks → regex scripts → AFTER_REGEX hooks → markdown fix-ups,
// quotes, showdown → AFTER_MARKDOWN hooks → name strip → DOMPurify. Our hooks sit at the stage boundaries (last of
// BEFORE_REGEX, first of AFTER_REGEX and AFTER_MARKDOWN) and DOMPurify.sanitize() is wrapped for the MESSAGE_SANITIZE
// config only messageFormatting() uses, so a display pass is timed in four parts.
const pipe = {
    passes: 0, // display passes timed end to end, without those of a streamed message whose scripts ④ rested
    rested: 0, // those
    hookMs: 0, // our BEFORE_REGEX hook: the ⑨/⑤ key and lookups (the extension's own cost)
    regexMs: 0, // → AFTER_REGEX: the regex scripts
    markdownMs: 0, // → AFTER_MARKDOWN: markdown fix-ups, quotes and showdown
    sanitizeMs: 0, // DOMPurify.sanitize()
    setupMs: 0, // of hookMs and regexMs: reading and analysing the scripts, once after each change to them
    htmlHits: 0, // passes served with stored HTML, from ⑨'s memory or ⑤'s database
    savedHits: 0, // those of them served from ⑤
    htmlHitMs: 0, // what those passes still cost (placeholder markdown, and sanitizing where it is not kept)
    htmlSavedMs: 0, // what they did not: the time each stored HTML took to make, less that
    htmlStores: 0,
    unstored: 0, // passes ⑨ or ⑤ would have stored, had they not been volatile (see noteUnstored())
    paraPasses: 0, // ④ paragraph cache: streaming renders split at a paragraph boundary
    paraHits: 0, // of those, renders that reused the finished paragraphs' HTML
    paraFallbacks: 0, // messages whose split render differed from a whole one
    sanHits: 0, // ⑨ renders whose sanitizing was served from a kept result
    mdHits: 0, // ⑨ renders whose markdown conversion was served from a kept result
    mdFallbacks: 0, // kept conversions that differed from the converter's own (the cache is off for the session after one)
    sanFallbacks: 0, // kept sanitized HTML that differed from DOMPurify's own (the cache is off for the session after one)
    loadMs: 0, // how long opening the chat rendered (the burst that ended at the last CHAT_CHANGED)
};
let passT0 = null; // at our BEFORE_REGEX hook (null outside a timed pass)
let passTk = null; // at the end of it
let passT1 = null; // at our AFTER_REGEX hook
let passT2 = null; // at our AFTER_MARKDOWN hook
const SETUP_MS = 1;
let setupMs = 0; // this pass's share of reading the scripts and analysing their patterns: no later render does it again
let passLive = null; // what the pass formats of the streamed message: 'text' or 'reasoning', null for any other message
let passRested = false; // ④ rested the display scripts in this pass: it says nothing of what the regex stage costs
let passHit = null; // where the pass's stored HTML came from ('html' ⑨, 'persist' ⑤), null without one
let passFullMs = 0; // how long the render that made it took
let passKept = null; // {id, key} of the HTML a full pass stored: its time is noted there when the pass ends
const resetPipe = () => { for (const k of Object.keys(pipe)) if (k !== 'loadMs') pipe[k] = 0; }; // loadMs belongs to the chat
const pipeTotal = () => pipe.hookMs + pipe.regexMs + pipe.markdownMs + pipe.sanitizeMs;
/** Regex time as a share of the timed display renders (0..1), null before anything was timed. */
const regexShare = () => {
    const total = pipeTotal();
    return total > 0 ? pipe.regexMs / total : null;
};
/** Average cost of a full (uncached) display pass, without the setup. */
const avgPassMs = () => {
    const full = pipe.passes - pipe.htmlHits;
    return full > 0 ? (pipeTotal() - pipe.setupMs) / full : 0;
};

// ⑨ the sanitized HTML: SillyTavern sanitizes every message it shows, a stored one too, and DOMPurify was most of a
// served render (87% of a chat reopened from ⑤). Its output is kept under a key of everything it depends on: the input,
// the config, DOMPurify's version, its hooks and config (any change through its API starts afresh), whether external
// media is allowed for the open character or group (SillyTavern's hooks remove it otherwise), and what the hooks make
// of a fixed probe (a SillyTavern update that changes them changes the key). A hook of another extension whose output
// depends on its own state is what such a key cannot see: the first served results of a session and 1 in SAN_SAMPLE
// after are compared with DOMPurify's own, and one difference turns this off for the session.
let sanPass = null; // {media, id, key, store}: the pass being sanitized (BEFORE_REGEX to the sanitizer)
let sanEpoch = 0; // bumped by every change to DOMPurify's hooks or config
let sanOff = false;
let sanServed = 0;
const SAN_VERIFY = 3;
const SAN_SAMPLE = 64;
const SAN_PREFIX = '\u0005'; // its entries in ⑨'s memory, within ⑨'s limits
// no external URL: SillyTavern's media hook would warn about it
const SAN_PROBE = '<p class="a" title="t">x <a href="#y" target="z">l</a><custom-style>p{color:red}</custom-style><x-y>a\nb</x-y><img src="data:," alt="i"><span style="color:red" onclick="x()">s</span><script>bad()</script><svg><use href="#u"></use></svg><details open><summary>s</summary>d</details></p>';
const sanProbes = new Map(); // epoch, version, media and config -> the probe's output, hashed
/** Whether SillyTavern's hooks keep external media for the open character or group (isExternalMediaAllowed()), and which it is. */
function mediaSig(context) {
    const pu = powerUserSettings ?? {};
    const entity = context.groupId ? String(context.groupId) : context.characters?.[context.characterId]?.avatar ?? null;
    const has = (list) => Array.isArray(list) && list.includes(entity);
    const allowed = entity && has(pu.external_media_allowed_overrides) ? true : entity && has(pu.external_media_forbidden_overrides) ? false : !pu.forbid_external_media;
    return (allowed ? '1:' : '0:') + entity;
}
/** The config as a key part, null for one whose output is not a string or that holds what JSON cannot tell apart. */
function configSig(config) {
    if (config.RETURN_DOM || config.RETURN_DOM_FRAGMENT || config.RETURN_TRUSTED_TYPE || config.IN_PLACE) return null;
    let plain = true;
    const json = JSON.stringify(config, (k, v) => {
        if (typeof v === 'function' || (v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype)) plain = false;
        return v;
    });
    return plain ? json : null;
}
/** Bumps sanEpoch whenever another extension (or SillyTavern) changes DOMPurify's hooks or config. */
function watchPurify(purify) {
    for (const name of ['addHook', 'removeHook', 'removeHooks', 'removeAllHooks', 'setConfig', 'clearConfig']) {
        const orig = purify[name];
        if (typeof orig !== 'function') continue;
        purify[name] = function () {
            sanEpoch++;
            return orig.apply(this, arguments);
        };
    }
}
/**
 * The sanitized HTML of a display pass, kept or made and kept; undefined to sanitize as usual. From ⑨'s memory, else
 * from the message's ⑤ row (a page opened afresh); a new result goes to both.
 */
function sanitizeKept(purify, orig, sp, dirty, config) {
    const cs = configSig(config);
    if (cs === null) return undefined;
    const base = sanEpoch + '\u0000' + (purify.version ?? '') + '\u0000' + sp.media + '\u0000' + cs;
    let probe = sanProbes.get(base);
    if (probe === undefined) {
        probe = fnv1a(String(orig.call(purify, SAN_PROBE, config)));
        setCapped(sanProbes, base, probe, 64);
    }
    const sk = fnv1a(base) + probe + ':' + hash64(dirty) + ':' + dirty.length;
    const row = sp.id !== null ? persistMem.get(sp.id) : undefined;
    const own = row?.k === sp.key ? row : undefined; // the row holds this message's current result
    const inMemory = htmlMemo.get(SAN_PREFIX + sk)?.value;
    const kept = inMemory ?? (own?.sk === sk ? own.s : undefined);
    let out;
    if (kept !== undefined) {
        sanServed++;
        if (sanServed > SAN_VERIFY && sanServed % SAN_SAMPLE !== 0) {
            out = kept;
        } else {
            out = orig.call(purify, dirty, config);
            if (out !== kept) {
                sanOff = true;
                pipe.sanFallbacks++;
                console.warn('[RegexPerf] ⑨ kept sanitized HTML differed from DOMPurify\'s own (a hook whose output depends on more than its input?): sanitizing every render for this session', { expected: String(out).slice(-200), got: kept.slice(-200) });
                return out;
            }
        }
        pipe.sanHits++;
    } else {
        out = orig.call(purify, dirty, config);
    }
    if (typeof out !== 'string' || !sp.store) return out;
    // kept where it is missing: ⑨'s memory (not for a result read from the row: the row holds it), and the message's
    // row, which ⑨ can have written anew without it
    if (kept === undefined) keepHtml(SAN_PREFIX + sk, out);
    if (own && own.sk !== sk && cfg.persist && out.length <= cfg.persistMaxLen) {
        const { id, chat, at, n, ...fields } = own; // eslint-disable-line no-unused-vars -- set anew by storePersisted()
        storePersisted(sp.id, { ...fields, s: out, sk });
    }
    return out;
}

let sanitizeWrapped = false;
/** Wraps DOMPurify.sanitize() to close the timing of a display pass, and serves ⑨'s kept sanitized HTML. */
function wrapSanitize() {
    const purify = globalThis.SillyTavern?.libs?.DOMPurify;
    if (!purify || sanitizeWrapped) return;
    const orig = purify.sanitize;
    watchPurify(purify);
    purify.sanitize = function (dirty, config) {
        if (passT2 === null || !config?.MESSAGE_SANITIZE) return orig.apply(this, arguments);
        const t2 = passT2;
        passT2 = null; // one sanitize per pass; a second call is another caller's
        const t3 = performance.now();
        const view = paraSplit; // ④ paragraph cache: the finished paragraphs are sanitized once
        paraSplit = null;
        const sp = sanPass;
        sanPass = null;
        let out;
        if (view === null && sp !== null && !sanOff && cfg.htmlMemo && cfg.sanitizeMemo && typeof dirty === 'string') {
            try {
                out = sanitizeKept(this, orig, sp, dirty, config);
            } catch (e) {
                fault(t`The sanitized HTML cache`, e);
            }
        }
        if (view !== null && paraHeadPre !== null && dirty.startsWith(paraHeadPre) && dirty.charCodeAt(paraHeadPre.length) === 10) {
            try {
                out = paragraphSanitize(this, orig, view, dirty, config);
            } catch (e) {
                fault(t`The paragraph cache`, e);
                view.off = true; // whole renders for this message from now on
            }
        }
        out ??= orig.apply(this, arguments); // sanitizing has no side effects: a failed split is done again whole
        try {
            const t4 = performance.now();
            const tk = passTk ?? passT0;
            const t1 = passT1 ?? t2;
            notePass(passT0, t4);
            if (passLive && !measurePass) noteUpdate(passLive, passT0, t4);
            if (!passRested) pipe.passes++;
            if (passRested) {
                pipe.rested++;
            } else if (passHit) { // stage times are of full passes only
                pipe.htmlHits++;
                if (passHit === 'persist') pipe.savedHits++;
                pipe.htmlHitMs += t4 - passT0;
                pipe.htmlSavedMs += passFullMs - (t4 - passT0);
            } else {
                pipe.hookMs += tk - passT0;
                pipe.regexMs += t1 - tk;
                pipe.markdownMs += t2 - t1;
                pipe.sanitizeMs += t4 - t3;
                pipe.setupMs += setupMs;
                // a render that did the setup was slow all through (nothing was compiled yet): it is no measure of the next one
                if (passKept && setupMs < SETUP_MS) for (const kept of [htmlMemo.map.get(passKept.key), persistMem.get(passKept.id)]) if (kept) kept.ms = t4 - passT0 - setupMs;
                if ((pipe.passes - pipe.htmlHits) % ADAPTIVE_EVERY_PASSES === 0) adaptiveLight = regexShare() < ADAPTIVE_SHARE;
            }
            statsDirty = true;
        } catch (e) {
            fault(t`Timing a render`, e);
        }
        return out;
    };
    sanitizeWrapped = true;
}
// ① adaptive: once the regex stage is under ADAPTIVE_SHARE of the timed renders (checked every ADAPTIVE_EVERY_PASSES
// full passes), 1 run in LIGHT_EVERY is timed.
const ADAPTIVE_SHARE = 0.02;
const ADAPTIVE_EVERY_PASSES = 64;
const LIGHT_EVERY = 64;
let adaptiveLight = false;

const MAKE_HTML_WRAPPED = Symbol('rpk.makeHtml');
let showdownWrapped = false; // the converter in use is wrapped (in the JSON report)
let converting = false; // a conversion is under way

// ⑨ the markdown conversion: a display script edited, a name changed or a markdown setting changed makes every
// message's ⑨ key new, so SillyTavern's reprint of the chat converted every message again, though most come out of the
// regex stage as they did. The converter's output is kept under a key of what it depends on: the text, the converter
// instance and every change made to it through its API, the markdown settings of the ⑨ key. Showdown extensions that
// read state of their own are what the key cannot see: as for the sanitized HTML, the first results served in a session
// and 1 in SAN_SAMPLE after are converted again and compared, and one difference turns this off for the session.
const MD_PREFIX = '\u0006'; // its entries in ⑨'s memory
const convIds = new WeakMap(); // converter -> id (SillyTavern makes a new one when markdown settings change)
let convSeq = 0;
let convEpoch = 0; // bumped by every change to a converter through its API
let mdOff = false;
let mdServed = 0;
let mdStore = false; // the current pass may keep its conversion (set at AFTER_REGEX)
/** Bumps convEpoch whenever the converter's extensions, options or flavor change. */
function watchConverter(conv) {
    for (const name of ['addExtension', 'useExtension', 'removeExtension', 'setOption', 'setFlavor']) {
        const orig = conv[name];
        if (typeof orig !== 'function') continue;
        conv[name] = function () {
            convEpoch++;
            return orig.apply(this, arguments);
        };
    }
}
const readable = (html) => String(html).replace(/&#(?:x([\da-f]{1,6})|(\d{1,7}));/gi, (entity, hex, dec) => {
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code > 0x10ffff || '<>&"\''.includes(String.fromCodePoint(code)) ? entity : String.fromCodePoint(code);
});
/** Whether two conversions of a text are the same: showdown writes each letter of <a@b.c> as an entity it picks at random. */
const sameHtml = (a, b) => a === b || readable(a) === readable(b);
/** The conversion of a display pass's text, kept or made and kept; undefined to convert as usual. */
function markdownKept(conv, orig, text) {
    const escapes = powerUserSettings?.markdown_escape_strings;
    if (escapes && MACRO.test(escapes)) return undefined; // SillyTavern's exclusion extension evaluates them on every call
    let id = convIds.get(conv);
    if (id === undefined) convIds.set(conv, id = ++convSeq);
    const key = MD_PREFIX + id + ':' + convEpoch + ':' + pipeVersion() + ':' + hash64(text) + ':' + text.length;
    const kept = htmlMemo.get(key)?.value;
    if (kept !== undefined) {
        mdServed++;
        if (mdServed > SAN_VERIFY && mdServed % SAN_SAMPLE !== 0) {
            pipe.mdHits++;
            return kept;
        }
        const out = orig.call(conv, text);
        if (!sameHtml(out, kept)) {
            mdOff = true;
            pipe.mdFallbacks++;
            console.warn('[RegexPerf] ⑨ kept markdown conversion differed from the converter\'s own (a showdown extension that reads state of its own?): converting every render for this session', { expected: String(out).slice(-200), got: kept.slice(-200) });
            return out;
        }
        pipe.mdHits++;
        return out;
    }
    const out = orig.call(conv, text);
    if (mdStore && typeof out === 'string') keepHtml(key, out);
    return out;
}
/**
 * Wraps makeHtml() of the converter messageFormatting() is about to call. showdown sets makeHtml as an own property of
 * each Converter and SillyTavern remakes the converter in reloadMarkdownProcessor(), so this runs before every markdown
 * stage. On a ⑨ hit the placeholder is returned unconverted (showdown's cost is mostly per call, so a hit would
 * otherwise still pay most of the markdown stage); while a reply streams the paragraph cache converts the paragraph
 * being written only. Everything else passes through.
 */
function ensureShowdownWrapped() {
    const conv = st.converter;
    if (conv && typeof conv.makeHtml === 'function' && !conv.makeHtml[MAKE_HTML_WRAPPED]) {
        const orig = conv.makeHtml;
        const makeHtml = function (text) {
            if (htmlHit !== null && text === HTML_PLACEHOLDER) return text;
            if (converting) return orig.apply(this, arguments); // showdown converts <div markdown="1"> inside a conversion
            converting = true;
            try {
                return convert.apply(this, arguments);
            } finally {
                converting = false;
            }
        };
        const convert = function (text) {
            if (streamKey !== null && paraSplit === null && passT1 !== null && passT2 === null && cfg.streamingParagraphCache && sanitizeWrapped) {
                try {
                    const out = paragraphPass(this, orig, text);
                    if (out !== null) return out;
                } catch (e) {
                    fault(t`The paragraph cache`, e);
                    paraSplit = null;
                    const view = paraViews.get(streamKey);
                    if (view) view.off = true; // whole renders for this message from now on
                }
            }
            // the markdown stage of a display pass (not the placeholder's, not a streamed message's)
            if (passT1 !== null && passT2 === null && htmlHit === null && streamKey === null && !mdOff && cfg.htmlMemo && cfg.markdownMemo && typeof text === 'string') {
                try {
                    const out = markdownKept(this, orig, text);
                    if (out !== undefined) return out;
                } catch (e) {
                    fault(t`The markdown conversion cache`, e);
                }
            }
            return orig.apply(this, arguments); // markdown conversion has no side effects: a failed split is done whole
        };
        makeHtml[MAKE_HTML_WRAPPED] = true;
        conv.makeHtml = makeHtml;
        watchConverter(conv);
    }
    showdownWrapped = !!conv?.makeHtml?.[MAKE_HTML_WRAPPED];
}

// Stutter: frames painted late during a generation, and long tasks (PerformanceObserver, Chromium). The frame sampler
// runs only during a generation, so idle pages pay nothing.
const FRAME_BUDGET_MS = 1000 / 60;
const FEEL_ZERO = { frames: 0, dropped: 0, frozen: 0, longTasks: 0, longTaskMs: 0, longTasks100: 0, streamLongTasks: 0, longTaskPipeMs: 0, lastLongTask: null };
const feel = { ...FEEL_ZERO };
const resetFeel = () => { Object.assign(feel, FEEL_ZERO); };
// Recent display passes as [start, end] pairs, so a long task can be split into render pipeline time and the rest
// (SillyTavern's DOM work, layout, other extensions).
const recentPasses = [];
const RECENT_PASSES_MS = 10000;
// The pass burst that ends at CHAT_CHANGED is the chat's first render, ⑨/⑤ hits included (a new one starts when
// SillyTavern is about to print a chat, see readBeforePrint()).
let passBurstStart = 0;
let passLastEnd = -Infinity;
function notePass(start, end) {
    if (measurePass) return;
    if (start - passLastEnd > BURST_GAP_MS) passBurstStart = start;
    passLastEnd = end;
    recentPasses.push(start, end);
    if (end - recentPasses[0] > RECENT_PASSES_MS) {
        let i = 0;
        while (i < recentPasses.length && end - recentPasses[i + 1] > RECENT_PASSES_MS) i += 2;
        recentPasses.splice(0, i);
    }
}
/** Display-pass time that fell inside [start, end]. */
function passMsWithin(start, end) {
    let ms = 0;
    for (let i = 0; i < recentPasses.length; i += 2) {
        const s = recentPasses[i], e = recentPasses[i + 1];
        if (s >= start && e <= end) ms += e - s;
    }
    return ms;
}
let frameRaf = 0;
let frameLast = 0;
function frameTick() {
    if (!generating || !cfg.frameStats) {
        frameRaf = 0;
        return;
    }
    const now = performance.now(); // when the callbacks ran, not the frame's scheduled start: what was felt
    if (!underway()) {
        frameLast = 0; // not before SillyTavern marks the page
    } else {
        if (frameLast) {
            const gap = now - frameLast;
            feel.frames++;
            if (gap > FRAME_BUDGET_MS * 2) feel.dropped++;
            if (gap > 100) feel.frozen++;
        }
        frameLast = now;
    }
    frameRaf = requestAnimationFrame(frameTick);
}
function startFrames() {
    if (frameRaf || !cfg.frameStats || typeof requestAnimationFrame !== 'function') return;
    frameLast = 0;
    frameRaf = requestAnimationFrame(frameTick);
}
// "Measure on this chat" renders in chunks, each a long task, whose entries arrive after measureChat() restored the
// counters: tasks overlapping a measurement are recognized by their times and left out.
const measureSpans = []; // [start, end] of recent measurements, newest last
const MEASURE_SPANS_KEPT = 8;
const inMeasurement = (start, end) => measureSpans.some(([a, b]) => start <= b && end >= a);
let longTaskObserver = null;
function observeLongTasks() {
    if (longTaskObserver || typeof PerformanceObserver !== 'function') return;
    try {
        if (!PerformanceObserver.supportedEntryTypes?.includes('longtask')) return;
        longTaskObserver = new PerformanceObserver((list) => {
            if (!cfg.frameStats) return;
            for (const e of list.getEntries()) {
                if (inMeasurement(e.startTime, e.startTime + e.duration)) continue;
                feel.longTasks++;
                feel.longTaskMs += e.duration;
                if (e.duration >= 100) feel.longTasks100++;
                if (generating) feel.streamLongTasks++;
                const pipeMs = passMsWithin(e.startTime, e.startTime + e.duration);
                feel.longTaskPipeMs += pipeMs;
                feel.lastLongTask = { ms: e.duration, pipeMs, streaming: generating };
            }
            statsDirty = true;
        });
        longTaskObserver.observe({ entryTypes: ['longtask'] });
    } catch { longTaskObserver = null; }
}

// ⑨ HTML cache: key (see keyFor) -> the HTML at our AFTER_MARKDOWN hook. A hit returns an empty text at BEFORE_REGEX,
// so no script runs, and a placeholder at AFTER_REGEX, so markdown runs on a few characters; the stored HTML takes over
// at AFTER_MARKDOWN, and its sanitized form is kept too (sanitizeKept()). Least recently used entries go first, by count and by estimated size.
const HTML_PLACEHOLDER = 'rpk';
class Lru {
    constructor() {
        this.map = new Map();
        this.bytes = 0;
    }
    get(key) {
        const e = this.map.get(key);
        if (e) { // re-insert: a Map iterates in insertion order
            this.map.delete(key);
            this.map.set(key, e);
        }
        return e;
    }
    set(key, value, size) {
        const old = this.map.get(key);
        if (old) {
            this.map.delete(key);
            this.bytes -= old.size;
        }
        this.map.set(key, { value, size, at: Date.now() });
        this.bytes += size;
    }
    trim(maxEntries, maxBytes) {
        for (const [key, e] of this.map) {
            if (this.map.size <= maxEntries && this.bytes <= maxBytes) break;
            this.map.delete(key);
            this.bytes -= e.size;
        }
    }
    clear() {
        this.map.clear();
        this.bytes = 0;
    }
}
const htmlMemo = new Lru();
/** Drops ⑨'s oldest entries past its limits: messages, each with an entry for its HTML and one for what either option keeps. */
const trimHtml = () => htmlMemo.trim(cfg.htmlMemoMaxEntries * (1 + Number(cfg.sanitizeMemo) + Number(cfg.markdownMemo)), cfg.htmlMemoMaxMB * MB);
/** How many messages' HTML ⑨ holds, whatever else it keeps for each (a reasoning's own HTML too, see messageIdOf()). */
function htmlMessages() {
    let n = 0;
    for (const key of htmlMemo.map.keys()) if (key[0] !== SAN_PREFIX && key[0] !== MD_PREFIX && !/^[^:]*:\d+:r:/.test(key)) n++;
    return n;
}
/** Keeps a value in ⑨; false for one larger than its whole limit, which would flush the rest. */
function keepHtml(key, value) {
    const size = (key.length + value.length) * 2;
    if (size > cfg.htmlMemoMaxMB * MB) return false;
    htmlMemo.set(key, value, size);
    trimHtml();
    return true;
}
let htmlHit = null; // the HTML to return at AFTER_MARKDOWN for this pass
const hitsHeld = []; // htmlHit of the passes whose AFTER_REGEX hooks are running: one of those can format another message
let installed = null; // {version, names, sig}: see installedSig()
/** SillyTavern's version (with a git install's branch and commit) and the names of the installed extensions. */
function installedSig() {
    const version = st.displayVersion;
    const names = extensionsModule.extensionNames;
    if (installed?.version !== version || installed.names !== names) installed = { version, names, sig: fnv1a(version + '\u0000' + [...names ?? []].sort().join()) };
    return installed.sig;
}
let afterRegexHooks = null; // SillyTavern's own list of the hooks between the regex scripts and markdown: {fn, order} each
let ownHooks = []; // this extension's two in it
let hooksSeen = { count: 0, sig: '' };
/**
 * Calls add(), which adds a hook to a stage, and returns SillyTavern's list of that stage's hooks. It gives the list to
 * nobody, and to note the hooks as they are added would miss those of an extension that started before this one: the list
 * is taken as addHook() looks it up.
 */
function hookListOf(stage, add) {
    const { get } = Map.prototype;
    let list = null;
    Map.prototype.get = function (key) {
        const value = get.call(this, key);
        if (key === stage) list = value;
        return value;
    };
    try { add(); } finally { Map.prototype.get = get; }
    return Array.isArray(list) ? list : null;
}
/**
 * The hooks other extensions have there now: order and code. An extension can start after SillyTavern printed the last
 * chat (which it loads at its own start), so the installed ones alone do not say whether its hook shaped a stored result.
 */
function hooksSig() {
    const count = afterRegexHooks?.length ?? 0;
    if (hooksSeen.count !== count) {
        const others = afterRegexHooks.filter(hook => !ownHooks.includes(hook));
        hooksSeen = { count, sig: others.length ? fnv1a(others.map(({ fn, order }) => order + ':' + String(fn)).sort().join('\u0000')) : '' };
    }
    return hooksSeen.sig;
}
let converterSeen = null; // {conv, count, sig}: see converterSig()
/** The extensions the markdown converter has now, added late in the same way. */
function converterSig() {
    const all = st.converter?.getAllExtensions?.();
    if (!all) return '';
    const count = all.language.length + ':' + all.output.length;
    if (converterSeen?.conv !== st.converter || converterSeen.count !== count) {
        const parts = [...all.language, ...all.output].map(e => [e.type, e.regex, e.replace, e.filter].map(String).join('\u0001'));
        converterSeen = { conv: st.converter, count, sig: fnv1a(parts.join('\u0000')) };
    }
    return converterSeen.sig;
}
/**
 * The power_user settings that change the markdown stage, for the ⑨ key (not "show names": the name prefix comes off
 * after the stored HTML), the extensions turned off (Regex itself: no scripts run then), SillyTavern's version, the
 * installed extensions, and the formatter hooks and showdown extensions there are now, which shape the stored HTML.
 */
function pipeVersion() {
    const pu = powerUserSettings;
    if (!pu) return '';
    const off = extensionSettings.disabledExtensions;
    return fnv1a([pu.auto_fix_generated_markdown, pu.encode_tags, pu.reasoning?.prefix, pu.reasoning?.suffix, pu.markdown_escape_strings, Array.isArray(off) ? [...off].sort().join() : '', installedSig(), hooksSig(), converterSig()].map(String).join('\u0000'));
}

// ④ paragraph cache (with or without the compromise mode): while a reply streams, its finished paragraphs' HTML is kept, so showdown and
// DOMPurify run on the paragraph being written (showdown joins blocks with a line break, so the parts equal the whole).
// A render that finishes a paragraph is a whole one, of which the finished part is kept (what it took in, such as a table
// right after a list item, can split differently: then the message goes back to whole renders). So does a difference
// between a whole render and one of the first that reuse a finished part.
const paraViews = new Map(); // stream key -> {messageId, sep, tailStart, head, html, pre, san, checks, sanChecks, off}
const PARA_MARK = '\uE000'; // between the two HTML parts, taken out by our AFTER_MARKDOWN hook
const PARA_VERIFY = 3;
let streamKey = null; // the key of the streamed message this pass formats (streamKeyOf()), null for any other
let paraSplit = null; // the paragraph-cache entry this pass split its markdown with, until the sanitizer
let paraHeadPre = null; // the finished paragraphs' HTML after our AFTER_MARKDOWN hook: where the sanitizer splits
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr', 'param']);
const FENCE = /^ {0,3}(`{3,}|~{3,}) *[^\s`~]*$/; // opens a code block, as showdown reads it: ```code``` on one line is inline code
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d+[.)])(?:\s|$)/;
const INDENTED = /^[ \t]/; // continues the block above (a list item's paragraph, indented code)
const TAG_START = /<(\/?)([a-zA-Z][\w-]*)/y;
const REF_DEF = /^ {0,3}\[[^\]]+\]:/; // resolves across paragraphs: such a text is never split
// What the next paragraph must not begin with: a setext underline belongs to the one before, and the sanitizer drops a
// comment with the line break before it.
const JOINS_HEAD = /^(?:[ \t]| {0,3}(?:=+|-+)\s*$| {0,3}<[!?])/;

/**
 * Raw HTML on one line (outside fences and inline code), carried to the next: html.open names the tags left open,
 * html.comment is an open comment, html.tag a tag whose attributes go on to the next line, html.broken a closing tag that
 * is not the innermost open one's (the browser repairs such markup across paragraphs). A boundary needs none of them.
 */
function scanHtml(line, html) {
    if (html.tag) html.tag.fresh = false;
    for (let i = 0; i < line.length;) {
        if (html.comment) {
            const end = line.indexOf('-->', i);
            if (end < 0) return;
            html.comment = false;
            i = end + 3;
        } else if (html.tag) {
            const end = line.indexOf('>', i);
            if (end < 0) {
                // it goes on to the next line if it did on this one, or its name ends the line, or an attribute value
                // follows (<div class="x"): "a<b then" is text
                if (html.tag.fresh && line.slice(i).trim() && !line.includes('=', i)) html.tag = null;
                return;
            }
            const { close, name } = html.tag;
            if (close) {
                if (html.open.at(-1) === name) html.open.pop();
                else if (html.open.length) html.broken = true;
            } else if (line[end - 1] !== '/' && !VOID_TAGS.has(name)) {
                html.open.push(name);
            }
            html.tag = null;
            i = end + 1;
        } else {
            const lt = line.indexOf('<', i);
            if (lt < 0) return;
            if (line.startsWith('<!--', lt)) {
                html.comment = true;
                i = lt + 4;
                continue;
            }
            TAG_START.lastIndex = lt;
            const m = TAG_START.exec(line);
            if (m) html.tag = { close: !!m[1], name: m[2].toLowerCase(), fresh: true };
            i = m ? TAG_START.lastIndex : lt + 1;
        }
    }
}

/**
 * The last paragraph boundary of a markdown text, scanning from `from` (a tail known to follow a boundary):
 * {headEnd, tailStart}, null when the scanned part has none, false when the text must not be split.
 */
export function paragraphCut(text, from = 0) {
    let fence = null; // the marker that opened a code block and has to close it
    let fresh = false; // the line after it: showdown closes a block no sooner
    let ticks = 0; // backticks outside fences: odd means an inline code span is open
    const html = { open: [], comment: false, tag: null, broken: false };
    // the lines since the last blank one: null | para (or heading) | fence | other (a list, a quote, a table, indented
    // code; a plain line after one of those goes on with it)
    let block = null;
    let pending = null; // headEnd of a blank line after a para or a closed fence, until the next non-blank line
    let cut = null;
    const n = text.length;
    for (let pos = from; pos < n;) {
        let nl = text.indexOf('\n', pos);
        if (nl < 0) nl = n;
        let line = text.slice(pos, nl);
        if (fence !== null) {
            const closes = !fresh && line.replace(/^ {0,3}/, '').startsWith(fence);
            fresh = false;
            line = closes ? line.slice(line.indexOf(fence) + fence.length) : '';
            if (closes) fence = null;
            block = 'fence';
        } else if (!/[^ \t]/.test(line)) { // blank to showdown: a line of full-width spaces is text
            if (pending === null && (block === 'para' || block === 'fence') && ticks % 2 === 0 && !html.open.length && !html.comment && !html.tag && !html.broken) pending = pos - 1;
            block = null;
        } else {
            if (pending !== null) {
                if (!JOINS_HEAD.test(line)) cut = { headEnd: pending, tailStart: pos };
                pending = null;
            }
            if (REF_DEF.test(line)) return false;
            const opens = FENCE.exec(line);
            if (opens) {
                [fence, fresh, block, line] = [opens[1], true, 'fence', ''];
            } else if (block !== 'other') {
                block = INDENTED.test(line) || LIST_ITEM.test(line) || /^\s*>/.test(line) || line.includes('|') ? 'other' : 'para';
            }
        }
        for (let i = line.indexOf('`'); i >= 0; i = line.indexOf('`', i + 1)) ticks++;
        // inline code holds no tags, but in raw HTML a backtick is a backtick
        scanHtml(html.open.length || /^ {0,3}<\/?[a-zA-Z]/.test(line) ? line : line.replace(/`[^`]*`/g, ''), html);
        pos = nl + 1;
    }
    return cut; // a trailing blank line is no cut (the tail would be empty)
}

/**
 * The finished paragraphs' HTML, taken from what was made of the whole text, so that a render that finishes a paragraph
 * costs little more than SillyTavern's own; null where the whole does not end as the tail alone does.
 */
const beforeTail = (whole, tail) => (whole.endsWith('\n' + tail) ? whole.slice(0, -tail.length - 1) : null);

/** The paragraph-cache split of a streaming render's makeHtml(): the HTML to return, or null to convert the whole text. */
function paragraphPass(conv, orig, text) {
    let view = paraViews.get(streamKey);
    if (view?.off || text.includes(PARA_MARK)) return null;
    let cut;
    // the known boundary stands: scan after it only (unless a script took out what followed it, a <think> block that has closed)
    if (view && text.startsWith(view.sep) && !JOINS_HEAD.test(/^(?:[ \t]*\n)*(.*)/.exec(text.slice(view.tailStart))[1])) {
        cut = paragraphCut(text, view.tailStart);
        if (cut === null) cut = { headEnd: view.head.length, tailStart: view.tailStart };
    } else {
        cut = paragraphCut(text);
    }
    if (!cut || !text.slice(cut.tailStart).trim()) return null; // or nothing to show after it yet: a full-width indentation
    if (!view) {
        view = { messageId: passMessageId, sep: '', tailStart: 0, head: null, html: null, pre: null, san: null, checks: PARA_VERIFY, sanChecks: PARA_VERIFY, off: false };
        paraViews.set(streamKey, view);
    }
    const head = text.slice(0, cut.headEnd);
    const tail = text.slice(cut.tailStart);
    const hit = view.head === head;
    const tailHtml = orig.call(conv, tail);
    const whole = !hit || view.checks > 0 ? orig.call(conv, text) : null; // what the split has to equal
    if (hit) {
        if (whole !== null) view.checks--;
    } else {
        view.head = head;
        view.sep = text.slice(0, cut.tailStart);
        view.tailStart = cut.tailStart;
        view.html = beforeTail(whole, tailHtml) ?? orig.call(conv, head);
        view.pre = view.san = null;
    }
    // the same heading again in the reply: showdown numbers its id (one-1), which the tail alone does not tell
    for (const [, id] of tailHtml.matchAll(/<h[1-6] id="([^"]*)"/g)) if (view.html.includes(`id="${id}"`)) return whole;
    if (whole !== null) {
        const split = view.html + '\n' + tailHtml;
        if (!sameHtml(whole, split)) return paraOff(view, 'markdown', whole, split);
    }
    pipe.paraPasses++;
    if (hit) pipe.paraHits++;
    paraSplit = view;
    return view.html + PARA_MARK + '\n' + tailHtml;
}

/** The sanitizer side of a split pass: the finished paragraphs once, the rest on every render. */
function paragraphSanitize(purify, orig, view, dirty, config) {
    const headPre = paraHeadPre;
    const tailPre = dirty.slice(headPre.length + 1);
    const hit = view.pre === headPre;
    const tail = orig.call(purify, tailPre, config);
    const whole = !hit || view.sanChecks > 0 ? orig.call(purify, dirty, config) : null; // as in paragraphPass()
    if (hit) {
        if (whole !== null) view.sanChecks--;
    } else {
        view.pre = headPre;
        view.san = beforeTail(whole, tail) ?? orig.call(purify, headPre, config);
    }
    if (!view.san.trim()) return whole ?? orig.call(purify, dirty, config); // nothing shown before the tail: its line break goes too
    const out = view.san + '\n' + tail;
    if (whole !== null && whole !== out) return paraOff(view, 'sanitizing', whole, out);
    return out;
}

/** A split render differed from a whole one: whole renders for this message from now on. */
function paraOff(view, stage, whole, got) {
    view.off = true;
    pipe.paraFallbacks++;
    console.warn(`[RegexPerf] ④ paragraph cache: the split ${stage} differed from the whole one for message #${view.messageId}: whole renders for this message`, { expected: whole.slice(-200), got: got.slice(-200) });
    return whole;
}

// ---- MessageFormatter hooks: ⑤ persisted display cache, ⑨ HTML cache, ④ compromise mode ----

let hooksAvailable = false; // SillyTavern has the MessageFormatter hooks (1.19.0 and later)
let pending = null; // {id, key, input, html}: awaiting its result (id: ⑤'s row, null when nothing is stored)
const streamViews = new Map(); // ④ compromise: "<messageId><m|r>" -> {at, prefix, out}
/** ④'s per-generation state (both hold the streamed message's text). */
const clearStreamCaches = () => {
    streamViews.clear();
    paraViews.clear();
    streamedOut = null;
};
let streamView = null; // the view this pass formats
let streamTail = null; // raw text this pass appends after the regex stage

let burst = null;
/** getContext() for the hooks: SillyTavern makes an object of 200 properties on each call, so a chat's print shares one. */
function burstContext() {
    if (burst?.chat !== st.chat || burst.name1 !== st.name1 || burst.name2 !== st.name2 || burst.characterId !== st.this_chid) {
        burst = ctx();
        queueMicrotask(() => { burst = null; });
    }
    return burst;
}
// A message's depth as messageFormatting() counts it (non-system messages after it), from one table per synchronous
// render burst (dropped by a microtask).
let depthTable = null;
function depthAt(chat, i) {
    if (depthTable?.chat !== chat || depthTable.len !== chat.length) {
        const n = chat.length;
        const d = new Int32Array(n);
        for (let k = n - 1, after = 0; k >= 0; k--) {
            d[k] = after;
            if (!chat[k]?.is_system) after++;
        }
        depthTable = { chat, len: n, d };
        queueMicrotask(() => { depthTable = null; });
    }
    return depthTable.d[i];
}

/** Clears the state the hooks share for one formatting pass, timing included. */
function resetPass() {
    resetPassKeepTiming();
    passT0 = passTk = passT1 = passT2 = null;
    passHit = passKept = passLive = null;
    passRested = false;
    setupMs = 0;
    sanPass = null;
    paraSplit = paraHeadPre = null;
}
/** Cleared at AFTER_MARKDOWN; the pass timing stays for the sanitize wrapper. */
function resetPassKeepTiming() {
    bypass = bypassOld = passRest = streamApply = displayPass = passVolatile = false;
    pending = streamView = streamTail = streamKey = passChName = passStatic = passStaticTrim = passMessageId = htmlHit = passBlockers = null;
    mdStore = false;
}

/** The key of a streamed message's text: the reply and its reasoning stream apart. */
const streamKeyOf = (c) => c.messageId + (c.isReasoning ? 'r' : 'm');

/**
 * ④ compromise mode for the streamed message: display scripts format the completed lines at most every
 * streamingThrottleMs; in between, the last formatted lines are reused and the rest is shown raw.
 */
function streamPass(mes, c) {
    const key = streamKeyOf(c);
    const view = streamViews.get(key);
    const now = performance.now();
    // the last line is still being written (and any ``` / ~~~ fence SillyTavern appends to balance it)
    const cut = mes.replace(/(?:\n(?:```|~~~))+$/, '').lastIndexOf('\n') + 1;
    if (view?.out != null && mes.startsWith(view.prefix) && (cut <= view.prefix.length || now - view.at < cfg.streamingThrottleMs)) {
        streamTail = mes.slice(view.prefix.length);
        return view.out;
    }
    streamView = { at: now, prefix: mes.slice(0, cut), out: null };
    streamViews.set(key, streamView);
    streamTail = mes.slice(cut);
    streamApply = true;
    return streamView.prefix && streamView.prefix + LINES_END;
}
// Ends the finished lines while the scripts run on them (see runLines()): more text follows, so one that trims the end of a
// message leaves their line break.
const LINES_END = '\uE001';

// Part of every ⑤/⑨ key: a release that changes how results are made bumps it, so rows an older one stored are made again.
const RESULT_FORMAT = 3;

/**
 * The ⑤/⑨ key of a message: a 64-bit hash of its text and its length, the author, the display scripts, which
 * depth-limited scripts apply, the static macro values (the names, persona and group, and the author as a trim string's
 * {{char}}), the placement and the markdown settings.
 */
function keyFor(mes, c, msg, context) {
    const { chat } = context;
    const { displayVersion, depthRules } = ensureInfo();
    let depths = '';
    if (depthRules.length) {
        // a hidden message has a depth since SillyTavern 1.20.1 and none before: the mark tells it from a visible one there
        const depth = depthAt(chat, c.messageId);
        depths = (msg.is_system ? ':*' : ':') + depthRules.map(([min, max]) => (depth < min || depth > max ? 0 : 1)).join('');
    }
    const statics = staticKeyFor(2, context);
    // the placement decides which scripts run: USER_INPUT, SLASH_COMMAND (narrator) or AI_OUTPUT
    const placement = c.isReasoning ? ':r' : placementOf(c.isUser, msg);
    // before the |, ⑤'s row id; what follows (scripts, names, depth, settings) replaces a message's row when it changes
    return messageIdOf(mes, placement, c.ch_name ?? c.characterName) + '|' + RESULT_FORMAT + ':' + displayVersion + depths + ':' + statics + ':' + pipeVersion();
}
const placementOf = (isUser, msg) => (isUser ? ':u' : msg.extra?.type === 'narrator' ? ':n' : '');
/** A message in ⑤'s row ids: its text, placement and speaker tell apart the messages of a chat. */
const messageIdOf = (mes, placement, name) => hash64(mes) + ':' + mes.length + placement + ':' + fnv1a(String(name));

/**
 * Shows stored HTML (source: 'html' ⑨, 'persist' ⑤; at: when it was made, ms: how long that took): it takes over at AFTER_MARKDOWN. The regex
 * stage gets an empty text, on which getRegexedString() runs no script at all (a placeholder still went through every
 * one: its find pattern's macros, the engine's cache, a replace), and AFTER_REGEX hands on the placeholder.
 */
function serveHtml(html, source, { at, ms }, c, msg, chat) {
    htmlHit = html;
    passHit = source;
    passFullMs = ms ?? avgPassMs(); // not known for a render with setup, or a row of an older version
    countBypass(c, msg, chat, source, at < statsSince);
    return '';
}

/**
 * A stored result stands in for the display scripts SillyTavern would have run on the message: those of its placement
 * and depth, as getRegexedString() picks them. Each counts a run skipped, as run() counts one that is bypassed.
 */
function countBypass(c, msg, chat, source, old) {
    if (extensionSettings.disabledExtensions?.includes('regex')) return; // no script would have run
    const { REASONING, USER_INPUT, SLASH_COMMAND, AI_OUTPUT } = engine.regex_placement;
    const placement = c.isReasoning ? REASONING : c.isUser ? USER_INPUT : msg.extra?.type === 'narrator' ? SLASH_COMMAND : AI_OUTPUT;
    const depth = depthAt(chat, c.messageId);
    for (const { info, placement: where, min, max } of ensureInfo().display) {
        if (!where.includes(placement) || depth < min || depth > max) continue;
        const stat = statOfInfo(info);
        stat.bypass++;
        if (source === 'html') stat.htmlBypass++;
        if (old) stat.unseen++;
    }
    statsDirty = true;
}
/** Gives a stat the name, the ids and the pattern (as it is written) of its script. */
function linkStat(stat, { name, ids, raw, saves }) {
    Object.assign(stat, { name, ids, saves });
    if (raw) stat.src = raw;
    for (const id of ids) statById.set(id, stat);
    return stat;
}
/** Whether a message, or its reasoning, is open in SillyTavern's editor. */
const inEditor = (id) => [document.getElementById('curEditTextarea'), ...document.getElementsByClassName('reasoning_edit_textarea')].some(el => el?.closest('.mes')?.getAttribute('mesid') === String(id));

/** The stat a script's runs count on; one no run has linked yet gets what wrapperFor() would give it. */
function statOfInfo(info) {
    const stat = getStat(info.statKey, info);
    if (stat.needle === null) {
        const { needle, redos, safe, calm, probe, watchFrom } = analysisOf(info);
        Object.assign(stat, { needle, redos, safe, calm, probe, watchFrom });
        linkStat(stat, info);
    }
    return stat;
}

// The hooks sit right at the stage boundaries. A stored text holds what the regex scripts made and no other extension's
// hook, which runs on it again (once, not twice). Stored HTML holds what the hooks between the scripts and markdown did
// (they are part of the key, see hooksSig()); those after markdown run on it again.
const HOOK_LAST = Number.MAX_SAFE_INTEGER;
const HOOK_FIRST = Number.MIN_SAFE_INTEGER;
function installPersistHooks() {
    const mf = ctx().messageFormatter;
    if (!mf) return;
    hooksAvailable = true;

    // Before regex: ④ compromise mode for the streamed message; otherwise serve a stored ⑨ or ⑤ result.
    mf.addHook((mes, c) => {
        resetPass();
        displayPass = true;
        queueMicrotask(() => { // should messageFormatting() throw between the hooks, the next task starts clean
            resetPass();
            hitsHeld.length = 0;
        });
        if (c.messageId < 0 || c.isSystem || inert) return mes;
        try {
            passT0 = performance.now();
            const out = beforeRegex(mes, c);
            passTk = performance.now();
            return out;
        } catch (e) {
            fault(t`Serving a stored result`, e);
            resetPass(); // nothing served, nothing stored: the message is formatted as SillyTavern alone would
            displayPass = passVolatile = true;
            return mes;
        }
    }, { stage: mf.stage.BEFORE_REGEX, order: HOOK_LAST });

    function beforeRegex(mes, c) {
        passChName = c.ch_name ?? c.characterName ?? '';
        passMessageId = c.messageId;
        const wantHtml = cfg.htmlMemo;
        const wantPersist = cfg.persist && !c.isReasoning;
        const sp = liveStream();
        if (!sp && c.messageId === streamSkippedMsg) streamSkippedMsg = null; // the streamed message's final render
        if (sp && sp.messageId === c.messageId) { // it changes every tick: ④ or nothing; other messages are served as usual
            // SillyTavern formats the whole reply on every tick: the paragraph cache converts and sanitizes its last
            // paragraph only, whether display scripts rest (④) or not
            streamKey = streamKeyOf(c);
            passLive = c.isReasoning ? 'reasoning' : 'text';
            if (!cfg.streamingSkip) return mes;
            streamSkippedMsg = c.messageId; // see rerenderSkipped()
            const out = cfg.streamingThrottle ? streamPass(mes, c) : mes;
            passRest = passRested = !streamApply;
            return out;
        }
        if (!wantHtml && !wantPersist) return mes;
        // "Auto-save Message Edits" formats the message in the editor at every key, each time another text: nothing is kept
        if (inEditor(c.messageId)) {
            passVolatile = true;
            return mes;
        }
        const context = burstContext();
        const msg = context.chat?.[c.messageId];
        if (!msg) return mes;
        // "Non-markdown strings" with a macro such as {{getvar}}: SillyTavern evaluates it on every conversion, so no key holds it
        if (MACRO.test(String(powerUserSettings?.markdown_escape_strings ?? '').replace(staticMacro, ''))) return mes;
        // SillyTavern prints a chat before CHAT_CHANGED: the chat this pass belongs to is read here
        if (wantPersist) loadPersisted(context);
        const key = keyFor(mes, c, msg, context);
        const id = wantPersist && persistChatKey !== null ? persistIdOf(key) : null;
        // the sanitizer of this pass: keeps nothing for a measurement, nor where the pass turns out volatile (AFTER_MARKDOWN)
        if (wantHtml && cfg.sanitizeMemo && !sanOff) sanPass = { media: mediaSig(context), id, key, store: !measurePass };
        if (wantHtml) {
            const hit = htmlMemo.get(key);
            if (hit) {
                if (id !== null && !measurePass && persistMem.get(id)?.k !== key && hit.value.length <= cfg.persistMaxLen) storePersisted(id, { k: key, h: hit.value, ms: hit.ms }); // ⑤ learns it too
                return serveHtml(hit.value, 'html', hit, c, msg, context.chat);
            }
        }
        if (wantPersist) {
            const e = persistMem.get(id);
            if (e && e.k === key) {
                if (e.h == null) { // a text stored while ⑨ was off: with ⑨ on, the HTML made of it takes its place
                    persistStats.hits++;
                    bypass = true;
                    bypassOld = e.at < statsSince;
                    if (wantHtml && !measurePass) pending = { id, key, input: mes, html: true };
                    return e.same ? mes : String(e.v ?? mes);
                }
                if (wantHtml) { // without ⑨ its HTML is not shown: the message is formatted again
                    persistStats.hits++;
                    return serveHtml(String(e.h), 'persist', e, c, msg, context.chat);
                }
            }
        }
        pending = measurePass ? null : { id, key, input: mes, html: wantHtml };
        return mes;
    }

    // After regex: append ④'s raw tail, or store the computed text for ⑤ (HTML is stored a stage later).
    mf.addHook((mes) => {
        if (passT0 !== null) passT1 = performance.now();
        bypass = bypassOld = false; // the message's own scripts are done: what runs from here is another extension's call
        mdStore = !passVolatile && !measurePass; // the markdown stage next: its conversion may be kept (⑨)
        const tail = streamTail;
        const view = streamView;
        const p = pending; // null after a hit
        hitsHeld.push(htmlHit);
        try {
            ensureShowdownWrapped(); // the markdown stage comes next
            if (htmlHit !== null) return HTML_PLACEHOLDER; // the regex stage got an empty text (serveHtml()): the placeholder goes on
            if (tail !== null) {
                if (view) view.out = mes = mes.replaceAll(LINES_END, '');
                return mes + tail;
            }
            if (p && !p.html) {
                pending = null;
                if (p.id !== null && passVolatile) noteUnstored(passBlockers);
                else if (p.id !== null && mes.length <= cfg.persistMaxLen) storePersisted(p.id, mes === p.input ? { k: p.key, same: 1 } : { k: p.key, v: mes });
            }
            return mes;
        } catch (e) {
            fault(t`The step after the regex scripts`, e);
            pending = null;
            passVolatile = true;
            return tail !== null && htmlHit === null ? mes.replaceAll(LINES_END, '') + tail : mes; // ④'s raw tail still follows the formatted lines
        }
    }, { stage: mf.stage.AFTER_REGEX, order: HOOK_FIRST });
    // a hook of another extension that formatted a message itself has gone through all of ours: the hit it took is put back
    afterRegexHooks = hookListOf(mf.stage.AFTER_REGEX, () => mf.addHook((mes) => {
        if (hitsHeld.length) htmlHit = hitsHeld.pop();
        return mes;
    }, { stage: mf.stage.AFTER_REGEX, order: HOOK_LAST }));
    ownHooks = afterRegexHooks?.slice(-2) ?? []; // added last, one after the other

    // After markdown: serve the ⑨ hit, or store the HTML just made (⑨ in memory, ⑤ in IndexedDB).
    mf.addHook((mes) => {
        const now = performance.now();
        if (paraSplit !== null) { // the paragraph marker comes out before other hooks see the HTML
            const i = mes.indexOf(PARA_MARK);
            if (i >= 0) {
                paraHeadPre = mes.slice(0, i);
                mes = paraHeadPre + mes.slice(i + 1);
            }
        }
        const hit = htmlHit;
        const p = pending;
        const volatile = passVolatile;
        const blockers = passBlockers;
        resetPassKeepTiming();
        if (volatile && sanPass) sanPass.store = false;
        if (passT0 !== null) passT2 = now; // closed by the sanitize wrapper
        if (hit !== null) return hit;
        if (p?.html && volatile) noteUnstored(blockers);
        if (p?.html && !volatile) {
            passKept = p;
            try {
                if (cfg.htmlMemo && keepHtml(p.key, mes)) pipe.htmlStores++;
                if (p.id !== null && cfg.persist && mes.length <= cfg.persistMaxLen) storePersisted(p.id, { k: p.key, h: mes });
            } catch (e) {
                fault(t`Storing a rendered message`, e); // the message itself is shown as made
            }
        }
        return mes;
    }, { stage: mf.stage.AFTER_MARKDOWN, order: HOOK_FIRST });
    wrapSanitize();
    ensureShowdownWrapped();
}

/**
 * "Clear saved results (this chat)": this chat's rows in IndexedDB, and what an older version wrote into the chat file.
 * ⑨ is emptied with them: it would serve the same HTML, and ⑤ would store it again.
 */
async function clearPersistedCache() {
    htmlMemo.clear();
    const { chat, saveChat } = ctx();
    let removed = 0;
    for (const m of chat ?? []) {
        if (m?.extra && Object.hasOwn(m.extra, EXTRA_KEY)) {
            delete m.extra[EXTRA_KEY];
            removed++;
        }
    }
    if (removed && typeof saveChat === 'function') {
        try { await saveChat(); } catch (e) { console.warn('[RegexPerf] saveChat failed', e); }
    }
    return removed + await clearPersistedDb();
}

// ---- Report ----

const INEFFECTIVE_RUNS = 20; // runs without a match that make a script a candidate to disable

/** Milliseconds for display: "0" for what rounds to it, else 2 / 1 / 0 decimals as the value grows. */
const fmtMs = (x) => (Math.abs(x) < 0.005 ? '0' : x.toFixed(Math.abs(x) >= 100 ? 0 : Math.abs(x) >= 10 ? 1 : 2));
const avgMs = (r) => (r.calls ? r.totalMs / r.calls : 0);
/** The prefilter's terms as text: "a" & ("b" | "c"). */
const fmtNeedles = (r) => {
    const terms = r.needle?.terms;
    if (!terms?.length) return undefined;
    const q = (set) => set.map(s => JSON.stringify(s)).join(' | ');
    return terms.map(set => (set.length > 1 && terms.length > 1 ? `(${q(set)})` : q(set))).join(' & ');
};
const avoided = (r) => r.skipped + r.hits + r.streamSkipped + r.bypass;
/**
 * What one more run of a script costs, {run, search} in ms (search: without the replacement, as a run ② skips has no match
 * to replace); null before there was one past its first few, which compile its pattern: with those in the average, a page
 * just opened claimed to have saved more than SillyTavern alone would have spent.
 */
function runCost(r) {
    const runs = r.calls - r.firstRuns;
    if (runs <= 0) return null;
    const run = Math.max(0, r.totalMs - r.firstMs) / runs;
    return { run, search: Math.max(0, run - (r.replMs - r.firstReplMs) / runs) };
}
/**
 * The time the avoided runs would have taken, null when no run tells yet. A script that hardly ran adds nothing: one whose
 * tag is in no message costs next to nothing, and the others' runs say nothing of it. ④ and a stored result (⑨, ⑤) step in
 * before ② and ③ do: of those calls, only the share that ran in the past would have run.
 */
function savedMs(rows) {
    const costs = rows.map(runCost);
    if (!costs.some(Boolean)) return null;
    return rows.reduce((acc, r, i) => {
        if (!costs[i]) return acc;
        const { run, search } = costs[i];
        const ran = r.calls / (r.calls + r.skipped + r.hits || 1);
        return acc + r.skipped * search + (r.hits + (r.streamSkipped + r.bypass) * ran) * run;
    }, 0);
}
/** Whether the script is in use as it ran: not turned off, edited or removed since. */
const isLive = (r) => ensureInfo().live.has(r.key);
const ineffective = (r) => r.calls >= INEFFECTIVE_RUNS && !r.seenMatched && !r.unseen && isLive(r);
/** Like ineffective(), with the texts ② skipped counted as chances too. */
const neverMatched = (r) => r.calls + r.skipped >= INEFFECTIVE_RUNS && !r.seenMatched && !r.unseen && isLive(r);
const NO_CONFLICTS = Object.freeze([]);
let conflictsByLater = null; // later stat -> its conflicts, built once per conflictsRev
let conflictsIndexed = -1;
/** Conflicts in which r is the later script: the map is indexed once per change, not scanned once per row. */
function conflictsOf(r) {
    if (conflictsIndexed !== conflictsRev) {
        conflictsByLater = new Map();
        for (const c of conflicts.values()) {
            const list = conflictsByLater.get(c.later);
            if (list) list.push(c);
            else conflictsByLater.set(c.later, [c]);
        }
        conflictsIndexed = conflictsRev;
    }
    return conflictsByLater.get(r) ?? NO_CONFLICTS;
}
const conflictText = (c) => (c.saved
    ? t`"${c.earlier.name}" takes what "${c.later.name}" looks for out of the message as it is saved: ${c.count} times`
    : c.confirmed ? t`"${c.earlier.name}" runs first and removes what "${c.later.name}" would have matched: ${c.count} times`
        : t`"${c.earlier.name}" runs first and removes the literal "${c.later.name}" looks for: ${c.count} times (match not verified: a long input, or a pattern too costly to run again)`);
const spikeText = (sp) => t`Last spike: ${fmtMs(sp.ms)} ms on ${sp.len} characters, starting ${JSON.stringify(sp.head)}`;
/** What tells a message from the others once a deleted one has shifted the numbers. */
const messageMark = (msg) => (msg ? { size: String(msg.mes).length, text: fnv1a(String(msg.mes)), sent: msg.send_date ? `${msg.send_date} ${msg.name}` : null } : null);
/**
 * The number the message of a spike has now: its old one while the message there is still it (edited or swiped, say),
 * else that of the message with its text. Null when it is gone or unknown, or while another chat is open.
 */
function spikeMessage(sp) {
    if (sp.messageId == null || !sp.of || sp.chat !== persistChatKeyNow()) return null;
    const { size, text, sent } = sp.of;
    const here = messageMark(st.chat?.[sp.messageId]);
    if (here && (here.text === text || (sent && here.sent === sent))) return sp.messageId;
    const at = st.chat?.findIndex?.(msg => String(msg?.mes).length === size && fnv1a(String(msg.mes)) === text) ?? -1; // the size first: a chat's whole text takes a while to hash
    return at < 0 ? null : at;
}
/** " (#12)": that message. */
const spikeMes = (sp) => {
    const id = spikeMessage(sp);
    return id === null ? '' : ` (#${id})`;
};
/** A spike for the JSON report: without its chat's key, which names the character and the chat file. */
const spikeData = (sp) => sp && { ms: sp.ms, len: sp.len, head: sp.head, messageId: spikeMessage(sp) };
const boostText = (n) => t`⑩ slow patterns: ${n} runs in the faster way`;
/** What ⑩ makes of a pattern with a backtracking risk. */
const safeText = (r) => (settings.boost && r.safe ? t`⑩ runs it in an equivalent form without the risk.` : '');
const fastText = (n) => t`⑥ fast path: ${n} runs without SillyTavern's callback`;
/** The macros that keep a script's renders out of ⑤ and ⑨, as the script in use writes them ('' for one no longer in use). */
const changingOf = (r) => ensureInfo().live.get(r.key)?.macros.join(' ') ?? '';
/** The ↻ mark in words: the renders ⑤ and ⑨ could not store because of this script, and the macros to blame. */
function unstoredText(r) {
    const macros = changingOf(r);
    return (macros
        ? t`Uses ${macros}, whose value can change from one render to the next: ⑤ and ⑨ could not store ${r.unstored} renders because of it, and format those messages in full every time they are shown.`
        : t`Its result can change from one render to the next: ⑤ and ⑨ could not store ${r.unstored} renders because of it, and format those messages in full every time they are shown.`);
}
/** The scripts with that mark, for the summary and the report: "Dice ({{random::1::2}}), Mood". */
/** What the scripts in use kept out of ⑤ and ⑨, '' for nothing. */
function unstoredSummary(rows) {
    const by = rows.filter(r => r.unstored > 0 && isLive(r)).sort((a, b) => b.unstored - a.unstored);
    if (!by.length) return '';
    const n = Math.min(pipe.unstored, by.reduce((acc, r) => acc + r.unstored, 0)); // a render can have several of them
    const names = by.map((r) => {
        const macros = changingOf(r);
        return macros ? `${r.name} (${macros})` : r.name;
    }).join(', ');
    return t`⑤ and ⑨ stored nothing for ${n} renders, which are formatted in full every time: a macro whose value can change is used by ${names}`;
}
/**
 * Rows that never ran nor were skipped are left out of the table. With ① off, a script ⑧ turned off keeps its row, as does
 * one ⑪ found in the last session, while a script, on or off, still has that pattern.
 */
const active = (r) => (r.tripped && (!r.froze || isLive(r) || r.ids.some(id => ensureInfo().off.has(id)))) || r.calls + avoided(r) + r.fused + r.unstored > 0;
const badge = (text, title, cls = '', attrs = '') => ` <span class="rpk-badge interactable${cls ? ' ' + cls : ''}" role="button" tabindex="0"${attrs} title="${esc(title)}">${text}</span>`;
/** A clickable icon of the panel: a button to screen readers, focusable, and Enter clicks it (SillyTavern's .interactable). */
const icon = (cls, title) => `<span class="${cls} interactable" role="button" tabindex="0" title="${esc(title)}"></span>`;
/** The older spikes, for the ⚡ tooltip, and where a click goes. */
const spikeHistory = (r, id) => r.spikes.slice(1, 5).map(sp => '\n' + t`${fmtMs(sp.ms)} ms on ${sp.len} characters` + spikeMes(sp)).join('')
    + (id !== null ? '\n' + t`Click to scroll to message #${id}` : '');
/** A row's warnings: words for the report, or badges for the panel. */
function warnings(r, badges = false) {
    const conflicted = conflictsOf(r);
    const stress = stressOf(r);
    const tried = stress?.len ? '\n' + t`Stress test: ${stressRun(stress)}` : '';
    const spikeId = badges && r.spike ? spikeMessage(r.spike) : null;
    return [
        r.redos.severity === 'exp' && (badges ? badge('(a+)+', [t`Exponential backtracking: ${redosReason(r.redos)}. ${redosSuggestion(r.redos)}`, safeText(r)].filter(Boolean).join('\n') + tried) : t`exponential backtracking (${redosReason(r.redos)})`),
        r.redos.severity === 'poly' && (badges ? badge('a*a*', t`Polynomial backtracking: ${redosReason(r.redos)}. ${redosSuggestion(r.redos)}` + tried) : t`polynomial backtracking (${redosReason(r.redos)})`),
        stress?.slow && (badges ? badge('stress', tried.trim()) : t`over ${STRESS_MS} ms in the stress test`),
        r.fused > 0 && (badges ? badge('fuse', t`${r.fused} inputs over ${settings.fuseLen} characters were skipped by the fuse`) : t`fused`),
        r.tripped && (badges ? badge('off', r.froze ? t`Froze the page: off until you turn it back on or edit its pattern. Click to turn it back on.` : t`Turned off by the circuit breaker: ${r.slowRuns} runs took over ${settings.breakerMs} ms. Click to turn it back on.`, 'rpk-undo', ` data-trip="${r.tripId}"`) : r.froze ? t`froze the page` : t`breaker`),
        r.maxMs > SPIKE_MS && (badges ? badge('⚡', t`One run took ${fmtMs(r.maxMs)} ms (more than ${SPIKE_MS} ms)` + (r.spike ? '\n' + spikeText(r.spike) + spikeHistory(r, spikeId) : ''), 'rpk-spike', spikeId !== null ? ` data-mesid="${spikeId}"` : '') : t`spike`),
        conflicted.length > 0 && (badges ? badge('⇅', conflicted.map(conflictText).join('\n')) : t`order conflict`),
        r.unstored > 0 && (badges ? badge('↻', unstoredText(r)) : t`not stored`),
        ineffective(r) && (badges ? badge('∅', t`Ran ${r.calls} times without ever matching: consider turning it off`) : t`no match`),
    ].filter(Boolean);
}

function buildSummary() {
    const { counts, invalid } = ensureInfo();
    const rows = [...stats.values()].filter(active).sort((a, b) => b.totalMs - a.totalMs || avoided(b) - avoided(a));
    const sum = (key) => rows.reduce((acc, r) => acc + r[key], 0);
    const total = sum('totalMs');
    const skipped = sum('skipped');
    const hits = sum('hits');
    const streamSkipped = sum('streamSkipped');
    const top = rows.find(r => r.calls > 0 && isLive(r)); // what the advice is about: scripts in use
    const { chat } = ctx();
    const persist = hooksAvailable ? { entries: persistMem.size, bytes: persistMemBytes, dbRows: persistDbRows, dbBytes: persistDbBytes, maxMB: settings.persistDbMaxMB, loaded: persistLoaded, pending: persistPending.size + persistInFlight + persistForgetting, available: !persistDbFailed } : null;
    return {
        counts,
        invalid,
        rows,
        total,
        calls: sum('calls'),
        skipped,
        hits,
        streamSkipped,
        skips: rows.reduce((acc, r) => acc + avoided(r), 0),
        bypass: sum('bypass'),
        htmlBypass: sum('htmlBypass'),
        fast: sum('fast'),
        boosted: sum('boosted'),
        prep: prepSummary(),
        live: liveSummary(),
        saved: savedMs(rows),
        ineffective: rows.filter(ineffective).map(r => r.name),
        unstored: unstoredSummary(rows),
        chatLen: chat?.length ?? 0,
        top,
        topShare: top && total > 0 ? top.totalMs / total * 100 : 0,
        usage: t`③ memory cache: ${memoLru.size} entries, ${(memoBytes / MB).toFixed(1)} of ${settings.memoMaxMB} MB`
            + (hooksAvailable ? '. ' + t`⑨ HTML cache: ${htmlMessages()} messages, ${(htmlMemo.bytes / MB).toFixed(1)} of ${settings.htmlMemoMaxMB} MB` : '')
            + (persist && settings.persist ? '. ' + t`⑤ saved results: ${persist.entries} of this chat, ${(persist.dbBytes / MB).toFixed(1)} of ${settings.persistDbMaxMB} MB in all chats` : ''),
        persist,
        pipe: pipelineSummary(),
        feel: { ...feel },
    };
}

/** The last reply's preparation (see genPrep), null before one: the time, the runs, what ② and ③ avoided, the slowest scripts. */
function prepSummary() {
    const p = genPrep;
    if (!p.runs && !p.avoided) return null;
    const slowest = [...p.byStat].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([stat, ms]) => ({ name: stat.name, ms }));
    return { ms: p.ms, runs: p.runs, avoided: p.avoided, slowest };
}
const prepText = (p) => t`Last reply's prompt and save: regex ${fmtMs(p.ms)} ms over ${p.runs} runs, ${p.avoided} avoided by ② and ③`
    + (p.slowest.length && p.ms > 0 ? '; ' + t`slowest: ${p.slowest[0].name} (${fmtMs(p.slowest[0].ms)} ms)` : '');

/** The last reply's updates on screen (see genLive), null before one that streamed. */
function liveSummary() {
    const { updates, ms, maxMs, lastMs, from, last } = genLive;
    if (!updates) return null;
    const streamMs = last - from; // from the first update to the last: the time of all but the last one falls in it
    return { updates, ms, maxMs, streamMs, share: updates >= LIVE_UPDATES && streamMs > 0 ? (ms - lastMs) / streamMs : null };
}
const LIVE_UPDATES = 5; // fewer say nothing of a stream: a server can send a whole reply at once
const LIVE_SHARE = 0.25; // of a streamed reply's time spent on formatting it: the page has little left for anything else
const liveText = (l) => t`Last reply on screen: formatted ${l.updates} times while it streamed, ${fmtMs(l.ms / l.updates)} ms each (${fmtMs(l.maxMs)} ms at most)`
    + (l.share === null ? '' : ', ' + t`${Math.round(l.share * 100)}% of the time it took`)
    + (l.share >= LIVE_SHARE ? '. ' + t`A lower "Streaming FPS" (User Settings) means fewer updates` + (settings.streamingSkip ? '' : ', ' + t`turning ④ on rests the display scripts meanwhile`) : '');

/** The display pipeline since the stats were reset: stage times and shares, ⑨ hits and what they saved. */
function pipelineSummary() {
    const full = pipe.passes - pipe.htmlHits;
    const total = pipeTotal();
    const pct = (ms) => (total > 0 ? Math.round(ms / total * 100) : 0);
    return {
        available: hooksAvailable,
        passes: pipe.passes,
        full,
        hookMs: pipe.hookMs, regexMs: pipe.regexMs, markdownMs: pipe.markdownMs, sanitizeMs: pipe.sanitizeMs, totalMs: total,
        hookPct: pct(pipe.hookMs), regexPct: pct(pipe.regexMs), markdownPct: pct(pipe.markdownMs), sanitizePct: pct(pipe.sanitizeMs),
        htmlHits: pipe.htmlHits,
        savedHits: pipe.savedHits,
        htmlStores: pipe.htmlStores,
        htmlSavedMs: Math.max(0, pipe.htmlSavedMs),
        rested: pipe.rested, // updates of a streamed reply whose scripts ④ rested: in none of the figures above
        unstored: pipe.unstored, // renders ⑨ or ⑤ would have stored, had no script with a changing macro been in them
        paragraph: { passes: pipe.paraPasses, hits: pipe.paraHits, fallbacks: pipe.paraFallbacks },
        sanitized: { hits: pipe.sanHits, fallbacks: pipe.sanFallbacks, off: sanOff }, // ⑨'s kept sanitized HTML
        markdown: { hits: pipe.mdHits, fallbacks: pipe.mdFallbacks, off: mdOff }, // ⑨'s kept markdown conversions
        converterWrapped: showdownWrapped, // the ⑨ placeholder and the ④ paragraph cache need the converter's makeHtml wrapped
        avgPassMs: avgPassMs(),
        loadMs: pipe.loadMs,
        light: adaptiveLight && settings.adaptive && settings.profiler,
    };
}
/** The fail-safe's count in words, with the first error. */
const faultText = () => (inert
    ? t`⚠ Stopped after ${faultLog.count} internal errors: SillyTavern runs as without this extension until the page is reloaded. First: ${faultLog.first.where}: ${faultLog.first.message}`
    : t`⚠ Internal errors: ${faultLog.count}, each handled as SillyTavern alone would. First: ${faultLog.first.where}: ${faultLog.first.message}`);
const pipeText = (p) => t`Display renders timed: ${p.full}, ${fmtMs(p.totalMs)} ms: regex ${p.regexPct}%, markdown ${p.markdownPct}%, sanitizing ${p.sanitizePct}%, this extension's own lookups ${p.hookPct}%`;
const htmlText = (p) => t`Renders shown from stored HTML: ${p.htmlHits} (⑨ ${p.htmlHits - p.savedHits}, ⑤ ${p.savedHits}), about ${fmtMs(p.htmlSavedMs)} ms saved`
    + (p.sanitized.hits ? ' ' + t`(sanitizing reused ${p.sanitized.hits} times)` : '') + (p.sanitized.off ? ' ' + t`(sanitized HTML no longer reused this session: a result differed)` : '')
    + (p.markdown.hits ? ' ' + t`(markdown conversions reused ${p.markdown.hits} times)` : '') + (p.markdown.off ? ' ' + t`(markdown conversions no longer reused this session: a result differed)` : '');
const paraText = (p) => t`④ paragraph cache: ${p.paragraph.hits} streaming renders reused the finished paragraphs' HTML and converted the last paragraph only (${p.paragraph.passes} renders were split)`
    + (p.paragraph.fallbacks ? ' ' + t`(${p.paragraph.fallbacks} messages went back to whole renders)` : '');
/** The stutter figures in words: late frames, long tasks and the display renders inside them. */
function feelText(f) {
    const parts = [];
    if (f.frames) parts.push(t`frames late during a generation: ${f.dropped} of ${f.frames} (${f.frozen} freezes over 100 ms)`);
    if (f.longTasks) parts.push(t`tasks over 50 ms: ${f.longTasks} (${f.longTasks100} over 100 ms, ${fmtMs(f.longTaskMs)} ms blocked, ${f.streamLongTasks} during a generation)`);
    if (f.longTasks && f.lastLongTask) parts.push(t`display renders inside those tasks: ${fmtMs(f.longTaskPipeMs)} ms of ${fmtMs(f.longTaskMs)} ms; the latest task: ${fmtMs(f.lastLongTask.pipeMs)} ms of ${fmtMs(f.lastLongTask.ms)} ms (the rest: SillyTavern's DOM work and layout, other extensions, and this extension's own storage and panel work)`);
    return parts.join('; ');
}

// ---- ⑤ storage: IndexedDB ----

// One row per displayed message: id = chat key + "\0" + its key up to the | (the hash and length of its text, its placement
// and speaker), value = {id, chat, k (the whole key), h (HTML; ms: how long it took; s, sk: its sanitized form and that one's
// key) | v (text) | same, at, n (estimated bytes)}. The hooks are synchronous, so a chat's
// rows are read into persistMem when it opens; stores reach memory at once and IndexedDB in one transaction a moment
// later. Beyond persistDbMaxMB (all chats) the oldest rows go first.
const DB_NAME = 'regex_perf_kit';
const DB_STORE = 'results';
const FLUSH_MS = 200;
let persistDb = null;
let persistDbOpening = null; // the opening promise
let persistCount = null; // the count of the rows in it under way (a promise): what writes waits for it
let persistDbFailed = false; // IndexedDB could not be opened in this browser
let persistDbBytes = 0; // estimated size of all rows, all chats (counted at the first open, kept up to date)
let persistDbRows = 0;
let persistChatKey = null; // the chat persistMem holds, null when no chat is open
const persistMem = new Map(); // this chat's rows by id
let persistMemBytes = 0;
const persistPending = new Map(); // rows waiting for the next flush, by id
let persistFlushTimer = 0;
let persistInFlight = 0; // rows of the running flush (the JSON's `pending` counts them)
const persistBlind = new Set(); // ids stored before the chat's rows were read: an older row of theirs may be counted still
let dbJobs = Promise.resolve();
/** Runs a job that writes to the database after the ones before it: none counts rows another one is changing. */
const inTurn = (job) => (dbJobs = dbJobs.then(job, job));
let persistForgetting = 0; // deletions of deleted chats' rows under way (counted in `pending` too, see forgetChats())
let persistLoaded = true; // this chat's rows have been read (or there is nothing to read)
let persistRead = null; // the read of this chat's rows (a promise)
let persistShown = null; // the read of those it is about to show, in a long chat (a promise; see shownIds())
let persistEvicting = false; // evictPersisted() at work: reads wait for it
let persistLastAt = 0; // `at` is strictly increasing, so rows of the same millisecond still age in order
let persistLoadGen = 0; // bumped by every read and clear, so an overtaken read puts nothing back
const countDb = (bytes, rows) => {
    persistDbBytes += bytes;
    persistDbRows += rows;
};

const idbDone = (req) => new Promise((ok, no) => { req.onsuccess = () => ok(req.result); req.onerror = () => no(req.error); });
/** Walks a key cursor request; each(cursor) returning false stops the walk. */
const eachKey = (req, each) => new Promise((ok, no) => {
    req.onsuccess = () => {
        const cur = req.result;
        if (!cur || each(cur) === false) return ok();
        cur.continue();
    };
    req.onerror = () => no(req.error);
});
const txDone = (tx) => new Promise((ok, no) => { tx.oncomplete = () => ok(); tx.onerror = (e) => no(e.target.error); tx.onabort = () => no(tx.error); });
/** The results store in a new transaction, which is store.transaction. */
const storeOf = (db, mode = 'readonly') => db.transaction(DB_STORE, mode).objectStore(DB_STORE);

/** Opens (and on first use creates) the database; resolves to null where IndexedDB is unavailable. */
function openPersistDb() {
    if (persistDb) return Promise.resolve(persistDb);
    if (persistDbOpening) return persistDbOpening;
    persistDbOpening = (async () => {
        try {
            const req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = () => {
                const store = req.result.createObjectStore(DB_STORE, { keyPath: 'id' });
                store.createIndex('chat', 'chat');
                store.createIndex('age', ['at', 'n']); // a key cursor gives sizes oldest first without reading rows
            };
            const db = persistDb = await idbDone(req);
            db.onclose = () => { persistDb = persistDbOpening = null; }; // the browser closed it: opened again on the next use
            db.onversionchange = () => {
                db.close();
                db.onclose();
            };
            persistCount = measurePersistDb(db); // not in the way of a chat's rows: it goes through those of every chat
            return db;
        } catch (e) {
            persistDbFailed = true;
            persistDbBytes = persistDbRows = 0; // what was counted ahead of the opening is never written
            console.warn('[RegexPerf] ⑤ IndexedDB is not available: results are kept only while a chat is open', e);
            return null;
        }
    })();
    return persistDbOpening;
}

/** Sums the stored rows' sizes from the index keys, with the rows still pending in place of their older versions. */
async function measurePersistDb(db) {
    let bytes = 0;
    let rows = 0;
    const older = new Map(); // id of a pending row -> the size of the one it replaces, if any
    try {
        await eachKey(storeOf(db).index('age').openKeyCursor(), ({ key: [, n] }) => {
            bytes += n;
            rows++;
        });
        for (let ids; (ids = [...persistPending.keys()].filter(id => !older.has(id))).length;) { // some can come meanwhile
            const store = storeOf(db);
            await Promise.all(ids.map(async (id) => { older.set(id, (await idbDone(store.get(id)))?.n); }));
        }
    } catch { /* an unreadable store counts as empty */ }
    if (db !== persistDb) return; // closed meanwhile: counted again when it is opened
    for (const [id, row] of persistPending) {
        const was = older.get(id);
        bytes += row.n - (was ?? 0);
        if (was === undefined) rows++;
    }
    persistBlind.clear();
    persistDbBytes = bytes;
    persistDbRows = rows;
    statsDirty = true;
}

/** The current chat as ⑤ keys it (character avatar or group id + chat id), or null without an open chat. */
function persistChatKeyNow(context = ctx()) {
    const { chatId, groupId, characterId, characters } = context;
    if (!chatId) return null;
    return groupId ? `g:${groupId}:${chatId}` : `c:${characters?.[characterId]?.avatar ?? characterId}:${chatId}`;
}

/** ⑤'s row id for a message: the chat, then its key up to the |. */
function persistIdOf(key) {
    return persistChatKey + '\u0000' + key.slice(0, key.indexOf('|'));
}

const READ_FIRST_FROM = 500; // messages
const READ_REST_MS = 1000;
/**
 * The row ids of the messages SillyTavern prints when it opens this chat. Reading a chat's rows takes about 0.1 ms each:
 * with thousands, waiting for all of them costs the opening more than they save, so a long chat's last messages come
 * first and the rest after they are on screen. Empty for a shorter chat, and for a group's, whose messages come later.
 */
function shownIds(chatKey) {
    const count = powerUserSettings?.chat_truncation;
    if (!count || st.chat.length < READ_FIRST_FROM) return [];
    return st.chat.slice(-count).map((msg) => {
        const text = String(msg.extra?.display_text || msg.mes || '');
        return chatKey + '\u0000' + messageIdOf(text, placementOf(msg.is_user, msg), msg.name);
    });
}

/**
 * Reads the current chat's rows into persistMem, unless that chat is already read or being read. Called right before
 * SillyTavern prints a chat (readBeforePrint()), at a display pass, at CHAT_CHANGED and when ⑤ is switched (off: nothing
 * is read or kept in memory).
 */
function loadPersisted(context) {
    const chatKey = hooksAvailable && settings.persist ? persistChatKeyNow(context) : null;
    if (chatKey === persistChatKey) return;
    persistChatKey = chatKey;
    persistMem.clear();
    persistMemBytes = 0;
    persistLoaded = chatKey === null;
    if (chatKey === null) return;
    const gen = ++persistLoadGen;
    const stale = () => persistChatKey !== chatKey || gen !== persistLoadGen;
    const keep = (rows) => {
        for (const row of rows) {
            if (persistMem.has(row.id)) { // stored again during the read: the new row replaced it in the database
                if (persistBlind.delete(row.id)) countDb(-row.n, -1);
                continue;
            }
            persistMem.set(row.id, row);
            persistMemBytes += row.n;
        }
    };
    let shown;
    persistShown = new Promise(ok => { shown = ok; });
    persistRead = (async () => {
        const db = await openPersistDb();
        if (stale()) return;
        if (db) {
            try {
                const ids = shownIds(chatKey);
                if (ids.length) {
                    const store = storeOf(db);
                    const first = (await Promise.all(ids.map(id => idbDone(store.get(id))))).filter(Boolean);
                    if (stale()) return;
                    keep(first);
                    if (first.length * 4 > ids.length * 3) { // else their texts are not what is formatted (another extension's hook): all are read
                        shown();
                        await new Promise(ok => setTimeout(ok, READ_REST_MS));
                        if (stale()) return;
                    }
                }
                const rows = await idbDone(storeOf(db).index('chat').getAll(chatKey));
                if (stale()) return;
                keep(rows);
            } catch (e) { console.warn('[RegexPerf] ⑤ could not read the stored results', e); }
        }
        persistLoaded = true;
        statsDirty = true;
    })();
}

const READ_WAIT_MS = 500;
/**
 * SillyTavern announces a chat it has fetched right before it prints it, and waits for the listeners: the chat's rows are
 * read by then, so the first render is served from them (a database that does not answer holds it up READ_WAIT_MS at
 * most, one busy dropping old results not at all). The renders from here on are the opening of a chat, whatever was
 * rendered just before (a reply that streamed).
 */
async function readBeforePrint() {
    passLastEnd = lastCall = -Infinity;
    loadPersisted();
    if (!persistLoaded && !persistEvicting) await Promise.race([persistRead, persistShown, new Promise(ok => setTimeout(ok, READ_WAIT_MS))]);
}

/** Keeps a message's result: in memory at once, in IndexedDB at the next flush. */
function storePersisted(id, fields) {
    const at = persistLastAt = Math.max(Date.now(), persistLastAt + 1);
    const row = { id, chat: persistChatKey, at, n: 0, ...fields };
    row.n = (id.length + row.k.length + (row.h?.length ?? 0) + (row.v?.length ?? 0) + (row.s?.length ?? 0) + (row.sk?.length ?? 0) + 40) * 2;
    const old = persistMem.get(id);
    persistMem.set(id, row);
    persistMemBytes += row.n - (old?.n ?? 0);
    if (old?.k !== row.k) persistStats.stores++; // the sanitized HTML joins its message's row: one result
    if (persistDbFailed) return; // without IndexedDB the row lives as long as the chat is open
    const counted = persistPending.get(id) ?? old; // (a chat left and opened again: its rows can still wait for the flush)
    if (!counted && !persistLoaded) persistBlind.add(id);
    countDb(row.n - (counted?.n ?? 0), counted ? 0 : 1);
    persistPending.set(id, row);
    if (!persistFlushTimer) persistFlushTimer = setTimeout(flushPersisted, FLUSH_MS);
}

/** Writes the pending rows in one transaction, then drops the oldest rows while the store is over its size limit. */
const flushPersisted = () => inTurn(async () => {
    persistFlushTimer = 0;
    const db = await openPersistDb();
    await persistCount;
    if (db && db !== persistDb) { // closed meanwhile (deleted by another tab, say): the next flush opens it again
        persistFlushTimer ||= setTimeout(flushPersisted, FLUSH_MS);
        return;
    }
    if (!db) {
        persistPending.clear();
        statsDirty = true;
        return;
    }
    const rows = [...persistPending.values()];
    persistPending.clear();
    persistInFlight += rows.length;
    try {
        if (rows.length) {
            try {
                const store = storeOf(db, 'readwrite');
                for (const row of rows) {
                    // stored before its chat's rows were read: the one it replaces is counted too
                    if (persistBlind.delete(row.id)) store.get(row.id).onsuccess = ({ target: { result: older } }) => { if (older) countDb(-older.n, -1); };
                    store.put(row);
                }
                await txDone(store.transaction);
            } catch (e) {
                console.warn('[RegexPerf] ⑤ could not store the results', e);
                await afterFailedFlush(db, rows, e?.name === 'QuotaExceededError');
            }
        }
        const limit = settings.persistDbMaxMB * MB;
        if (persistDbBytes > limit) await evictPersisted(db, limit * 0.9);
    } finally {
        persistInFlight -= rows.length;
        statsDirty = true;
    }
});

/**
 * Rows that were not written: they were counted when they were stored, so the store is measured again. Out of the browser's
 * storage (full), the older half of the rows makes room for later ones; with none left, ⑤ keeps results in memory only.
 */
async function afterFailedFlush(db, rows, full) {
    for (const row of rows) {
        if (persistMem.get(row.id) !== row) continue;
        persistMem.delete(row.id);
        persistMemBytes -= row.n;
    }
    await measurePersistDb(db);
    if (!full) return;
    if (persistDbRows > persistPending.size) {
        await evictPersisted(db, persistDbBytes / 2);
    } else {
        persistDbFailed = true;
        persistPending.clear();
        persistDbBytes = persistDbRows = 0;
    }
}

/** Deletes rows oldest first (all chats) until the store is down to target bytes. */
async function evictPersisted(db, target) {
    persistEvicting = true;
    try {
        const store = storeOf(db, 'readwrite');
        await eachKey(store.index('age').openKeyCursor(), (cur) => {
            if (persistDbBytes <= target) return false;
            store.delete(cur.primaryKey);
            countDb(-cur.key[1], -1);
            const mine = persistMem.get(cur.primaryKey);
            if (mine && mine.at === cur.key[0]) { // a newer row in memory is pending and will be written again
                persistMem.delete(cur.primaryKey);
                persistMemBytes -= mine.n;
            }
        });
        await txDone(store.transaction);
    } catch (e) {
        console.warn('[RegexPerf] ⑤ could not drop old results', e);
    } finally {
        persistEvicting = false;
    }
}

/** Deletes this chat's rows, also while ⑤ is off; how many there were. */
async function clearPersistedDb() {
    const chatKey = hooksAvailable ? persistChatKeyNow() : null;
    if (chatKey === null) return 0;
    const ids = new Set();
    for (const [id, row] of persistPending) if (row.chat === chatKey) ids.add(id); // another chat's rows may be pending too
    for (const id of ids) persistPending.delete(id);
    forgetMemory(chatKey, ids);
    await inTurn(async () => {
        const db = await openPersistDb();
        await persistCount;
        if (!db) return;
        try {
            const store = storeOf(db, 'readwrite');
            await eachKey(store.index('chat').openKeyCursor(IDBKeyRange.only(chatKey)), ({ primaryKey: id }) => {
                ids.add(id);
                store.delete(id);
            });
            await txDone(store.transaction);
            await measurePersistDb(db);
        } catch (e) { console.warn('[RegexPerf] ⑤ could not clear the stored results', e); }
    });
    statsDirty = true;
    return ids.size;
}
/** Drops the open chat's rows from memory if it is this one, adding their ids; a read still running puts nothing back. */
function forgetMemory(chatKey, ids = null) {
    if (chatKey !== persistChatKey) return;
    if (ids) for (const id of persistMem.keys()) ids.add(id);
    persistLoadGen++;
    persistLoaded = true;
    persistMem.clear();
    persistMemBytes = 0;
}

/**
 * Deletes the rows of every chat whose key passes match, for SillyTavern's deletion events: a deleted chat's rows would
 * otherwise stay until the size limit pushed them out. The events do not wait for it (SillyTavern awaits its
 * listeners); the database is not created for it when ⑤ never opened it.
 */
async function forgetChats(match) {
    if (!hooksAvailable || (!persistDb && !settings.persist)) return;
    persistForgetting++;
    try {
        let changed = false;
        for (const [id, row] of persistPending) {
            if (!match(row.chat)) continue;
            persistPending.delete(id);
            changed = true;
        }
        if (persistChatKey !== null && match(persistChatKey)) forgetMemory(persistChatKey);
        await inTurn(async () => {
            const db = await openPersistDb();
            await persistCount;
            if (!db) return;
            const keys = [];
            await eachKey(storeOf(db).index('chat').openKeyCursor(null, 'nextunique'), (cur) => { if (match(cur.key)) keys.push(cur.key); });
            if (keys.length) {
                const store = storeOf(db, 'readwrite');
                for (const key of keys) store.delete(IDBKeyRange.bound(key + '\u0000', key + '\u0000\uffff')); // a row's id starts with its chat's key
                await txDone(store.transaction);
            }
            if (changed || keys.length) await measurePersistDb(db);
        });
    } catch (e) {
        console.warn('[RegexPerf] ⑤ could not drop the results of a deleted chat', e);
    } finally {
        persistForgetting--;
        statsDirty = true;
    }
}
const CLEAN_WAIT_MS = 1000;
/**
 * SillyTavern's "clean" hook (manifest.json): the extension manager's clean-up button, or its box when the extension is
 * deleted. Deletes the database and the settings; SillyTavern saves its settings and reloads the page after it. It waits
 * for a hook for 5 s at most, and another tab can hold up the deletion of the database: the rows are deleted first.
 */
export async function cleanUp() {
    settings.persist = false; // no longer among SillyTavern's settings: nothing is stored again before the reload
    clearTimeout(persistFlushTimer);
    persistPending.clear();
    endFreezeGuard();
    await inTurn(async () => {
        const db = await openPersistDb();
        await persistCount;
        if (!db) return;
        try {
            const store = storeOf(db, 'readwrite');
            store.clear();
            await txDone(store.transaction);
            db.close();
            persistDb = persistDbOpening = null;
            await Promise.race([idbDone(indexedDB.deleteDatabase(DB_NAME)), new Promise(ok => setTimeout(ok, CLEAN_WAIT_MS))]);
        } catch (e) { console.warn('[RegexPerf] ⑤ could not delete the database', e); }
    });
    delete extensionSettings.regex_perf_kit;
}

/** The match for forgetChats() of a SillyTavern deletion event's chat name (character chats: c:, group chats: g:). */
const chatNamed = (prefix, name) => {
    const tail = ':' + String(name).replace(/\.jsonl$/, '');
    return (key) => key.startsWith(prefix) && key.endsWith(tail);
};

let measured = null; // last "Measure on this chat" result
const rowMeasures = new Map(); // stat -> {with, without}
let measuredChat = null; // the chat (⑤'s key) the two above belong to: when another chat opens they are dropped

const SLOWEST_MESSAGES = 5;
const slowestText = (m) => t`Slowest messages (features off): ${m.slowest.map(x => t`#${x.i} (${x.len} chars) ${fmtMs(x.ms)} ms`).join(', ')}`;
const measureText = (m) => t`This chat (${m.messages} messages on screen): ${fmtMs(m.off)} ms with the features off, ${fmtMs(m.on)} ms on — ${fmtMs(m.off - m.on)} ms saved (${m.off > 0 ? Math.round((m.off - m.on) / m.off * 100) : 0}%)`;
/** The table's columns, in the text report and the CSV. */
const reportHeader = () => t`Rank | Script | Runs | Total ms | Avg ms | Max ms | Replacer ms | Matched | Changed | Skips | Hits | Stream skips | Literal | Min length | Warnings`;

/** "global 3/40, preset 2/8, scoped 0/0": active/total per script origin. */
const typeCounts = (c) => {
    const [g, p, s] = ['global', 'preset', 'scoped'].map(k => c.types[k] ?? { active: 0, total: 0 });
    return [t`global ${g.active}/${g.total}`, t`preset ${p.active}/${p.total}`, t`scoped ${s.active}/${s.total}`].join(', ');
};

function buildReportText() {
    const s = buildSummary();
    const c = s.counts;
    const lines = [
        t`Regex Perf Kit report (${new Date().toLocaleString()})`,
        t`Since: ${new Date(statsSince).toLocaleTimeString()} / chat messages: ${s.chatLen}`,
        t`Scripts: ${c.total} total, ${c.active} active (${typeCounts(c)}), no literal ${c.noNeedle}, backtracking risk ${c.redos} (exponential ${c.redosExp})`,
        t`Ran ${s.calls} times / ${fmtMs(s.total)} ms total | skipped ${s.skips - s.bypass} (prefilter ${s.skipped}, cache hits ${s.hits}, streaming ${s.streamSkipped}) | persistent cache bypasses ${s.bypass - s.htmlBypass} (hits ${persistStats.hits}, stored ${persistStats.stores})`
            + (hooksAvailable ? ' | ' + t`HTML cache bypasses ${s.htmlBypass}` : ''),
        s.saved !== null
            ? t`Estimated time saved: ≈${fmtMs(s.saved)} ms (${s.skips} skipped runs, each at what it would have cost)`
            : t`Estimated time saved: not available yet (no measured runs)`,
        s.usage,
    ];
    if (faultLog.count) lines.push(faultText());
    if (s.fast) lines.push(fastText(s.fast));
    if (s.boosted) lines.push(boostText(s.boosted));
    if (s.prep) lines.push(prepText(s.prep));
    if (s.live) lines.push(liveText(s.live));
    if (s.pipe.available && s.pipe.passes) {
        if (s.pipe.full) lines.push(pipeText(s.pipe));
        if (s.pipe.htmlHits) lines.push(htmlText(s.pipe));
        if (s.pipe.paragraph.passes) lines.push(paraText(s.pipe));
        if (s.pipe.light) lines.push(t`The regex stage is under 2% of the renders: the profiler times 1 run in 64 (adaptive).`);
    }
    const felt = feelText(s.feel);
    if (felt) lines.push(t`Stutter: ${felt}`);
    if (s.pipe.loadMs) lines.push(t`Opening this chat rendered for ${fmtMs(s.pipe.loadMs)} ms`);
    if (measured) lines.push(...[measureText(measured), measureChange(measured), slowestText(measured), ...measureVerdict(measured)].filter(Boolean));
    if (s.top) lines.push(t`#1 "${s.top.name}" takes ${s.topShare.toFixed(0)}% of the total time`);
    if (s.ineffective.length) lines.push(t`Candidates to disable (ran ${INEFFECTIVE_RUNS}+ times, never matched): ${s.ineffective.join(', ')}`);
    if (s.unstored) lines.push(s.unstored);
    lines.push('', reportHeader());
    s.rows.forEach((r, i) => {
        lines.push(`${i + 1} | ${r.name} | ${r.calls} | ${fmtMs(r.totalMs)} | ${fmtMs(avgMs(r))} | ${fmtMs(r.maxMs)} | ${fmtMs(r.replMs)} | ${r.matched} | ${r.changed} | ${r.skipped} | ${r.hits} | ${r.streamSkipped} | ${fmtNeedles(r) ?? '- (' + needleReason(r) + ')'} | ${r.needle?.minLen || '-'} | ${warnings(r).join(', ')}`);
    });
    if (conflicts.size) {
        lines.push('', t`Order conflicts (an earlier script removed what a later one looks for)`);
        for (const c of conflicts.values()) lines.push(t`${conflictText(c)}, e.g. ${JSON.stringify(c.sample)}`);
    }
    const stress = stressLines();
    if (stress.length) lines.push('', ...stress);
    const spikes = s.rows.filter(r => r.spike);
    if (spikes.length) {
        lines.push('', t`Spikes (newest run over ${SPIKE_MS} ms per script)`);
        for (const r of spikes) {
            lines.push(`${r.name}: ${spikeText(r.spike)}` + spikeMes(r.spike));
            for (const sp of r.spikes.slice(1)) lines.push(`  ${fmtMs(sp.ms)} ms / ${sp.len}` + spikeMes(sp));
        }
    }
    const risks = s.rows.filter(r => r.redos.kind);
    if (risks.length) {
        lines.push('', t`Backtracking risks (the pattern's shape, as the analyzer reads it)`);
        for (const r of risks) {
            const sev = r.redos.severity === 'exp' ? t`exponential` : r.redos.severity === 'poly' ? t`polynomial` : null;
            lines.push(`${r.name}: ${sev ? `${sev}: ${redosReason(r.redos)}. ${redosSuggestion(r.redos)}` : redosReason(r.redos)} ${safeText(r)}`.trimEnd());
        }
    }
    if (s.invalid.length) {
        lines.push('', t`Invalid patterns (${s.invalid.length})`);
        for (const i of s.invalid) lines.push(`${i.name}: ${i.error}`);
    }
    const lint = lintRows();
    if (lint.length) {
        lines.push('', t`Lint (${lint.length})`);
        for (const row of lint) lines.push(`${row.info.name}: ${row.text}`);
    }
    return lines.join('\n');
}

/** The report as data (English keys), for /regexperf json and the JSON copy. */
function buildReportData() {
    const s = buildSummary();
    return {
        generatedAt: new Date().toISOString(),
        since: new Date(statsSince).toISOString(),
        chatMessages: s.chatLen,
        scripts: { ...s.counts, infoBuilds },
        totals: { calls: s.calls, totalMs: s.total, skipped: s.skipped, hits: s.hits, streamSkipped: s.streamSkipped, bypass: s.bypass, htmlBypass: s.htmlBypass, fastRuns: s.fast, boostedRuns: s.boosted, persistHits: persistStats.hits, persistStores: persistStats.stores, savedMs: s.saved },
        memo: { entries: memoLru.size, bytes: memoBytes, maxMB: settings.memoMaxMB, persist: s.persist, html: { messages: htmlMessages(), bytes: htmlMemo.bytes, maxMB: settings.htmlMemoMaxMB } },
        pipeline: s.pipe,
        generation: s.prep, // the last reply's prompt and save
        streamed: s.live, // its updates on screen
        felt: s.feel,
        measured,
        candidatesToDisable: s.ineffective,
        orderConflicts: [...conflicts.values()].map(c => ({ earlier: c.earlier.name, later: c.later.name, count: c.count, confirmed: c.confirmed, saved: c.saved, sample: c.sample })),
        invalidPatterns: s.invalid,
        stress: [...stressed.values()].map(({ statKey, ...run }) => run), // the stress test: each pattern's slowest run, slow: over STRESS_MS
        faults: { count: faultLog.count, first: faultLog.first, steppedAside: inert },
        lint: lintRows().map(row => ({ script: row.info.name, ids: row.info.ids, rule: row.rule, text: row.text, fixable: !!row.fix })),
        rows: s.rows.map((r, i) => ({
            rank: i + 1, name: r.name, pattern: r.src, runs: r.calls, totalMs: r.totalMs, avgMs: avgMs(r), maxMs: r.maxMs, replacerMs: r.replMs,
            matched: r.matched, changed: r.changed, skips: r.skipped, hits: r.hits, streamSkips: r.streamSkipped, bypassed: r.bypass, fastRuns: r.fast, boostedRuns: r.boosted, incrementalRuns: r.incremental,
            unstored: r.unstored, changingMacros: ensureInfo().live.get(r.key)?.macros ?? [], // the ↻ mark: renders kept out of ⑤ and ⑨, and by which macros
            sampled: (!!settings.profilerSampling && r.seen > SAMPLE_AFTER) || s.pipe.light, // runs, totals, matched and changed are scaled from 1 run in 8 (64 when adaptive)
            redos: r.redos, fused: r.fused, broken: r.broken, tripped: r.tripped, froze: !!r.froze,
            literal: r.needle?.terms ?? [], literalReason: r.needle?.reason ?? null, minLength: r.needle?.minLen ?? 0, warnings: warnings(r), spike: spikeData(r.spike), spikes: r.spikes.map(spikeData),
        })),
    };
}

/** The report's table as CSV (RFC 4180 quoting), with the text report's translated header. */
function buildReportCsv() {
    const cell = (v) => {
        let str = String(v ?? '');
        if (typeof v === 'string' && /^[=+\-@\t\r]/.test(str)) str = '\'' + str; // a script name from a card is not run as a spreadsheet formula
        return /[",\n\r]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
    };
    const lines = [reportHeader().split(' | ').map(cell).join(',')];
    buildSummary().rows.forEach((r, i) => {
        lines.push([i + 1, r.name, r.calls, r.totalMs, avgMs(r), r.maxMs, r.replMs, r.matched, r.changed, r.skipped, r.hits, r.streamSkipped, fmtNeedles(r) ?? '', r.needle?.minLen || '', warnings(r).join('; ')].map(cell).join(','));
    });
    return lines.join('\r\n');
}

/**
 * Turns the script whose name matches (exactly, else as the only one containing it) off, or back on; the message to
 * show. Among the scripts a name matches, those the command can still switch come first.
 */
async function switchByName(name, off) {
    const asked = name.trim().replace(/^(["'])(.*)\1$/s, '$2').trim();
    const want = asked.toLowerCase();
    if (!want) return off ? t`Usage: /regexperf off <script name>` : t`Usage: /regexperf on <script name>`;
    // each script by its own name: scripts sharing a pattern share a table row, not this command
    const scripts = readGroups().filter(g => g.runs).flatMap(g => g.list).filter(s => s?.findRegex).map(s => ({ ids: s.id ? [s.id] : [], name: s.scriptName || t`(no name)`, off: !!s.disabled }));
    const matching = (test) => {
        const all = scripts.filter(s => test(s.name.toLowerCase()));
        const open = all.filter(s => s.off !== off);
        return open.length ? open : all;
    };
    const exact = matching(n => n === want);
    const hits = exact.length ? exact : matching(n => n.includes(want));
    if (!hits.length) return notListed(asked);
    if (hits.length > 1) return t`"${asked}" matches several scripts: ${hits.map(r => r.name).join(', ')}`;
    const [hit] = hits;
    if (hit.off === off) return off ? t`Already off: ${hit.name}` : t`Already on: ${hit.name}`;
    const done = await saveScript(hit.ids, { disabled: off });
    renderPanel();
    return done ? switched(hit.name, off) : notListed(hit.name);
}
const notListed = (name) => t`"${name}" is not in the Regex extension's list.`;
const switched = (name, off) => (off ? t`Turned off: ${name}` : t`Turned on: ${name}`);

// ---- Lint and saving through the engine ----

/** Prints the open chat again, as SillyTavern does after a change of a script; not while a reply is under way. */
async function printChat() {
    const { chatId, reloadCurrentChat } = ctx();
    if (chatId && !underway()) await reloadCurrentChat();
}

/**
 * Saves a change to the scripts with these ids through the engine; whether there were any. The script objects change in
 * place: the Regex drawer's rows hold them and save them back as they are. When one shows in the chat, it is printed again.
 */
async function saveScript(ids, patch) {
    const changed = [];
    for (const type of Object.values(SCRIPT_TYPES)) {
        const list = getScriptsByType(type, { allowedOnly: false });
        const mine = list.filter(s => ids.includes(s?.id));
        if (!mine.length) continue;
        for (const s of mine) Object.assign(s, patch);
        await engine.saveScriptsByType(list, type);
        changed.push(...mine);
    }
    if ('disabled' in patch) { // the drawer's switch for each script, as its own click would leave it
        for (const { id } of changed) {
            const box = document.getElementById(id)?.querySelector('.disable_regex');
            if (box) box.checked = !!patch.disabled;
        }
    }
    if (changed.some(s => s.markdownOnly)) await printChat();
    return changed.length > 0;
}

// The findings that depend on a script alone, per script info (a rebuild makes new infos): the panel lints on every
// refresh, and only "missing g" and "double escapes" depend on what the script met since.
const lintFixed = new WeakMap();
const lintEscaped = new WeakMap(); // info -> the "double escapes" finding, or null

/** Lint findings for every active script: {rule, info, text, fix}, fix = {label, patch} where it is mechanical. */
function lintRows() {
    if (!settings.lint) return [];
    const rows = [];
    const { map, loose } = ensureInfo();
    for (const info of [...map.values(), ...loose.map(d => d.info).filter(i => i.source !== undefined)]) { // not one whose macro gives no pattern now
        const stat = stats.get(info.statKey);
        if (!info.flags.includes('g') && stat?.moreMatches >= MORE_MATCHES) {
            rows.push({ rule: 'missing-g', info, text: t`Matched more than once in a message, but without the g flag only the first match is replaced`, fix: lintFix(info, t`Add g`, withG(info.find)) });
        }
        let fixed = lintFixed.get(info);
        if (!fixed) lintFixed.set(info, fixed = lintScript(info));
        rows.push(...fixed);
        // a pattern that finds a backslash and an n on purpose (models print \n as text) looks the same: only one that
        // never matched in INEFFECTIVE_RUNS messages (② skips count: such a copy finds no backslash) is taken for a JSON copy
        let escaped = lintEscaped.get(info);
        if (escaped === undefined) lintEscaped.set(info, escaped = doubleEscapes(info));
        if (escaped && stat && neverMatched(stat)) rows.push(escaped);
    }
    return rows;
}

/** A finding's mechanical fix: a new find pattern for the scripts of info, null without one or without ids to save it by. */
const lintFix = (info, label, findRegex) => (findRegex && info.ids.length ? { label, patch: { findRegex } } : null);

/** find with the g flag as SillyTavern reads it, the pattern itself unchanged (/path/to has no flag list); null when no form gives that. */
function withG(find) {
    if (find === null) return null; // the scripts sharing the pattern write it differently
    const { re } = compile(find);
    return [find + 'g', `/${find}/g`].find((to) => {
        const g = compile(to).re;
        return re && g && g.source === re.source && g.flags.replace('g', '') === re.flags && g.global;
    }) ?? null;
}

/**
 * "Double escapes": a JSON copy doubles every backslash, so where a single one is left, \\n is a backslash and an n on
 * purpose. null when the pattern is not written so.
 */
function doubleEscapes(info) {
    const { find } = info;
    if (!/\\\\[nrtsdwb]/.test(find) || !find.match(/\\+/g).every(run => run.length % 2 === 0)) return null;
    const plain = find.replace(/\\\\/g, '\\');
    return { rule: 'double-escape', info, text: t`Double escapes such as \\\\n in a pattern that never matched (a JSON copy): they match a backslash and a letter, not a newline`, fix: lintFix(info, t`Unescape`, compile(plain).re ? plain : null) };
}

/** The find pattern with ⑩'s equivalent form in it, where that takes a backtracking risk away and the pattern is written without macros; else null. */
function easedFind({ find, raw, source, flags }) {
    const { eased, safe } = analysisOf({ source, flags });
    if (!safe || raw !== null || !find) return null;
    const to = `/${eased.source}/${flags}`;
    const { re } = compile(to);
    return re && re.source === eased.source && re.flags === flags ? to : null;
}
/** The lint findings of one script that do not change while it stays as it is. */
function lintScript(info) {
    const rows = [];
    const bad = [...new Set(info.refs.filter(r => !r.ok).map(r => r.ref))];
    if (bad.length) rows.push({ rule: 'group-ref', info, text: t`Group references the pattern cannot fill: ${bad.join(' ')}`, fix: null });
    const compat = [];
    if (/\(\?<[=!]/.test(info.source)) compat.push(t`lookbehind`);
    const names = info.source.match(/\(\?<([^>=!][^>]*)>/g) ?? [];
    if (new Set(names).size < names.length) compat.push(t`duplicate group names`);
    if (compat.length) rows.push({ rule: 'browser-compat', info, text: t`Not supported by every browser: ${compat.join(', ')} (invalid in older browsers, such as Safari and iOS before 16.4 for lookbehind and 17 for duplicate group names, where the script does nothing)`, fix: null });
    const eased = easedFind(info);
    if (eased) rows.push({ rule: 'slow-choice', info, text: t`Repeats a choice between characters, which can freeze the page. ⑩ runs an equivalent character class instead, but only where this extension is installed`, fix: lintFix(info, t`Save the class`, eased) });
    if (info.shared) rows.push({ rule: 'duplicate', info, text: t`Several scripts share this pattern (${info.name}): they are handled as one, so ③ and ⑥ apply only while their replacements and trim strings are the same`, fix: null });
    return rows;
}

/** A yes/no popup. */
async function confirmPopup(html) {
    const { callGenericPopup, POPUP_TYPE } = ctx();
    return await callGenericPopup(html, POPUP_TYPE.CONFIRM) === 1; // POPUP_RESULT.AFFIRMATIVE
}

// ---- Stress test ----

// Whether a pattern can freeze the page, tried out. analyzeRedos() reads a pattern's shape: it marks some that never run
// long and misses some that do. Here a worker runs each pattern, in the form it runs in (⑩'s, where there is one), on
// attackTexts() of growing length. A run that does not come back is ended with its worker, and the page stays usable.
const STRESS_LENS = [24, 32, 48, 100, 300, 1000, 2500, 5000];
const STRESS_MAX = STRESS_LENS.at(-1);
const STRESS_MS = 500; // a run over this is named (⑧'s default for a long run)
const STRESS_BUDGET_MS = 2000; // for the runs of one pattern that do end
const stressed = new Map(); // pattern -> its slowest run: {scripts, statKey, ms, len (0: nothing to try), head, slow}
/** The slowest run of a table row's script: one with a macro in its pattern can have been tested in two forms. */
const stressOf = ({ key }) => [...stressed.values()].filter(run => run.statKey === key).sort((a, b) => b.ms - a.ms)[0];
let stressTotal = 0; // patterns the last test set out to run
let stressing = null; // the test under way: {done, stop}

/** The worker's code. */
function stressRunner(lens, budget) {
    globalThis.onmessage = ({ data: { source, flags, texts, terms, tail } }) => {
        const re = new RegExp(source, flags);
        const began = performance.now();
        let slowest = { ms: 0, len: 0, head: '' };
        let worst = texts[0]; // over the budget, the longer texts are made from this one only
        for (const len of lens) {
            for (const attack of texts) {
                if (attack !== worst && performance.now() - began > budget) continue;
                const { before, pump, after, once } = attack;
                const room = len - before.length - after.length;
                const text = before + (once ? pump.slice(0, Math.max(1, room)) : pump.repeat(Math.max(1, Math.floor(room / pump.length)))) + after;
                const run = { len: text.length, head: text.slice(0, 40) };
                globalThis.postMessage({ run });
                const last = terms ? Math.min(...terms.map(set => Math.max(...set.map(lit => text.lastIndexOf(lit))))) : Infinity; // ⑩
                const t0 = performance.now();
                if (text.length - last > tail) {
                    re.lastIndex = 0;
                    while (re.lastIndex <= last && re.exec(text));
                } else {
                    text.replace(re, '');
                }
                const ms = performance.now() - t0;
                if (ms > slowest.ms || !slowest.len) {
                    slowest = { ms, ...run };
                    worst = attack;
                }
            }
        }
        globalThis.postMessage({ slowest });
    };
}

/**
 * The slowest run of a pattern, as the page runs it with these settings: ② keeps it from a text without its literals, so
 * those a text lacks are added, on a line of their own: once in front (not for a pattern for the text's start only) and once
 * behind, as either can complete a match or be what ⑩ stops at. job.worker serves the next pattern too, unless this one hung it.
 */
function stressPattern(job, re, { prefilter, boost }) {
    const { needle, lastStart } = analysisOf(re);
    const missing = (text) => (prefilter ? needle.terms : []).filter(set => !set.some(lit => text.includes(lit))).map(set => set[0]).join('');
    const terms = boost && lastStart ? needle.terms : null;
    const startOnly = re.source.startsWith('^') && !re.flags.includes('m');
    const texts = attackTexts(re.source, re.flags).flatMap((attack) => {
        const lits = missing(attack.before + attack.pump + attack.after);
        if (!lits) return [attack];
        const behind = { ...attack, after: attack.after + '\n\n' + lits };
        return startOnly ? [behind] : [{ ...attack, before: lits + '\n' + attack.before }, behind];
    });
    if (!texts.length) return { ms: 0, len: 0, head: '', slow: false }; // nothing in it repeats: no text can make it slow
    job.worker ??= startWorker(stressRunner, STRESS_LENS, STRESS_BUDGET_MS);
    return new Promise((resolve, reject) => {
        let timer = 0;
        const hung = (run) => {
            job.worker.terminate();
            job.worker = null;
            resolve({ ms: STRESS_MS, ...run, slow: true });
        };
        job.worker.onerror = (e) => {
            clearTimeout(timer);
            reject(new Error(e.message));
        };
        job.worker.onmessage = ({ data: { run, slowest } }) => {
            clearTimeout(timer);
            if (slowest) resolve({ ...slowest, slow: slowest.ms > STRESS_MS });
            // the second timer: after the page itself was busy, the worker's next message can be waiting behind the first
            else timer = setTimeout(() => { timer = setTimeout(hung, 50, run); }, STRESS_MS);
        };
        job.worker.postMessage({ source: re.source, flags: re.flags, texts, terms, tail: BOOST_TAIL });
    });
}

/** Tests the pattern of every script that is on, also those not allowed yet; what it found, as text. */
async function stressTest() {
    if (stressing) return t`A stress test is already running.`;
    const { substituteParamsExtended } = ctx();
    const { map } = ensureInfo();
    const patterns = new Map(); // key -> {re, names, statKey}
    for (const [sc, runs] of readGroups().flatMap(g => g.list.map(sc => [sc, g.runs]))) {
        if (!sc?.findRegex || sc.disabled) continue;
        const { re: now, like, dynamic } = compileFind(sc, substituteParamsExtended, runs);
        const re = now ?? like;
        if (!re) continue;
        const key = keyOf(re);
        if (!patterns.has(key)) patterns.set(key, { re, names: new Set(), statKey: map.get(key)?.statKey ?? (dynamic ? '\u0004' + sc.findRegex : key) });
        patterns.get(key).names.add(sc.scriptName || t`(no name)`);
    }
    if (!patterns.size) {
        stressed.clear();
        renderPanel();
        return t`No script is on: there is nothing to test.`;
    }
    const job = stressing = { done: 0, stop: false, worker: null };
    stressTotal = patterns.size;
    try {
        let as; // the settings the patterns are run with
        const same = () => as.boost === settings.boost && as.prefilter === settings.prefilter;
        do { // again from the start when ② or ⑩ is switched meanwhile
            as = { boost: settings.boost, prefilter: settings.prefilter };
            stressed.clear();
            job.done = 0;
            showStressProgress();
            for (const [key, { re, names, statKey }] of patterns) {
                if (job.stop || !same()) break;
                const { eased } = analysisOf(re);
                stressed.set(key, { scripts: [...names], statKey, ...await stressPattern(job, (as.boost && eased) || re, as) });
                job.done++;
                showStressProgress();
            }
        } while (!same() && !job.stop);
    } catch (e) {
        console.warn('[RegexPerf] the stress test failed', e);
        stressed.clear();
        return t`The stress test could not run: ${e.message}`;
    } finally {
        job.worker?.terminate();
        stressing = null;
        showStressProgress();
        statsDirty = true; // the marks in the table and the chips
        renderPanel();
    }
    return stressLines().join('\n');
}
const stressRun = (r) => (r.slow ? t`over ${STRESS_MS} ms on ${r.len} characters, starting ${JSON.stringify(r.head)}` : t`at most ${fmtMs(r.ms)} ms on texts of up to ${STRESS_MAX} characters.`);
/** What the last stress test found, [] before one. */
function stressLines() {
    const all = [...stressed.values()];
    if (!all.length || stressing) return [];
    const slow = all.filter(r => r.slow);
    const stopped = stressTotal > all.length ? ' ' + t`(stopped before the other ${stressTotal - all.length})` : '';
    const slowest = all.reduce((a, b) => (b.ms > a.ms ? b : a));
    return [
        t`Stress test of ${all.length} patterns${stopped}, on texts of up to ${STRESS_MAX} characters made to make them backtrack: ${slow.length} took over ${STRESS_MS} ms.`,
        ...slow.map(r => `"${r.scripts.join('", "')}": ${stressRun(r)}`),
        ...(!slow.length && slowest.ms > 1 ? [t`Slowest: "${slowest.scripts[0]}", ${fmtMs(slowest.ms)} ms on ${slowest.len} characters.`] : []),
    ];
}

// ---- Scripts that come with a character or a preset ----

const bundled = new Set(); // whose script + its pattern, of those looked at in this session

/**
 * The scripts a character card or a preset brings, allowed or not yet: a toast names those with an exponential
 * backtracking risk ⑩ does not remove (they can freeze the page on a long message) and those whose pattern does not
 * compile (SillyTavern silently skips them). Once per owner and pattern in a session.
 */
function checkBundledScripts(type) {
    if (!settings.cardCheck || !patched) return;
    const context = ctx();
    const scoped = type === SCRIPT_TYPES.SCOPED;
    if (scoped && context.groupId) return;
    const char = scoped ? context.characters?.[context.characterId] : null;
    const owner = scoped ? char?.avatar : engine.getCurrentPresetName?.();
    if (!owner) return;
    const list = getScriptsByType(type, { allowedOnly: false }).filter(sc => sc?.findRegex && !sc.disabled);
    if (!list.length) return;
    const risky = [];
    const invalid = [];
    for (const sc of list) {
        const key = [type, owner, sc.findRegex].join('\u0000');
        if (bundled.has(key)) continue; // SillyTavern prints the chat again whenever one of them is turned on or off
        bundled.add(key);
        const name = sc.scriptName || t`(no name)`;
        const { re: now, like, changing } = compileFind(sc, context.substituteParamsExtended, false);
        const re = now ?? like;
        if (!re) {
            if (!changing) invalid.push(name); // else what it compiles to is known when it runs
            continue;
        }
        const { redos, safe } = analysisOf(re);
        if (redos.severity === 'exp' && !(settings.boost && safe)) risky.push(name);
    }
    if (!risky.length && !invalid.length) return;
    const found = [risky.length && t`exponential backtracking risk: ${risky.join(', ')}`, invalid.length && t`invalid pattern: ${invalid.join(', ')}`].filter(Boolean);
    const notes = [
        !getScriptsByType(type, { allowedOnly: true }).length && t`Not allowed yet.`,
        risky.length > 0 && freezeWorker && !notesLost() && t`Should one freeze the page, it is off when you load the page again (⑪).`,
    ].filter(Boolean);
    const said = scoped ? t`Scripts of ${char.name}: ${found.join('; ')}.` : t`Scripts of the preset "${owner}": ${found.join('; ')}.`;
    toastr.warning([said, ...notes].join(' '), 'Regex Perf Kit', { timeOut: 12000 });
}

// ---- What is on screen ----

// The panel and the Regex lists are refreshed only while they are on screen. An IntersectionObserver reports it without
// reading layout (offsetParent made the browser lay the page out on every refresh, during a stream too); a collapsed
// drawer, a closed extensions panel and a part scrolled out of view are all off screen. Without the observer,
// everything counts as on screen.
const onScreen = new WeakSet();
let screenWatch = null;
let whenShown = () => {}; // set by bindUi(): draws what changed while it was hidden
/** Watches el; isShown(el) stays false until the browser has reported it (the next frame). */
function watchShown(el) {
    if (typeof IntersectionObserver !== 'function') return;
    screenWatch ??= new IntersectionObserver((entries) => {
        let shown = false;
        for (const e of entries) {
            if (e.isIntersecting) {
                onScreen.add(e.target);
                shown = true;
            } else {
                onScreen.delete(e.target);
            }
        }
        if (shown) whenShown();
    });
    screenWatch.observe(el);
}
const isShown = (el) => !screenWatch || onScreen.has(el);

// ---- Cost chips in the Regex extension's own list ----

const LIST_IDS = ['saved_regex_scripts', 'saved_scoped_scripts', 'saved_preset_scripts'];
const LIST_WATCH = Symbol('rpk.listWatch'); // a list's MutationObserver, kept on the list element
const statById = new Map(); // script id -> its stat, for the chips
let chipTimer = 0;
let chipsDirty = false; // the stats or a list changed since the chips were drawn
let chipsInfo = null; // the script info they were drawn with
const listBoxes = () => LIST_IDS.map(id => document.getElementById(id)).filter(Boolean);
/** Watches the Regex drawer's lists once they exist: SillyTavern rebuilds their rows, and they scroll in and out of view. */
function installListBadges() {
    for (const box of listBoxes()) {
        if (box[LIST_WATCH]) continue;
        box[LIST_WATCH] = new MutationObserver(() => {
            chipsDirty = true;
            if (!chipTimer) chipTimer = setTimeout(() => { chipTimer = 0; refreshChips(); }, 50);
        });
        box[LIST_WATCH].observe(box, { childList: true, subtree: true });
        watchShown(box);
    }
}
/** Draws the chips when something changed, a script turned off say, and a list is on screen (a hidden one is drawn when it shows). */
function refreshChips() {
    if (settings.listBadges && listBoxes().some(isShown) && (chipsDirty || ensureInfo() !== chipsInfo)) updateListBadges();
}
/** Drops the list observers' records of the chips' own edits: only SillyTavern's rebuilds call for a new pass. */
const forgetChipEdits = () => { for (const box of listBoxes()) box[LIST_WATCH]?.takeRecords(); };
/** The chip after a script's name: total ms, share of all regex time, and the marks of the table. */
function chipText(r, total) {
    const parts = r.calls ? [`${fmtMs(r.totalMs)} ms`] : [];
    if (total > 0 && r.calls) parts.push(`${Math.round(r.totalMs / total * 100)}%`);
    if (ineffective(r)) parts.push('∅');
    if (r.redos.severity === 'exp') parts.push('(a+)+');
    if (r.redos.severity === 'poly') parts.push('a*a*');
    if (stressOf(r)?.slow) parts.push('stress');
    if (r.maxMs > SPIKE_MS) parts.push('⚡');
    if (conflictsOf(r).length) parts.push('⇅');
    if (r.unstored > 0) parts.push('↻');
    if (r.fused > 0) parts.push('fuse');
    if (r.tripped) parts.push('off');
    return parts.join(' · ');
}
function updateListBadges() {
    chipsDirty = false;
    chipsInfo = ensureInfo();
    if (!settings.listBadges) {
        for (const el of document.querySelectorAll('.rpk-chip')) el.remove();
        forgetChipEdits();
        return;
    }
    const total = [...stats.values()].reduce((acc, r) => acc + r.totalMs, 0);
    for (const box of listBoxes()) {
        for (const row of box.querySelectorAll('.regex-script-label[id]')) {
            const name = row.querySelector('.regex_script_name');
            const stat = statById.get(row.id);
            let chip = row.querySelector('.rpk-chip');
            // an edited pattern has no cost of its own until it runs, and one that is off none that another script's runs would show
            const text = name && stat?.ids.includes(row.id) && active(stat) && isLive(stat) ? chipText(stat, total) : '';
            if (!text) { // nothing timed and nothing to warn about (its messages came from the caches, say)
                chip?.remove();
                continue;
            }
            if (!chip) {
                chip = document.createElement('span');
                chip.className = 'rpk-chip';
                name.after(chip);
            }
            if (chip.textContent !== text) chip.textContent = text;
            const title = [text, ...warnings(stat)].join('\n'); // a narrow list cuts the chip
            if (chip.title !== title) chip.title = title;
        }
    }
    forgetChipEdits();
}

const COUNTERS = ['calls', 'totalMs', 'maxMs', 'replMs', 'firstRuns', 'firstMs', 'firstReplMs', 'matched', 'changed', 'skipped', 'hits', 'streamSkipped', 'bypass', 'htmlBypass', 'fast', 'boosted', 'incremental', 'seen', 'seenMatched', 'unseen', 'unstored', 'fused', 'broken', 'slowRuns', 'moreMatches', 'gProbes', 'spike', 'spikes'];
const FEATURES_OFF = { profiler: false, prefilter: false, memo: false, htmlMemo: false, persist: false, fastPath: false, boost: false, breaker: false, adaptive: false };
const CACHES_OFF = { profiler: false, memo: false, htmlMemo: false, persist: false, breaker: false, adaptive: false }; // per row: ② as set

// Formatting time between two yields to the page: a fixed count of messages made a long task of every few heavy
// messages, and yielded more often than needed (each yield costs a timer turn without scheduler.yield()) for light ones.
const MEASURE_SLICE_MS = 12;
// What scheduler.yield() resumes goes before the page's timers, network answers and a chat being opened: every few yields
// are a plain task, which waits its turn.
const TASK_EVERY = 4;
// Each message is rendered both ways one after the other, this often (fewer rounds in a chat that takes longer than the
// limit), and the fastest counts: what else slows a render (code not compiled yet, another task) falls on both sides.
const ROUNDS = 3;
const ROUNDS_LIMIT_MS = 5000;
let measureBusy = false; // a measurement is running or about to start: one at a time, whichever control asked
let measurePass = false; // a measurement is formatting a message: ⑤ and ⑨ serve it but store nothing
const BUSY = Symbol('busy'); // measureAlone(): another measurement is under way
const CHANGED = Symbol('changed'); // measureChat(): the chat was opened again or got other messages, or another one opened
const CANCELLED = Symbol('cancelled'); // measureChat(): the measure button was clicked again
let chatChanges = 0; // CHAT_CHANGED events so far
let measureStop = false; // the running measurement ends before its next message
let measureDone = 0; // the running measurement's progress, 0 to 1

/** The zero value of a counter. */
const zeroOf = (counter) => (counter === 'spikes' ? [] : counter === 'spike' ? null : 0);
/** What formatting messages leaves behind outside them, the counters and the variables display scripts set ({{setvar}}), to be put back by the function it returns. */
function keepTraces() {
    const counted = new Map([...stats.values()].map(stat => [stat, COUNTERS.map(c => (Array.isArray(stat[c]) ? [...stat[c]] : stat[c]))]));
    const totals = [[pipe, { ...pipe }], [persistStats, { ...persistStats }]];
    const light = adaptiveLight;
    const found = [...conflicts].map(([key, c]) => [key, { ...c }]);
    const variables = [[ctx().chatMetadata, 'variables'], [extensionSettings.variables, 'global']].map(([owner, key]) => ({ owner, key, was: owner?.[key] && { ...owner[key] } }));
    return () => {
        for (const stat of stats.values()) COUNTERS.forEach((c, i) => { stat[c] = counted.get(stat)?.[i] ?? zeroOf(c); }); // zero: first seen meanwhile
        for (const [now, was] of totals) Object.assign(now, was);
        adaptiveLight = light;
        conflicts.clear();
        for (const [key, c] of found) conflicts.set(key, c);
        conflictsRev++;
        for (const { owner, key, was } of variables) {
            if (!was) {
                if (owner) delete owner[key];
                continue;
            }
            for (const name of Object.keys(owner[key])) if (!Object.hasOwn(was, name)) delete owner[key][name];
            Object.assign(owner[key], was);
        }
    };
}

/**
 * Renders every message on screen as SillyTavern displays it, with the features off and with the user's settings in
 * turns, and returns both times (the fastest round of each). With a stat, with every script and without that pattern, the
 * caches off (the fastest render of each message): {with, without}. Yields every MEASURE_SLICE_MS of formatting; what is
 * off is so through cfg only while a message is formatted, and a slice puts back what it left behind before it yields, so
 * what the page itself does in between gets the user's settings and is counted as ever. CANCELLED or CHANGED when it was
 * stopped, null for an empty chat.
 */
async function measureChat(without = null) {
    const { chat, messageFormatting } = ctx();
    if (!chat?.length || typeof messageFormatting !== 'function') return null;
    const count = chat.length;
    // the messages on screen, which are what SillyTavern prints again ("# Msg. to Load"); all of them where it shows none
    const from = Math.min(Number(document.querySelector('#chat .mes[mesid]')?.getAttribute('mesid')) || 0, count - 1);
    const changes = chatChanges;
    const over = (changes) => Object.assign(Object.create(settings), changes);
    const ways = without
        ? [{ config: over(CACHES_OFF), skip: null }, { config: over(CACHES_OFF), skip: without }]
        : [{ config: over(FEATURES_OFF), skip: null }, { config: over({ profiler: false, adaptive: false }), skip: null }];
    let slice = 0;
    let pauses = 0;
    let putBack = null;
    // SillyTavern prints a chat in one go, and what this extension reads for it (the script lists, the context) it reads
    // once. So do the messages of a slice, and that reading is no part of their time: an await after every message made
    // each of them pay for it: the regex stage with the features off came out twice as long as it is in SillyTavern.
    const begin = () => {
        ensureInfo();
        if (hooksAvailable) {
            burstContext();
            depthAt(chat, 0);
        }
        putBack = keepTraces();
        slice = performance.now();
    };
    const end = () => {
        putBack?.();
        putBack = null;
    };
    /** Lets the page go on. */
    const breathe = async () => {
        end();
        showMeasureProgress();
        const soon = ++pauses % TASK_EVERY ? globalThis.scheduler?.yield?.() : null;
        await (soon ?? new Promise(resolve => setTimeout(resolve, 0)));
    };
    const check = () => {
        if (measureStop) throw CANCELLED;
        if (chatChanges !== changes || chat.length !== count || liveStream()) throw CHANGED; // a swipe streams into a message there is
    };
    const stageSnap = () => [pipe.regexMs, pipe.markdownMs, pipe.sanitizeMs, pipe.htmlHitMs, pipe.htmlHits, pipe.hookMs];
    /** Formats message i as SillyTavern shows it, one way: {ms, len, stages}. */
    const renderOne = (i, { config, skip }) => {
        const m = chat[i];
        const text = m?.extra?.display_text || m?.mes; // what SillyTavern shows (a translation, say)
        const think = m?.extra?.reasoning_display_text ?? m?.extra?.reasoning;
        const reasoning = powerUserSettings?.trim_spaces && typeof think === 'string' ? think.trim() : think;
        const before = stageSnap();
        cfg = config;
        skipStat = skip;
        measurePass = true;
        const t1 = performance.now();
        try {
            if (text) messageFormatting(text, m.name, m.is_system, m.is_user, i);
            if (reasoning) messageFormatting(reasoning, '', false, false, i, {}, true);
        } catch { // SillyTavern itself cannot format it (a $3 past the last group and a trim string): its time so far counts
        } finally {
            cfg = settings;
            skipStat = null;
            measurePass = false;
        }
        const ms = performance.now() - t1;
        return { ms, len: (text?.length ?? 0) + (reasoning?.length ?? 0), stages: stageSnap().map((v, k) => v - before[k]) };
    };
    /** Renders the messages both ways, round after round; took(round, way, i, render) gets each render. */
    const rounds = async (took) => {
        begin();
        const start = slice;
        for (let round = 0; round < ROUNDS && (!round || performance.now() - start < ROUNDS_LIMIT_MS); round++) {
            for (let i = from; i < count; i++) {
                check();
                measureDone = (round + (i - from) / (count - from)) / ROUNDS;
                for (let k = 0; k < 2; k++) {
                    const way = (k + i + round) % 2; // in turns first
                    took(round, way, i, renderOne(i, ways[way]));
                }
                if (performance.now() - slice >= MEASURE_SLICE_MS) {
                    await breathe();
                    begin();
                }
            }
        }
    };
    /** {with, without}: each message's fastest render, as a script can cost less than one round differs from the next. */
    const measureRow = async () => {
        const best = ways.map(() => new Float64Array(count - from).fill(Infinity));
        await rounds((round, way, i, { ms }) => { best[way][i - from] = Math.min(best[way][i - from], ms); });
        const [all, less] = best.map(list => list.reduce((sum, ms) => sum + ms, 0));
        return { with: all, without: less };
    };
    /** The figures of the whole: the fastest round of each way (a sum, as one short render is less than the clock tells). */
    const measureAll = async () => {
        const sums = [];
        await rounds((round, way, i, { ms, len, stages }) => {
            const sum = (sums[round] ??= ways.map(() => ({ total: 0, over16: 0, stages: stages.map(() => 0), times: [] })))[way];
            sum.total += ms;
            if (ms > FRAME_BUDGET_MS) sum.over16++; // messages over a frame on their own
            stages.forEach((v, k) => { sum.stages[k] += v; });
            sum.times.push({ i, len, ms });
        });
        const [off, on] = ways.map((_, way) => sums.map(round => round[way]).reduce((x, y) => (y.total < x.total ? y : x)));
        const named = ({ stages: [regex, markdown, sanitize, hitMs, hits, hook] }) => ({ regex, markdown, sanitize, hitMs, hits, hook });
        return {
            messages: count - from, off: off.total, on: on.total, slowest: off.times.sort((x, y) => y.ms - x.ms).slice(0, SLOWEST_MESSAGES),
            over16: { off: off.over16, on: on.over16 },
            stages: hooksAvailable ? { off: named(off), on: named(on) } : null,
        };
    };
    const span = [performance.now(), Infinity]; // see inMeasurement()
    measureSpans.push(span);
    if (measureSpans.length > MEASURE_SPANS_KEPT) measureSpans.shift();
    try {
        return await (without ? measureRow() : measureAll());
    } catch (e) {
        if (e !== CANCELLED && e !== CHANGED) throw e;
        return e;
    } finally {
        end();
        span[1] = performance.now();
    }
}

const STUBBORN_MS = 100; // of regex in the whole chat's render, for the verdict to speak of it
/**
 * A measurement's verdict in words a user can act on: whether the saving can be felt, the regex stage's share of the
 * render, and SillyTavern's own settings when regex is not the cost.
 */
export function measureVerdict(m) {
    const savedMs = m.off - m.on;
    const share = m.off > 0 ? savedMs / m.off : 0;
    const perMsg = m.messages ? m.on / m.messages : 0;
    const lines = [];
    let regexPart = null; // the regex stage's share with the features off: what ②③④⑥ can save at most
    if (m.stages) {
        const s = m.stages.off;
        const total = s.regex + s.markdown + s.sanitize + s.hook;
        if (total > 0) {
            regexPart = s.regex / total;
            lines.push(t`Of the render with the features off, the regex stage was ${Math.round(regexPart * 100)}%, markdown ${Math.round(s.markdown / total * 100)}%, sanitizing ${Math.round(s.sanitize / total * 100)}%.`);
        }
    }
    if (m.over16) lines.push(t`Messages over a frame (${Math.round(FRAME_BUDGET_MS)} ms) on their own: ${m.over16.off} → ${m.over16.on}.`);
    const sameOver16 = m.over16?.on === m.over16?.off;
    const slower = savedMs <= -FRAME_BUDGET_MS && share <= -0.1;
    const even = savedMs <= -FRAME_BUDGET_MS && !slower; // two renders of a heavy chat differ by more than a frame anyway
    // most of a render that can be felt is regex, and the features take little off it (scripts with changing macros, say)
    const stubborn = !slower && regexPart >= 0.5 && share < 0.1 && m.off * regexPart >= STUBBORN_MS;
    const unfelt = !slower && !even && !stubborn && savedMs < FRAME_BUDGET_MS && sameOver16;
    // A saving of a few ms is noise, the stage split is not: with a negligible regex share, any saving came from ⑨.
    const negligible = regexPart !== null && regexPart < ADAPTIVE_SHARE && sameOver16;
    if (slower) {
        lines.push(t`This time the render took longer with the features on: measure again, and turn features off if it stays so.`);
    } else if (stubborn) {
        lines.push(t`The regex stage is most of this render, and the features save little of it: the scripts at the top of the table are what to fix or turn off.`);
    } else if (even) {
        lines.push(t`No difference: the two times are closer than two measurements of the same chat.`);
    } else if (unfelt) {
        lines.push(t`Printing this chat again is less than one frame faster with the features on: no difference a user can feel. What ④ saves while a reply streams is not part of this measurement.`);
    } else if (regexPart !== null && share < 0.1 && perMsg > FRAME_BUDGET_MS) {
        lines.push(t`The regex stage is not the cost in this chat: each message still takes over a frame to render with every feature on.`);
    } else if (negligible) {
        lines.push(t`The regex stage was under 2% of the render with the features off: ②③④⑥ have little to save here; what was saved came from ⑨.`);
    }
    // an unfelt saving makes the share noise, so the settings hint goes with it
    if (unfelt || negligible || perMsg > FRAME_BUDGET_MS || (share < 0.1 && !slower && !stubborn)) {
        lines.push(t`What helps more: User Settings → "# Msg. to Load" at 50–100 (fewer renders when a chat opens) and "Streaming FPS" at 10–15 (fewer renders while streaming).`);
    }
    return lines;
}

/** Runs fn as the only measurement: its result, or BUSY without running it while another one is under way. */
async function measureAlone(fn) {
    if (measureBusy) return BUSY;
    measureBusy = true;
    measureStop = false;
    measureDone = 0;
    ui?.root.classList.add('rpk-measuring');
    showMeasureProgress();
    try {
        return await fn();
    } finally {
        measureBusy = false;
        measureStop = false;
        ui?.root.classList.remove('rpk-measuring');
        showMeasureProgress();
    }
}

/** measureChat(), its result kept for the open chat. */
async function measureOpenChat(without = null) {
    const m = await measureChat(without);
    if (isResult(m)) measuredChat = persistChatKeyNow();
    return m;
}

/**
 * "Measure on this chat" (an empty chat keeps the previous result of the same chat). A result carries the figures of the
 * one before it, of the same chat with as many messages: what an edit to a script changed is read from the two.
 */
async function measureNow() {
    const m = await measureOpenChat();
    if (m?.messages !== undefined) {
        if (measured?.messages === m.messages) m.previous = { off: measured.off, on: measured.on };
        measured = m;
    }
    renderPanel();
    return m;
}
/** "+1.20" / "−3.4": a change in milliseconds with its sign. */
const signedMs = (x) => (x < 0 ? '−' : '+') + fmtMs(Math.abs(x));
/** A measurement against the one before it, '' without one. */
const measureChange = (m) => (m.previous
    ? t`Since the measurement before it: ${signedMs(m.off - m.previous.off)} ms with the features off (${fmtMs(m.previous.off)} → ${fmtMs(m.off)} ms), ${signedMs(m.on - m.previous.on)} ms with them on (${fmtMs(m.previous.on)} → ${fmtMs(m.on)} ms)`
    : '');

/** What a measurement's outcome says when it is not a result. */
const measureNote = (m) => (m === BUSY ? t`A measurement is already running.` : m === CHANGED ? t`The chat changed during the measurement: nothing was kept.` : m === CANCELLED ? t`Measurement cancelled.` : t`Nothing to measure: the chat is empty.`);
/** Whether a measurement's outcome is a result (not BUSY, CHANGED, CANCELLED or null). */
const isResult = (m) => !!m && typeof m === 'object';

function resetStats() {
    [genPrep, genLive] = [newPrep(), newLive()];
    for (const [key, stat] of stats) { // a script ⑧ turned off stays off, with its long runs as the reason
        if (!stat.tripped) stats.delete(key);
        else for (const c of COUNTERS) if (c !== 'slowRuns') stat[c] = zeroOf(c);
    }
    rowMeasures.clear();
    conflicts.clear();
    conflictsRev++;
    statsSince = Date.now();
    persistStats.hits = persistStats.stores = 0;
    resetPipe();
    resetFeel();
    adaptiveLight = false;
    statById.clear();
    wrapped.clear(); // wrappers hold their stat object; new ones link to fresh stats
    statsDirty = true; // the cost chips go too
}

// ---- UI ----

// UI text is English; locales/<locale>.json holds the translations, loaded before the panel is built. addLocaleData()
// never overrides SillyTavern's own translations, so a key it translates differently gets its own id (translate(text, id)).
const LOCALES = ['ko-kr'];
const locale = getCurrentLocale();
const localeFile = LOCALES.find(l => l === locale) ?? LOCALES.find(l => l.split('-')[0] === locale.split('-')[0]);
if (localeFile) {
    try {
        addLocaleData(locale, await (await fetch(new URL(`locales/${localeFile}.json`, import.meta.url))).json());
    } catch (e) { console.warn('[RegexPerf] could not load the locale file', e); }
}

/** A feature toggle with its description under the name; sub = an option of the feature above it. */
const feature = (id, name, desc, { sub = false } = {}) => `
        <label class="rpk-feature${sub ? ' rpk-sub' : ''}">
          <input type="checkbox" id="${id}">
          <span class="rpk-feature-text"><span class="rpk-feature-name">${name}</span><span class="rpk-feature-desc">${desc}</span></span>
        </label>`;

/** A row of the Limits grid: a number field or a checkbox for SETTINGS[key], as #rpk_<key>. */
const limit = (key, name, title, type = 'number') => `<label${title ? ` title="${esc(title)}"` : ''}><span>${name}</span><input type="${type}"${type === 'number' ? ' class="text_pole"' : ''} id="rpk_${key}"></label>`;

// Sorting and the name filter are per session (not saved).
const SORT_KEYS = {
    rank: (r, i) => i, name: (r) => r.name.toLowerCase(), runs: (r) => r.calls, total: (r) => r.totalMs, avg: avgMs, max: (r) => r.maxMs,
    repl: (r) => r.replMs, matched: (r) => r.matched, changed: (r) => r.changed, skips: (r) => r.skipped, hits: (r) => r.hits, lit: (r) => fmtNeedles(r) ?? '',
};
let sortBy = null;
let sortDesc = true;
let nameFilter = '';

// Cells carry a column class (the narrow layout pins the Script column; tests read cells by it).
const th = (col, text, title) => `<th class="rpk-col-${col}${SORT_KEYS[col] ? ' rpk-sortable interactable' : ''}${sortBy === col ? ' rpk-sorted' : ''}" data-col="${col}"`
    + (SORT_KEYS[col] ? ` tabindex="0" aria-sort="${sortBy !== col ? 'none' : sortDesc ? 'descending' : 'ascending'}"` : '')
    + `${title ? ` title="${esc(title)}"` : ''}>${text}${sortBy === col ? (sortDesc ? ' ▾' : ' ▴') : ''}</th>`;
const td = (col, value, cls = '', title = '') => `<td class="rpk-col-${col}${cls ? ' ' + cls : ''}"${title ? ` title="${esc(title)}"` : ''}>${value}</td>`;

const headerHtml = () => `<tr>
            ${th('rank', '#')}${th('name', t`Script`)}
            ${th('runs', t`Runs`, t`Regex runs that really happened`)}${th('total', t`Total ms`)}${th('avg', t`Avg`, t`Time per run, averaged`)}${th('max', t`Max`, t`Slowest single run`)}
            ${th('repl', t`Replacer`, t`Time spent in the replacement (group filling, trim strings, macros), included in Total ms`)}${th('matched', t`Matched`, t`Runs where the pattern matched, even if the text came out the same`)}${th('changed', t`Changed`, t`Runs that changed the text`)}
            ${th('skips', t`Skips`, t`Runs skipped by ② (the fixed text was absent, or the message was shorter than the least possible match)`)}${th('hits', t`Hits`, t`Results reused by ③`)}${th('lit', t`Literal`, t`The fixed text ② looks for before running this script: every literal joined by & must be present, one of those joined by |. Hover a cell for the shortest possible match.`)}${th('act', '')}
          </tr>`;

const settingsHtml = () => `
<div id="regex_perf_kit" class="regex-perf-kit">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>Regex Perf Kit</b>
      <span class="rpk-head-status" id="rpk_head_status"></span>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="rpk-summary" id="rpk_summary">${t`Measuring...`}</div>
      <div class="rpk-pipe" id="rpk_pipe" title="${esc(t`Where the time of a display render goes: the regex scripts, SillyTavern's markdown conversion, and the HTML sanitizer. Timed since the stats were reset.`)}"></div>

      <h4 class="rpk-section">${t`Features`}</h4>
      <div class="rpk-features">
        <div class="rpk-feature-group">
        ${feature('rpk_profiler', t`① Measure run time (profiler)`, t`Counts how often each script runs and how long it takes, for the table below. Costs almost nothing.`)}
        ${feature('rpk_profilerSampling', t`Sample: past 1000 runs of a script, time 1 run in 8`, t`Timing is two clock reads per run; with sampling, the totals of a busy script are scaled from every eighth run. On by default on devices reporting 4 GB or less (only Chromium-based browsers report it).`, { sub: true })}
        ${feature('rpk_timeReplacer', t`Time the replacement separately (the Replacer column)`, t`Two more clock reads per match. Off, that column stays 0.`, { sub: true })}
        ${feature('rpk_adaptive', t`Adaptive: time 1 run in 64 once regex is under 2% of the renders`, t`The whole display pipeline is timed (regex, markdown, sanitizing). When the regex stage is a negligible share, the profiler steps back and the summary says so.`, { sub: true })}
        ${feature('rpk_frameStats', t`Measure stutter: late frames during a generation, tasks over 50 ms`, t`Counts the frames the page painted late while a reply was generated and the tasks that blocked the page for over 50 ms (from the browser's PerformanceObserver, Chromium only), and says how much of those tasks was display rendering. The figures keep changing while the page runs, so this is off by default; turning it off clears them. The frame sampler runs during a generation only.`, { sub: true })}
        </div>
        ${feature('rpk_prefilter', t`② Skip runs that cannot match (literal prefilter)`, t`If the message does not even contain the fixed text a script looks for (such as &lt;/status&gt;), the regex is not run. The result is exactly the same.`)}
        <div class="rpk-feature-group">
        ${feature('rpk_memo', t`③ Reuse results (memory cache)`, t`When the same script runs on the same message again (swipes, re-renders, reloads), the previous result is reused. Scripts and text with {{macros}} are left out automatically.`)}
        ${feature('rpk_memoStatic', t`Also cache scripts that use {{user}}, {{char}}, {{persona}} or {{group}}`, t`These macros keep their value while a message is rendered or a reply's prompt is built, so the result is cached per name set and computed again after a rename or a persona change. Other macros still exclude a script. A trim string with one of these macros is cached in display renders only, which needs the MessageFormatter hooks, like ⑤.`, { sub: true })}
        ${feature('rpk_memoPostHoc', t`Also cache messages that show macro syntax`, t`A message with {{ outside the matched text (a code sample, for instance) is cached when no match itself contained macro syntax.`, { sub: true })}
        </div>
        <div class="rpk-feature-group">
        ${feature('rpk_streaming', t`④ Rest display scripts while streaming`, t`While a reply is being generated, "Alter Chat Display" scripts are skipped and applied once when it finishes. This removes most streaming lag.`)}
        ${feature('rpk_streamingParagraphCache', t`Paragraph cache: convert and sanitize the last paragraph only`, t`SillyTavern converts and sanitizes the whole reply on every streaming update. While a reply (or its reasoning) streams, the HTML of its finished paragraphs (up to the last blank line outside code fences, lists, quotes and tables) is kept, so markdown and the sanitizer run on the paragraph being written: the cost of an update no longer grows with the reply. Works with ④ on or off. The first renders, and one after each finished paragraph, are compared with whole ones; on any difference the message goes back to whole renders, with a console warning. Dropped when the generation ends.`, { sub: true })}
        ${feature('rpk_stream_throttle', t`Compromise: keep formatting the finished lines`, t`With ④ on, display scripts still format the lines that are already complete, at most once per interval (0.5 s by default, under Limits). The line being written stays raw; the finished reply gets every script.`, { sub: true })}
        ${feature('rpk_streamingIncremental', t`Incremental: run line-local scripts on the new lines only`, t`In compromise mode, a script whose matches cannot cross a line break (no \\n, \\s, [^…] or dotAll, no ^ or $ without the m flag; the g flag is required) formats only the lines added since its last run and reuses the rest. The first runs are compared with a full run; on any difference the script goes back to full runs.`, { sub: true })}
        </div>
        ${feature('rpk_persist', t`⑤ Save results in the browser (persistent cache)`, t`Stores each displayed message's result in the browser's IndexedDB, so reopening the chat skips the work. Keyed by the chat and a hash of the message; recomputed automatically when a script, a name or a markdown setting changes. Beyond the size under Limits the results stored longest ago are dropped first. With ⑨ on, the finished HTML is stored, so markdown is skipped too.`)}
        <div class="rpk-feature-group">
        ${feature('rpk_fastPath', t`⑥ Replace without SillyTavern's callback (fast path)`, t`When a script's replacement has no macros, the browser's own template replacement is used instead of SillyTavern's per-match callback, where most of the replacer time goes. The first runs of every script are compared with SillyTavern's result; on any difference the script goes back to the callback.`)}
        ${feature('rpk_fastPathStatic', t`Also for replacements with {{user}}, {{char}}, {{persona}} or {{group}}`, t`Their values hold for a whole message render or prompt, so the template is finished per name set and verified the same way (a trim string with one of them: display renders only).`, { sub: true })}
        </div>
        ${feature('rpk_fuse', t`⑦ Fuse: skip very long inputs for risky patterns`, t`A pattern the analyzer flags for catastrophic backtracking is not run on inputs longer than the limit under Limits (20,000 characters by default): that text is shown as it is. Off by default, as it changes the result.`)}
        ${feature('rpk_breaker', t`⑧ Circuit breaker: turn off a script that keeps running long`, t`After the set number of runs over the set time (3 runs over 500 ms by default), the script is skipped for the rest of the session, with an Undo in the toast and in the table. The script itself is never changed. Off by default.`)}
        <div class="rpk-feature-group">
        ${feature('rpk_htmlMemo', t`⑨ Reuse the formatted HTML (HTML cache)`, t`When a message is rendered again unchanged (swipes, re-renders, scrolling back, reopening a chat), the HTML made last time is reused: regex scripts and markdown are both skipped. Memory-only, limited under Limits; with ⑤ on, the HTML is saved in the browser's IndexedDB too. A message whose text, scripts, names or markdown settings changed is formatted again.`)}
        ${feature('rpk_markdownMemo', t`Also reuse the markdown conversion`, t`Editing a display script, changing a name or a markdown setting makes every message's ⑨ key new, and SillyTavern prints the whole chat again: the converter (showdown) ran on every message, though most come out of the regex scripts as before. The conversion of a text is kept with ⑨'s under a key of the text, the converter and every change made to it, and the markdown settings; only the messages whose text changed are converted again. Checked like the sanitized HTML below.`, { sub: true })}
        ${feature('rpk_sanitizeMemo', t`Also reuse the sanitized HTML`, t`SillyTavern sanitizes (DOMPurify) every message it shows, a stored one too, and that is most of what a reused render still costs. The sanitized HTML is kept with ⑨'s (and saved with ⑤'s) under a key of what it depends on: the input, the sanitizer's version, hooks and settings, and whether external media is allowed for the open character or group. The first results of a session and 1 in 64 after are compared with the sanitizer's own; one difference turns this off for the session, with a console warning.`, { sub: true })}
        </div>
        ${feature('rpk_boost', t`⑩ Run slow patterns in a faster way`, t`Two shapes of pattern cost far more than they need to. One that begins with "anything" ([\\s\\S]*&lt;/think&gt;) is tried again from every character after its last possible match: the run stops there. One that repeats a choice between characters (.|\\s)* can freeze the page: it runs as one character class. The result is exactly the same.`)}
        ${feature('rpk_freezeGuard', t`⑪ Keep a script that froze the page off (freeze guard)`, t`A pattern that backtracks without end freezes the page every time its chat opens, before it can be turned off. Runs that can take long are watched from a worker: when one has not come back after 3 s and the page is closed, the script is off from the next load on, until you turn it back on (in the toast or the table) or edit its pattern. The script itself is never changed. Not in Safari and on iOS, where the worker cannot write while the page hangs.`)}
      </div>
      <div class="rpk-note" id="rpk_persist_note"></div>
      <div class="rpk-note" id="rpk_usage"></div>

      <details class="rpk-limits" data-section="limits">
        <summary>${t`Limits`}</summary>
        <div class="rpk-grid">
          ${limit('memoMaxEntries', t`③ Cache entries`, t`Oldest results are dropped beyond this many.`)}
          ${limit('memoMaxLen', t`③ Longest input to cache (characters)`, t`Longer inputs are not cached.`)}
          ${limit('memoMaxMB', t`③ Cache memory (MB)`, t`Oldest results are dropped beyond this estimated size (2 bytes per character of input and output).`)}
          ${limit('memoHashKeys', t`③ Key the cache by a hash of the input`, t`Keeps a 64-bit hash of each input instead of the input: about half the memory for long chats, at the cost of hashing every input. A collision (two same-length inputs with the same hash) would return the other input's result; with 64 bits that takes billions of inputs.`, 'checkbox')}
          ${limit('persistMaxLen', t`⑤ Longest result to save (characters)`, t`Longer display results are not saved.`)}
          ${limit('persistDbMaxMB', t`⑤ Saved results, all chats (MB)`, t`Beyond this estimated size the results stored longest ago are dropped first, whichever chat they belong to. Stored in the browser's IndexedDB, not in the chat file.`)}
          ${limit('streamingThrottleMs', t`Compromise interval (ms)`)}
          ${limit('fuseLen', t`⑦ Fuse: longest input a risky pattern runs on (characters)`)}
          ${limit('breakerMs', t`⑧ Breaker: a run counts as long over (ms)`)}
          ${limit('breakerCount', t`⑧ Breaker: long runs that turn the script off`)}
          ${limit('htmlMemoMaxEntries', t`⑨ HTML cache entries`, t`Oldest formatted messages are dropped beyond this many.`)}
          ${limit('htmlMemoMaxMB', t`⑨ HTML cache memory (MB)`, t`Oldest formatted messages are dropped beyond this estimated size.`)}
          ${limit('loadHintMs', t`Hint about "# Msg. to Load" when opening a chat takes longer than (ms)`, t`Shown once per session as a toast.`)}
          ${limit('autoMeasure', t`Measure automatically when a chat opens`, t`Runs "Measure on this chat" once after a chat opens.`, 'checkbox')}
          ${limit('lint', t`Lint the scripts`, t`Missing g, group references the pattern cannot fill, double escapes, browser support, duplicate patterns, a repeated choice between characters. Shown under Lint; a fix is applied only when you confirm it.`, 'checkbox')}
          ${limit('listBadges', t`Show each script's cost in the Regex extension's list`, t`A chip after the script name: total ms, share of all regex time, and the marks of the table.`, 'checkbox')}
          ${limit('cardCheck', t`Check the scripts a character or a preset brings`, t`When a chat opens or another preset is selected, a toast names those of its scripts with an exponential backtracking risk ⑩ does not remove, and patterns that do not compile: once per character or preset in a session, also before they are allowed.`, 'checkbox')}
        </div>
      </details>

      <div class="rpk-buttons">
        <div class="menu_button" id="rpk_measure" title="${esc(t`Renders the messages on screen with the features off and on, in turns and up to three times, and shows the real difference. Runs in small steps, so the page stays usable.`)}">${t`Measure on this chat`}</div>
        <div class="menu_button" id="rpk_stress" title="${esc(t`Runs the pattern of every script that is on in the background, on texts of up to ${STRESS_MAX} characters made to make it backtrack, and names those that take over ${STRESS_MS} ms: they can freeze the page on some message. The page stays usable.`)}">${t`Stress-test patterns`}</div>
        <div class="menu_button" id="rpk_copy">${t`Copy report`}</div>
        <div class="menu_button rpk-minor" id="rpk_copy_json" title="${esc(t`Copy the report as JSON`)}">JSON</div>
        <div class="menu_button rpk-minor" id="rpk_copy_csv" title="${esc(t`Copy the table as CSV`)}">CSV</div>
        <div class="menu_button" id="rpk_reset">${t`Reset stats`}</div>
        <div class="menu_button" id="rpk_refresh">${translate('Refresh', 'rpk_refresh')}</div>
        <div class="menu_button" id="rpk_clear_persist">${t`Clear saved results (this chat)`}</div>
        <div class="menu_button" id="rpk_reset_settings" title="${esc(t`Turns every feature and limit back to its default.`)}">${t`Reset settings`}</div>
      </div>
      <div class="rpk-note rpk-measured" id="rpk_measure_result"></div>
      <div class="rpk-note rpk-measured" id="rpk_stress_result"></div>

      <div class="rpk-table-head">
        <h4 class="rpk-section">${t`Per-script measurements (slowest first)`}</h4>
        <input type="text" class="text_pole" id="rpk_filter" placeholder="${esc(t`Filter by name`)}" title="${esc(t`Shows only the scripts whose name contains this. Click a column header to sort by it, again to flip the direction.`)}">
      </div>
      <div class="rpk-table-wrap">
        <table class="rpk-table" id="rpk_table">
          <thead>${headerHtml()}</thead>
          <tbody></tbody>
        </table>
      </div>
      <div class="rpk-note" id="rpk_table_more"></div>
      <details class="rpk-lint" data-section="lint">
        <summary>${t`Lint`} <span class="rpk-dim" id="rpk_lint_count"></span></summary>
        <ul id="rpk_lint_list"></ul>
      </details>
      <details class="rpk-tips" data-section="legend">
        <summary>${t`How to read the table`}</summary>
        <ul>
          <li>${t`Rows are sorted by total time. A highlighted row takes half or more of all regex time: fixing or turning it off helps the most.`}</li>
          <li>${t`<b>Runs</b> are real regex executions; <b>Skips</b> and <b>Hits</b> are runs avoided by ② and ③. A script with 0 runs and many skips never had to run at all.`}</li>
          <li>${t`<b>Replacer</b> is the part of Total ms spent in the replacement; if it is large, the replacement (macros) is slow, not the pattern.`}</li>
          <li>${t`Marks after a name: <code>(a+)+</code> exponential backtracking (a nested quantifier or an alternation whose branches overlap; hover for the reason and a rewrite), <code>a*a*</code> polynomial backtracking (adjacent overlapping quantifiers), <code>⚡</code> one run over ${SPIKE_MS} ms, <code>∅</code> ran ${INEFFECTIVE_RUNS}+ times without ever matching, <code>⇅</code> an earlier script removes what this one looks for (order conflict), <code>↻</code> a macro whose value can change kept the renders it matched out of ⑤ and ⑨, <code>stress</code> over ${STRESS_MS} ms in the stress test, <code>fuse</code> long inputs skipped by ⑦, <code>off</code> turned off by ⑧ or ⑪ (click to turn it back on).`}</li>
          <li>${t`Click a row to open the script in the Regex extension; the stopwatch re-renders this chat without the script and shows the time it costs, the power icon turns it off, or back on.`}</li>
          <li>${t`Click a mark to read what it means; on a touch screen, a column title too.`}</li>
        </ul>
      </details>

      <details class="rpk-tips" data-section="tips">
        <summary>${t`What SillyTavern's own settings can do`}</summary>
        <ul>
          <li>${t`<b>User Settings → "# Msg. to Load"</b>: how many messages are rendered (= regex applied) when a chat opens. 0 = all. 50–100 makes loading much faster.`}</li>
          <li>${t`<b>User Settings → "Streaming FPS"</b>: screen updates per second while streaming. Every update runs all display regexes, so 10–15 reduces lag.`}</li>
          <li>${t`Turn on <b>"Alter Chat Display"</b> for display scripts and <b>"Alter Outgoing Prompt"</b> for prompt scripts. Scripts with neither run when a message is saved and are not skipped while streaming.`}</li>
        </ul>
      </details>
    </div>
  </div>
</div>`;

/** A setting's control: #rpk_<key>, or the id SETTINGS gives. */
const controlId = (key) => SETTINGS[key].id ?? 'rpk_' + key;
const SWITCHES = Object.keys(SETTINGS).filter(key => SETTINGS[key].min === undefined); // checkboxes
const NUMBERS = Object.keys(SETTINGS).filter(key => SETTINGS[key].min !== undefined); // number fields under Limits

const RENDER_MIN_MS = 500; // the panel re-renders at most this often
const TABLE_MAX_ROWS = 60; // the table's rows (the name filter reaches the others)
let ui = null; // panel elements, cached by bindUi()
const rendered = new WeakMap();

/** Assigns el[prop] only when the value changed. */
function setContent(el, value, prop = 'innerHTML') {
    if (rendered.get(el) === value) return;
    rendered.set(el, value);
    el[prop] = value;
}

/** The Literal cell's tooltip: why there is no literal, and the shortest possible match. */
const litTitle = (r, lit) => [
    !lit && needleReason(r),
    r.needle?.minLen && t`Shortest possible match: ${r.needle.minLen} characters. ② skips shorter messages.`,
].filter(Boolean).join('\n');
/** A key figure in the summary; the tests read it by its key. */
const fig = (key, value) => `<b data-k="${key}">${value}</b>`;
const dim = (html) => `<span class="rpk-dim">${html}</span>`;
const editIcon = () => ' ' + icon('rpk-edit fa-solid fa-pencil', t`Open in the Regex extension`);

/** The display pipeline as a stacked bar; empty until something was timed. */
function pipeBarHtml(p) {
    if (!p.available || !p.full || p.totalMs <= 0) return '';
    const seg = (cls, pct, ms, label) => `<span class="rpk-pipe-seg rpk-pipe-${cls}" style="width:${pct}%" title="${esc(`${label}: ${fmtMs(ms)} ms (${pct}%)`)}" data-k="pipe-${cls}" data-pct="${pct}">${pct >= 12 ? `${pct}% ${esc(label)}` : ''}</span>`;
    return `<div class="rpk-pipe-bar">${seg('regex', p.regexPct, p.regexMs, t`regex`)}${seg('markdown', p.markdownPct, p.markdownMs, t`markdown`)}${seg('sanitize', p.sanitizePct, p.sanitizeMs, t`sanitize`)}${seg('hook', p.hookPct, p.hookMs, t`cache lookups`)}</div>`
        + `<div class="rpk-pipe-legend rpk-dim">${esc(t`One display render: ${fmtMs(p.avgPassMs)} ms on average, ${p.regexPct}% of it the regex stage (with the features as they are set).`)}</div>`;
}

/**
 * The drawer title's status, seen with the panel collapsed: a measurement under way, else the first warning (the
 * panel's summary has the details).
 */
function renderHeadStatus() {
    if (!ui) return;
    let text = inert ? t`⚠ Stopped after internal errors`
        : !patched ? t`⚠ Not supported by this SillyTavern`
            : faultLog.count ? t`⚠ Internal errors: ${faultLog.count}`
                : wrapperWarning ? t`⚠ Another extension wraps the regex engine`
                    : hooksAvailable && settings.persist && persistDbFailed ? t`⚠ ⑤ storage unavailable` : '';
    if (measureBusy) text = (measureStop ? t`Cancelling...` : t`Measuring ${Math.floor(measureDone * 100)}%`) + (text ? ' ' + text : '');
    setContent(ui.headStatus, text, 'textContent');
}

/** The measure button while a measurement runs (its progress, and that a click stops it), and the drawer title. */
function showMeasureProgress() {
    if (!ui) return;
    setContent(ui.measureButton, !measureBusy ? t`Measure on this chat` : measureStop ? t`Cancelling...` : t`Measuring ${Math.floor(measureDone * 100)}% (click to cancel)`, 'textContent');
    renderHeadStatus();
}

/** The stress test button's face: its label, or the progress (a click then stops the test). */
function showStressProgress() {
    if (ui) setContent(ui.stressButton, stressing ? t`Testing ${stressing.done + 1} of ${stressTotal} (click to stop)` : t`Stress-test patterns`, 'textContent');
}

function renderPanel() {
    if (ui) keepFocus(drawPanel);
}
let drawnInfo = null; // the script info the panel shows
function drawPanel() {
    panelDirty = false;
    drawnInfo = ensureInfo();
    renderHeadStatus();
    const s = buildSummary();
    const c = s.counts;
    const lines = [];
    lines.push(t`${c.active} of ${c.total} scripts active (${typeCounts(c)}). ${s.chatLen} messages in this chat.`);
    if (c.noNeedle || c.redos) {
        lines.push(dim(t`Patterns to look at: no fixed text ${c.noNeedle}, backtracking risk ${c.redos} (exponential ${c.redosExp}).`));
    }
    const breakdown = t`prefilter ${s.skipped}, cache ${s.hits}, streaming ${s.streamSkipped}`
        + (hooksAvailable ? ', ' + t`HTML cache ${s.htmlBypass}` : '') + (hooksAvailable ? ', ' + t`saved results ${s.bypass - s.htmlBypass}` : '');
    if (!settings.profiler) lines.push(t`① is off: runs are neither counted nor timed.`);
    if (!s.calls && !s.skips) {
        if (settings.profiler) lines.push(dim(t`No runs measured yet. Render a message or reopen the chat.`));
    } else {
        lines.push(t`Regex ran ${fig('runs', s.calls)} times, ${fig('ms', fmtMs(s.total) + ' ms')} in total.`);
        lines.push(s.saved !== null
            ? t`${fig('skipped', s.skips)} runs were skipped (${breakdown}), saving about ${fig('saved', fmtMs(s.saved) + ' ms')}.`
            : t`${fig('skipped', s.skips)} runs were skipped (${breakdown}). The time saved is known once some runs have been measured.`);
        if (s.fast) lines.push(dim(fastText(s.fast)));
        if (s.boosted) lines.push(dim(boostText(s.boosted)));
        if (s.prep) lines.push(dim(esc(prepText(s.prep)) + '.'));
    }
    if (s.live) lines.push((s.live.share >= LIVE_SHARE ? String : dim)(esc(liveText(s.live)) + '.'));
    if (s.pipe.available && s.pipe.passes) {
        const { full, htmlHits, paragraph } = s.pipe;
        lines.push([full && dim(esc(pipeText(s.pipe)) + '.'), htmlHits && `${esc(htmlText(s.pipe))}.`, paragraph.passes && dim(esc(paraText(s.pipe)) + '.')].filter(Boolean).join(' '));
        if (s.pipe.light) {
            lines.push(dim((s.saved ?? 0) < ADAPTIVE_SHARE * s.pipe.totalMs
                ? t`The regex stage is under 2% of the renders here: ②③④ have little to save, so the profiler times 1 run in 64. What helps more is under "What SillyTavern's own settings can do".`
                : t`With the features as they are set, the regex stage is under 2% of the renders: the profiler times 1 run in 64.`));
        }
    }
    const felt = feelText(s.feel);
    if (felt || s.pipe.loadMs) {
        lines.push(dim(esc([felt, s.pipe.loadMs ? t`opening this chat rendered for ${fmtMs(s.pipe.loadMs)} ms` : ''].filter(Boolean).join('; ')) + '.'));
    }
    if (s.top && s.calls > 0) {
        lines.push(t`Slowest: <b>${esc(s.top.name)}</b>, ${s.topShare.toFixed(0)}% of the time.` + (s.topShare >= 50 ? ' ' + t`Turning it off or fixing it helps the most.` : ''));
    }
    for (const c of conflicts.values()) {
        lines.push(c.saved
            ? t`<b>${esc(c.earlier.name)}</b> takes what <b>${esc(c.later.name)}</b> looks for out of the message as it is saved (${c.count} times), so swapping them alone changes nothing. Tick the box that <b>${esc(c.later.name)}</b> has ("Alter Chat Display" or "Alter Outgoing Prompt") for <b>${esc(c.earlier.name)}</b> too and list it below <b>${esc(c.later.name)}</b>, or merge them. New messages are then saved with that text, and the model gets it unless "Alter Outgoing Prompt" is ticked.`
            : c.confirmed ? t`Order conflict: <b>${esc(c.earlier.name)}</b> runs first and removes what <b>${esc(c.later.name)}</b> looks for (${c.count} times). Swap them or merge them.`
                : t`Possible order conflict: <b>${esc(c.earlier.name)}</b> runs first and removes text <b>${esc(c.later.name)}</b> needs (${c.count} times). Match not verified: a long input, or a pattern too costly to run again.`);
    }
    if (s.ineffective.length) {
        lines.push(t`Never matched in ${INEFFECTIVE_RUNS}+ runs: <b>${esc(s.ineffective.join(', '))}</b>. Consider turning them off.`);
    }
    if (s.unstored) lines.push(esc(s.unstored) + '.');
    if (s.invalid.length) {
        lines.push(`<span class="rpk-warn">${t`Invalid patterns (${s.invalid.length}), doing nothing: ${s.invalid.map(i => `<b>${esc(i.name)}</b> (${esc(i.error)})`).join('; ')}`}</span>`);
    }
    if (!patched) lines.push(`<span class="rpk-warn">${t`⚠ Could not patch the regex engine — this SillyTavern version is not supported.`}</span>`);
    checkWrapper();
    if (wrapperWarning) lines.push(`<span class="rpk-warn">⚠ ${esc(wrapperWarning)}</span>`);
    if (faultLog.count) lines.push(`<span class="rpk-warn">${esc(faultText())}</span>`);
    lines.push(`<span class="rpk-dim rpk-since">${t`Since ${new Date(statsSince).toLocaleTimeString()}`}</span>`);
    const summary = lines.map(l => `<p>${l}</p>`).join('');
    setContent(ui.summary, summary);
    setContent(ui.pipe, pipeBarHtml(s.pipe));

    setContent(ui.thead, headerHtml());
    const ranks = new Map(s.rows.map((r, i) => [r, i + 1])); // by total time, whatever the sort
    let rows = nameFilter ? s.rows.filter(r => r.name.toLowerCase().includes(nameFilter)) : s.rows;
    if (sortBy) {
        const key = SORT_KEYS[sortBy];
        rows = rows.map((r, i) => [key(r, i), r]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0) * (sortDesc ? -1 : 1)).map(([, r]) => r);
    }
    if (tableHeld()) { // a finger or a button is down on the table: its rows stay as they are until it lets go
        tableStale = true;
    } else {
        tableStale = false;
        ui.rows = rows.slice(0, TABLE_MAX_ROWS);
        renderRows(s, ranks);
        setContent(ui.more, rows.length > TABLE_MAX_ROWS ? t`Showing ${TABLE_MAX_ROWS} of ${rows.length} scripts: the name filter finds the others.` : '', 'textContent');
    }

    setContent(ui.note, !hooksAvailable
        ? t`⑤, ⑨, the compromise mode and paragraph cache of ④ and the adaptive option of ① need a SillyTavern with the MessageFormatter hooks.`
        : settings.persist && persistDbFailed ? t`⑤: IndexedDB is not available in this browser: results are kept only while the chat is open.`
            : settings.persist ? t`⑤ is on: display results are saved in the browser (IndexedDB) and served when the chat opens again. Changing a script invalidates them automatically.` : '', 'textContent');
    setContent(ui.usage, s.usage, 'textContent');
    setContent(ui.measure, measured ? `<p>${esc(measureText(measured))}</p>` + [measureChange(measured), slowestText(measured)].filter(Boolean).map(l => `<p class="rpk-dim">${esc(l)}</p>`).join('')
        + measureVerdict(measured).map(l => `<p class="rpk-verdict">${esc(l)}</p>`).join('') : '');
    setContent(ui.stress, stressLines().map(l => `<p>${esc(l)}</p>`).join(''));

    const lint = lintRows();
    ui.lint = lint;
    setContent(ui.lintCount, lint.length ? `(${lint.length})` : '', 'textContent');
    setContent(ui.lintList, lint.length ? lint.map((row, i) => `<li data-rule="${row.rule}" data-script="${esc(row.info.name)}" data-i="${i}"><b>${esc(row.info.name)}</b>: ${esc(row.text)}`
        + (row.fix ? ` <span class="menu_button rpk-fix" title="${esc(t`Shows the change and saves it through the regex engine when you confirm`)}">${esc(row.fix.label)}</span>` : '')
        + (row.info.ids.length ? editIcon() : '') + '</li>').join('')
        : `<li class="rpk-dim">${settings.lint ? t`Nothing to report` : t`Lint is off (Limits)`}</li>`);
}

/** The table's rows (ui.rows), with their ranks by total time whatever the sort. */
function renderRows(s, ranks) {
    const { off } = ensureInfo();
    const shown = new Set([...ensureInfo().live.values()].filter(info => info.shows).map(info => info.statKey)); // the scripts that format the display: what the stopwatch renders
    setContent(ui.tbody, ui.rows.map((r, i) => {
        const cls = s.total > 0 && r.totalMs / s.total >= 0.5 ? 'rpk-hot' : '';
        const lit = fmtNeedles(r);
        const m = rowMeasures.get(r);
        const live = isLive(r);
        // the power icon turns a script in use off, and one that is off (its row stays, dimmed) back on
        const power = live ? icon('rpk-off fa-solid fa-power-off', t`Turn this script off`)
            : r.ids.some(id => off.has(id)) ? icon('rpk-on fa-solid fa-power-off', t`Turn this script back on`) : '';
        const actions = (m ? `<span class="rpk-row-ms" title="${esc(t`Without this script the chat renders in ${fmtMs(m.without)} ms instead of ${fmtMs(m.with)} ms (③, ⑤ and ⑨ off)`)}">${m.with >= m.without ? '−' : '+'}${fmtMs(Math.abs(m.with - m.without))} ms</span>` : '')
            + (shown.has(r.key) || (!live && !r.ids.length) ? icon('rpk-measure-row fa-solid fa-stopwatch', t`Measure this chat without this script`) : '')
            + (r.spike ? ' ' + icon('rpk-repro fa-solid fa-copy', t`Copy a repro of the newest spike (pattern, input length and head) for a bug report`) : '')
            + (r.ids.length ? editIcon() + (power && ' ' + power) : '');
        return `<tr class="${cls}${r.ids.length ? ' rpk-script' : ''}${live ? '' : ' rpk-past'}" title="${esc(live ? r.src : t`${r.src} (not in use now: turned off, edited or removed)`)}" data-i="${i}">
          ${td('rank', ranks.get(r))}${td('name', `<div class="rpk-name"><span>${esc(r.name)}</span><span class="rpk-badges">${warnings(r, true).join('')}</span></div>`)}
          ${td('runs', r.calls)}${td('total', fmtMs(r.totalMs))}${td('avg', fmtMs(avgMs(r)))}${td('max', fmtMs(r.maxMs))}
          ${td('repl', fmtMs(r.replMs))}${td('matched', r.matched)}${td('changed', r.changed)}
          ${td('skips', r.skipped)}${td('hits', r.hits)}${td('lit', lit ? esc(lit) : dim(t`none`), lit ? 'rpk-lit' : '', litTitle(r, lit))}
          ${td('act', actions, 'rpk-act')}
        </tr>`;
    }).join('') || `<tr><td colspan="13" class="rpk-dim rpk-empty">${nameFilter && s.rows.length ? t`No script name contains "${esc(nameFilter)}".` : settings.profiler ? t`No runs measured yet. Render a message or reopen the chat.` : t`① is off: runs are neither counted nor timed.`}</td></tr>`);
}

// A pointer down on the table holds its redraws: a refresh between the press and the click would put another script's
// row under the finger (the rows are sorted by time), and the click would act on that script. The hold ends when the
// pointer lets go (TABLE_RELEASE_MS later, so the click comes first) or TABLE_HOLD_MAX_MS after the press.
const TABLE_HOLD_MAX_MS = 3000;
const TABLE_RELEASE_MS = 100;
let tableHeldAt = 0;
let tableStale = false; // a redraw waits for the hold to end
const tableHeld = () => tableHeldAt > 0 && performance.now() - tableHeldAt < TABLE_HOLD_MAX_MS;
function holdTable() {
    tableHeldAt = performance.now();
}
function releaseTable() {
    const pressed = tableHeldAt;
    if (!pressed) return;
    setTimeout(() => {
        if (tableHeldAt !== pressed) return; // pressed again meanwhile (a double tap): that press ends its own hold
        tableHeldAt = 0;
        if (tableStale) renderPanel();
    }, TABLE_RELEASE_MS);
}

/** Turns the scripts of r ({ids, name}) off, or back on, through the engine, with a toast that says so. */
async function switchScript(r, off) {
    if (await saveScript(r.ids, { disabled: off })) toastr.info(switched(r.name, off));
    else toastr.warning(notListed(r.name));
}
/** Opens a script in SillyTavern's regex editor; whether it was found. There is no API: the Regex drawer's row is clicked (id = the script's). */
function openScript(r) {
    const edit = document.getElementById(r.ids[0])?.querySelector('.edit_existing_regex');
    if (edit) edit.click();
    else toastr.warning(notListed(r.name));
    return !!edit;
}

/**
 * Draws parts of the panel without taking the keyboard's place from it: when the focus was on a column title or on a
 * control of a row, the same one has it afterwards.
 */
function keepFocus(draw) {
    const el = document.activeElement;
    const box = [ui.thead, ui.tbody, ui.lintList].find(b => b.contains(el));
    const holder = box && el.closest('th, tr, li');
    // a lint item by its rule and script (the texts repeat), a control by its classes and text (the badges share a class)
    const lintId = (item) => item && item.rule + '\u0000' + item.info.statKey;
    const row = (i) => (box === ui.lintList ? lintId(ui.lint[i]) : ui.rows[i]);
    const ident = (c) => c.className.replace(/\brpk-o(?:n|ff)\b/, 'rpk-power') + '\u0000' + c.textContent;
    const which = holder && { col: holder.dataset.col, row: row(holder.dataset.i), control: el === holder ? null : ident(el) };
    draw();
    if (!which || el.isConnected) return;
    const same = [...box.querySelectorAll('th, tr, li')].find(h => (which.col ? h.dataset.col === which.col : which.row !== undefined && row(h.dataset.i) === which.row));
    (which.control ? [...same?.querySelectorAll('*') ?? []].find(c => ident(c) === which.control) : same)?.focus();
}

function bindUi() {
    const root = document.getElementById('regex_perf_kit');
    const find = (sel) => root.querySelector(sel);
    ui = { root, headStatus: find('#rpk_head_status'), measureButton: find('#rpk_measure'), more: find('#rpk_table_more'), summary: find('#rpk_summary'), pipe: find('#rpk_pipe'), thead: find('#rpk_table thead'), tbody: find('#rpk_table tbody'), note: find('#rpk_persist_note'), usage: find('#rpk_usage'), measure: find('#rpk_measure_result'), stressButton: find('#rpk_stress'), stress: find('#rpk_stress_result'), lintList: find('#rpk_lint_list'), lintCount: find('#rpk_lint_count'), rows: [], lint: [] };

    /** Shows the current settings in the checkboxes and number fields (at start and after a reset). */
    const syncControls = () => {
        for (const key of SWITCHES) find('#' + controlId(key)).checked = settings[key];
        for (const key of NUMBERS) find('#' + controlId(key)).value = settings[key];
        showDependents();
    };
    /** What a dimmed option says: the feature it belongs to that is off (the nearest one). */
    const OFF_NOTES = { profiler: () => t`(① off)`, memo: () => t`(③ off)`, streamingSkip: () => t`(④ off)`, streamingThrottle: () => t`(compromise off)`, fastPath: () => t`(⑥ off)`, htmlMemo: () => t`(⑨ off)` };
    /** Dims the options of a feature that is off, with a note naming it; an option keeps its own setting meanwhile. */
    const showDependents = () => {
        for (const key of SWITCHES) {
            if (!SETTINGS[key].under) continue;
            let off = null;
            for (let up = SETTINGS[key].under; up && !off; up = SETTINGS[up].under) if (!settings[up]) off = up;
            const label = find('#' + controlId(key)).closest('.rpk-feature');
            label.classList.toggle('rpk-inactive', !!off);
            let note = label.querySelector('.rpk-off-note');
            if (!note) {
                note = document.createElement('span');
                note.className = 'rpk-off-note';
                label.querySelector('.rpk-feature-name').append(note);
            }
            setContent(note, off ? OFF_NOTES[off]() : '', 'textContent');
        }
    };
    /** What a changed setting does beyond its value, set by hand or by "Reset settings". */
    const afterChange = (key) => {
        const on = !!settings[key];
        if ((key === 'memo' && !on) || key === 'memoHashKeys') clearMemo(); // entries keyed the other way are useless
        if (key === 'htmlMemo' && !on) htmlMemo.clear();
        if (key === 'freezeGuard') watchFreezes();
        if ((key === 'boost' || key === 'prefilter') && !stressing) stressed.clear(); // it tested the patterns as they ran then
        if ((key === 'breaker' || key === 'freezeGuard') && !on) { // off: nothing it turned off stays skipped
            const tripped = [...stats.values()].filter(s => s.tripped && !!s.froze === (key === 'freezeGuard'));
            tripped.forEach(untrip);
            if (tripped.length) printChat();
        }
        if (key === 'frameStats' && !on) resetFeel(); // off: the figures leave the summary
        if (key === 'listBadges') updateListBadges(); // off: the chips leave at once, not at the list's next rebuild
        if (key === 'memoMaxEntries' || key === 'memoMaxMB') trimMemo();
        if (key === 'htmlMemoMaxEntries' || key === 'htmlMemoMaxMB') trimHtml();
        if (key === 'persist') loadPersisted();
        if (key === 'persistDbMaxMB' && hooksAvailable && !persistFlushTimer) persistFlushTimer = setTimeout(flushPersisted, 0); // evicts beyond the new limit
    };
    for (const key of SWITCHES) {
        const el = find('#' + controlId(key));
        if (SETTINGS[key].hooks && !hooksAvailable) el.disabled = true;
        el.addEventListener('change', () => {
            settings[key] = el.checked;
            saveSettingsDebounced();
            afterChange(key);
            showDependents();
            renderPanel();
        });
    }
    for (const key of NUMBERS) {
        const el = find('#' + controlId(key));
        Object.assign(el, { min: SETTINGS[key].min, max: SETTINGS[key].max });
        el.addEventListener('change', () => {
            if (el.value.trim() !== '' && Number.isFinite(Number(el.value))) settings[key] = settingValue(key, el.value); // else the field shows the value again
            el.value = settings[key];
            saveSettingsDebounced();
            afterChange(key);
            renderPanel();
        });
    }

    syncControls();

    // Open sections are remembered (settings.ui.<section>)
    const uiState = (settings.ui ||= {});
    for (const d of root.querySelectorAll('details[data-section]')) {
        const name = d.dataset.section;
        if (name in uiState) d.open = !!uiState[name];
        d.addEventListener('toggle', () => {
            if (uiState[name] === d.open) return;
            uiState[name] = d.open;
            saveSettingsDebounced();
        });
    }

    find('#rpk_reset_settings').addEventListener('click', () => once('reset', async () => {
        if (!await confirmPopup(`<p>${esc(t`Turn every feature and limit back to its default?`)}</p>`)) return;
        const was = Object.fromEntries(Object.keys(SETTINGS).map(key => [key, settings[key]]));
        Object.assign(settings, defaultSettings); // settings.ui (open sections) is not a feature setting and stays
        for (const key of PER_DEVICE) delete settings[key];
        syncControls();
        for (const key of Object.keys(SETTINGS)) if (settings[key] !== was[key]) afterChange(key);
        clearMemo();
        htmlMemo.clear();
        saveSettingsDebounced();
        renderPanel();
        toastr.info(t`Settings restored to their defaults.`);
    }));
    find('#rpk_refresh').addEventListener('click', renderPanel);
    find('#rpk_reset').addEventListener('click', () => { resetStats(); renderPanel(); toastr.info(t`Stats reset.`); });
    for (const [id, build] of [['rpk_copy', buildReportText], ['rpk_copy_json', () => JSON.stringify(buildReportData(), null, 2)], ['rpk_copy_csv', buildReportCsv]]) {
        find('#' + id).addEventListener('click', () => copyText(build, t`Report copied to the clipboard.`));
    }
    find('#rpk_clear_persist').addEventListener('click', () => once('clear', async () => {
        const n = await clearPersistedCache();
        toastr.info(t`Removed ${n} persistent cache entries.`);
        renderPanel();
    }));
    /** A measurement from the panel: not during a stream, one at a time, after the "Measuring..." toast had a moment to paint. */
    const measuring = async (fn) => {
        if (liveStream()) {
            toastr.warning(t`Wait until the generation finishes.`);
            return;
        }
        const m = await measureAlone(async () => {
            toastr.info(t`Measuring...`);
            await new Promise(resolve => setTimeout(resolve, 20));
            return fn();
        });
        if (!isResult(m)) toastr.info(measureNote(m));
        else if (m.messages !== undefined) toastr.success(measureText(m)); // a full measurement (a row's shows in its row)
    };
    find('#rpk_measure').addEventListener('click', () => {
        if (measureBusy) { // whatever started it, the button stops the running measurement
            measureStop = true;
            showMeasureProgress();
            return;
        }
        measuring(measureNow);
    });
    ui.stressButton.addEventListener('click', () => {
        if (stressing) stressing.stop = true;
        else stressTest().then((text) => { if (!stressed.size) toastr.info(text, 'Regex Perf Kit'); }); // nothing to test: the panel shows no result
    });
    ui.thead.addEventListener('click', (e) => {
        const th = e.target.closest('th');
        const col = th?.dataset.col;
        if (!SORT_KEYS[col]) return;
        if (sortBy === col) sortDesc = !sortDesc;
        else [sortBy, sortDesc] = [col, col !== 'name' && col !== 'lit' && col !== 'rank']; // numbers largest first, text A to Z
        const { title } = th;
        const name = th.textContent.replace(/ [▾▴]$/, '');
        renderPanel();
        if (title && noHover()) toastr.info(title, name); // a touch screen shows no tooltip: the column's explanation
    });
    find('#rpk_filter').addEventListener('input', (e) => {
        nameFilter = e.target.value.trim().toLowerCase();
        renderPanel();
    });
    ui.tbody.addEventListener('click', (e) => {
        if (e.target.closest('.rpk-undo, .rpk-open')) return; // the breaker's controls, see onTripControl()
        const r = ui.rows[e.target.closest('tr[data-i]')?.dataset.i];
        if (!r) return;
        if (e.target.closest('.rpk-measure-row')) {
            measuring(async () => {
                const m = await measureOpenChat(r);
                if (isResult(m)) rowMeasures.set(r, m);
                renderPanel();
                return m;
            });
        } else if (e.target.closest('.rpk-spike')) { // ⚡: scroll to the message of the newest spike
            const id = r.spike ? spikeMessage(r.spike) : null; // now: the messages can have moved since the row was drawn
            if (id !== null) jumpToMessage(id, r.spike);
            else toastr.info(e.target.closest('.rpk-spike').title, r.name);
        } else if (e.target.closest('.rpk-badge')) { // the other marks: their explanation (a touch screen shows no tooltip)
            toastr.info(e.target.closest('.rpk-badge').title, r.name);
        } else if (e.target.closest('.rpk-repro')) {
            if (r.spike) copyText(`${r.src}\n${r.spike.len} chars\n${JSON.stringify(r.spike.head)}`);
        } else if (r.ids.length) {
            const power = e.target.closest('.rpk-off, .rpk-on');
            if (!power) {
                openScript(r);
            } else if (power.classList.contains('rpk-off')) {
                once('off', () => switchScript(r, true));
            } else { // back on: the scripts of this row that are off, not one that was edited into another pattern's row
                const { off } = ensureInfo();
                once('off', () => switchScript({ ids: r.ids.filter(id => off.has(id)), name: r.name }, false));
            }
        }
    });
    ui.tbody.addEventListener('pointerdown', holdTable);
    for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, releaseTable, true);
    ui.lintList.addEventListener('click', (e) => {
        const shown = ui.lint[e.target.closest('li[data-i]')?.dataset.i];
        if (!shown) return;
        // the script may have been edited since the list was drawn: the finding as it is now, if it still is one
        const row = lintRows().find(x => x.rule === shown.rule && x.info.find === shown.info.find && x.info.ids.join() === shown.info.ids.join());
        if (!row) {
            renderPanel();
            return;
        }
        if (e.target.closest('.rpk-fix')) {
            once('fix', async () => {
                const ok = await confirmPopup(`<p>${esc(t`Change the pattern of "${row.info.name}"?`)}</p><pre class="rpk-report rpk-wrap">${esc(String(row.info.find ?? ''))}</pre><p>→</p><pre class="rpk-report rpk-wrap">${esc(row.fix.patch.findRegex)}</pre>`);
                if (!ok) return;
                if (await saveScript(row.info.ids, row.fix.patch)) toastr.success(t`Saved: ${row.info.name}`);
                renderPanel();
            });
        } else if (e.target.closest('.rpk-edit')) {
            openScript(row.info);
        }
    });

    // Auto-refresh when the stats changed, at most every RENDER_MIN_MS, of what is on screen: the panel's content and
    // the cost chips each keep their own flag, so a hidden one is drawn as soon as it shows and costs nothing until then.
    const content = find('.inline-drawer-content');
    watchShown(content);
    const refresh = () => {
        if (statsDirty) {
            statsDirty = false;
            panelDirty = chipsDirty = true;
        }
        if (document.hidden) return; // a background tab: drawn when it comes back
        if (isShown(content) && ensureInfo() !== drawnInfo) panelDirty = true; // a script was switched or edited, with nothing run since
        renderHeadStatus(); // shown with the panel collapsed too
        refreshChips();
        if (panelDirty && isShown(content)) {
            panelDirty = false;
            requestAnimationFrame(renderPanel);
        }
    };
    whenShown = refresh;
    document.addEventListener('visibilitychange', refresh);
    setInterval(() => {
        installListBadges();
        refresh();
    }, RENDER_MIN_MS);
}

const FLASH_MS = 1600; // how long a message ⚡ jumped to stays marked
/** Whether the primary pointer cannot hover (a touch screen): tooltips are not shown there. */
const noHover = () => !!globalThis.matchMedia?.('(hover: none)').matches;

/**
 * ⚡: scrolls the chat to the message of a script's newest spike and marks it for a moment. The panel can cover the
 * chat (a phone), so a toast says where it went; a message that is not on screen is said to be so.
 */
function jumpToMessage(id, spike) {
    const mes = document.querySelector(`#chat .mes[mesid="${id}"]`) ?? document.querySelector(`.mes[mesid="${id}"]`);
    if (!mes) {
        toastr.info(t`Message #${id} is not on screen: it was not loaded ("# Msg. to Load") or has been deleted.`);
        return;
    }
    mes.scrollIntoView({ block: 'center' });
    mes.classList.add('rpk-flash');
    setTimeout(() => mes.classList.remove('rpk-flash'), FLASH_MS);
    toastr.info(t`Scrolled to message #${id}: its newest spike took ${fmtMs(spike.ms)} ms on ${spike.len} characters.`);
}

/** Panel actions under way, by name: a second click while one runs does nothing (a double click, a slow save). */
const actionsRunning = new Set();
async function once(name, fn) {
    if (actionsRunning.has(name)) return;
    actionsRunning.add(name);
    ui?.root.classList.add('rpk-busy-' + name);
    try {
        await fn();
    } finally {
        actionsRunning.delete(name);
        ui?.root.classList.remove('rpk-busy-' + name);
    }
}

/**
 * Copies text (or what a function returns) to the clipboard, with a toast either way. A page served over plain HTTP
 * (SillyTavern opened by its LAN address from a phone, say) has no navigator.clipboard, and the API can refuse a page
 * without focus: a selected hidden text field and execCommand('copy') copy then.
 */
async function copyText(text, done = t`Copied to the clipboard.`) {
    const value = typeof text === 'function' ? text() : text;
    let copied = false;
    if (navigator.clipboard?.writeText) {
        try {
            await navigator.clipboard.writeText(value);
            copied = true;
        } catch { /* copied below */ }
    }
    if (!copied) copied = copyBySelection(value);
    if (copied) toastr.success(done);
    else toastr.warning(t`Could not copy — use the /regexperf command to see the report in a popup.`);
}
function copyBySelection(value) {
    const area = document.createElement('textarea');
    area.value = value;
    area.readOnly = true; // no on-screen keyboard
    area.style.cssText = 'position: fixed; top: 0; left: 0; width: 1px; height: 1px; opacity: 0;';
    (document.querySelector('dialog[open]:last-of-type') ?? document.body).append(area); // a modal dialog keeps the focus
    try {
        area.focus();
        area.select();
        area.setSelectionRange(0, value.length); // iOS selects nothing on select() alone
        return document.execCommand('copy');
    } catch {
        return false;
    } finally {
        area.remove();
    }
}

const SLASH_USAGE = `reset | text | json | csv | measure | stress | off <${t`script name`}> | on <${t`script name`}>`;
function registerSlash() {
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE, callGenericPopup, POPUP_TYPE } = ctx();
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'regexperf',
        callback: async (_named, unnamed) => {
            const [, verb = '', rest = ''] = /^(\S*)\s*([\s\S]*)$/.exec(String(unnamed ?? '').trim());
            const arg = verb.toLowerCase();
            // SillyTavern shows nothing of what a command typed in the chat box returns: an outcome is a toast too
            const told = (text, kind = 'info') => {
                toastr[kind](text, 'Regex Perf Kit');
                return text;
            };
            if (arg === 'reset') {
                resetStats();
                renderPanel();
                return told(t`Stats reset`, 'success');
            }
            if (arg === 'json') return JSON.stringify(buildReportData(), null, 2);
            if (arg === 'csv') return buildReportCsv();
            if (arg === 'off' || arg === 'on') return told(await switchByName(rest, arg === 'off'));
            if (arg === 'measure') {
                if (liveStream()) return told(t`Wait until the generation finishes.`, 'warning');
                const m = await measureAlone(measureNow);
                return isResult(m) ? told(measureText(m)) : told(measureNote(m), 'warning');
            }
            if (arg === 'stress') return told(await stressTest());
            if (arg && arg !== 'text') return told(t`Unknown argument "${verb}". Use: ${SLASH_USAGE}`, 'warning');
            const text = buildReportText();
            if (arg !== 'text') {
                await callGenericPopup(`<pre class="rpk-report">${esc(text)}</pre>`, POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true });
            }
            return text;
        },
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: esc(SLASH_USAGE), // SillyTavern shows it as HTML
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: false,
            }),
        ],
        helpString: t`<div>Shows the Regex Perf Kit report in a popup. <code>/regexperf reset</code> resets the stats, <code>/regexperf text</code> returns it as text, <code>/regexperf json</code> and <code>/regexperf csv</code> as data, <code>/regexperf measure</code> re-renders this chat with the features off and on, <code>/regexperf stress</code> looks for patterns that can freeze the page, <code>/regexperf off &lt;script name&gt;</code> turns a script off, <code>/regexperf on &lt;script name&gt;</code> back on.</div>`,
    }));
}

// ---- Init ----

if (extensionSettings.disabledExtensions?.includes('regex')) {
    console.log('[RegexPerf] the built-in Regex extension is disabled: its scripts do not run until it is turned on; the panel and the caches stay ready.');
}
patchProvider();
// SillyTavern marks the page once a generation is underway (deactivateSendButtons(): body[data-generating]). A start
// it gives up on before that (no backend connection, the server unreachable) emits no end event: it ends after a grace
// period, and one that gets underway later (a slow server) starts again when the mark appears.
const START_GRACE_MS = 3000;
function underway() {
    return document.body.dataset.generating === 'true' || !!liveStream();
}
let startSeq = 0;
let replying = false; // a reply was announced and has not ended
let quiets = 0; // extensions' requests announced since then that have not
/** type: the generation's, as SillyTavern announces it; none when only the page's mark says that one is under way. */
function startGeneration(type) {
    checkWrapper();
    generating = true;
    if (type === 'quiet') {
        quiets++;
    } else if (type !== undefined) {
        [genPrep, genLive] = [newPrep(), newLive()];
        replying = true;
        quiets = 0;
    }
    prepping = replying && !quiets;
    clearStreamCaches();
    startFrames();
    const seq = ++startSeq;
    setTimeout(() => { if (seq === startSeq && generating && !underway()) endGeneration(false); }, START_GRACE_MS);
}
/** given: SillyTavern said so (else it has not marked the page for a while: a slow start can still go on). */
function endGeneration(given = true) {
    generating = prepping = false;
    if (given && quiets) quiets--; // an extension's request, made while the reply was prepared
    else if (given) replying = false;
    clearStreamCaches();
    for (const w of wrapped.values()) w._meta?.inc.clear(); // ④ holds the streamed text
    rerenderSkipped();
}
eventSource.on(event_types.GENERATION_AFTER_COMMANDS, (type, _params, dryRun) => { if (!dryRun) startGeneration(type ?? 'normal'); });
// First in line: SillyTavern calls the listeners one after the other, waiting for each, and does not wait for them itself.
// Behind a slow one (an extension that makes an image of the reply) this ended the next reply's generation in mid-stream.
for (const event of [event_types.GENERATION_ENDED, event_types.GENERATION_STOPPED]) eventSource.makeFirst(event, () => endGeneration());
if (globalThis.document) { // not in the tests' Node
    new MutationObserver(() => { if (!generating && underway()) startGeneration(); })
        .observe(document.body, { attributes: true, attributeFilter: ['data-generating'] });
}
/**
 * ④: a stream that ended in an error has no final render, so the message would keep its raw live text: rendered once
 * more. At once, before SillyTavern announces the message: what other extensions then add to it stays. One the user
 * stopped gets its final render in a moment, so there it is looked at after that.
 */
function rerenderSkipped() {
    const id = streamSkippedMsg;
    if (id === null) return;
    const render = () => {
        if (streamSkippedMsg !== id) return; // its final render came after all
        streamSkippedMsg = null;
        if (!st.chat[id]) return;
        try { st.updateMessageBlock(id, st.chat[id]); } catch (e) { console.warn('[RegexPerf] ④ could not render the stopped message again', e); }
    };
    if (st.streamingProcessor?.isStopped) render();
    else setTimeout(render, 0);
}
observeLongTasks();
watchFreezes();
function tryCheckScripts(type) {
    try {
        checkBundledScripts(type);
    } catch (e) { console.warn('[RegexPerf] checking the scripts of the character or preset failed', e); }
}
// First in line: the Regex extension asks to allow the scripts, and prints the chat with them, in its listeners.
eventSource.makeFirst(event_types.PRESET_CHANGED, () => tryCheckScripts(SCRIPT_TYPES.PRESET));
eventSource.makeFirst(event_types.CHAT_CHANGED, () => { for (const type of [SCRIPT_TYPES.SCOPED, SCRIPT_TYPES.PRESET]) tryCheckScripts(type); });
let loadHintShown = false; // once per session
let chatOpen = null; // the chat (⑤'s key) of the last CHAT_CHANGED: SillyTavern sends it again when it reloads a chat
eventSource.on(event_types.CHAT_CHANGED, () => {
    chatChanges++;
    clearStreamCaches();
    const context = ctx();
    loadPersisted(context);
    const chatKey = persistChatKeyNow(context);
    const opened = chatKey !== chatOpen; // another chat, not the same one printed again (a script toggled, edited)
    chatOpen = chatKey;
    if (chatKey !== measuredChat) { // "This chat" must not show another chat's figures
        measured = null;
        rowMeasures.clear();
        measuredChat = chatKey;
        statsDirty = true;
    }
    const now = performance.now();
    // the render burst that just ended: timed display passes, else profiled regex calls
    const [burstEnd, burstFrom] = hooksAvailable ? [passLastEnd, passBurstStart] : [lastCall, burstStart];
    const loadMs = now - burstEnd < BURST_GAP_MS ? burstEnd - burstFrom : 0;
    pipe.loadMs = loadMs;
    if (!loadHintShown && loadMs > settings.loadHintMs) {
        loadHintShown = true;
        toastr.info(t`Rendering this chat took ${(loadMs / 1000).toFixed(1)} s. A lower "# Msg. to Load" (User Settings) opens chats faster.`, 'Regex Perf Kit', { timeOut: 15000 });
    }
    if (settings.autoMeasure && opened && chatKey !== null && !liveStream()) {
        setTimeout(async () => { // once the page has settled
            if (liveStream()) return;
            const m = await measureAlone(measureNow);
            if (isResult(m)) toastr.info(measureText(m), 'Regex Perf Kit');
        }, 500);
    }
});
// ⑤ best effort before the tab closes or hides: a tab killed at once can lose the last 200 ms of rows
const flushNow = () => { if (persistPending.size) flushPersisted(); };
globalThis.addEventListener?.('pagehide', flushNow);
globalThis.document?.addEventListener?.('visibilitychange', () => {
    frameLast = 0; // a hidden tab paints no frames: the first one after it is not a late one
    if (document.visibilityState === 'hidden') flushNow();
});
// ⑤: a chat or a character SillyTavern deletes takes its stored results along (not awaited by the event)
eventSource.on(event_types.CHAT_DELETED, (name) => { if (name) forgetChats(chatNamed('c:', name)); });
eventSource.on(event_types.GROUP_CHAT_DELETED, (id) => { if (id) forgetChats(chatNamed('g:', id)); });
eventSource.on(event_types.CHARACTER_DELETED, (data) => {
    const avatar = data?.character?.avatar;
    if (avatar) forgetChats((key) => key.startsWith(`c:${avatar}:`));
});
// and what was stored under an old name is never asked for again
eventSource.on(event_types.CHAT_RENAMED, ({ avatarId, groupId, oldFileName, newFileName } = {}) => {
    if (oldFileName && oldFileName !== newFileName) forgetChats(chatNamed(groupId ? `g:${groupId}:` : `c:${avatarId}:`, oldFileName));
});
eventSource.on(event_types.CHARACTER_RENAMED, (oldAvatar, newAvatar) => {
    if (oldAvatar && oldAvatar !== newAvatar) forgetChats((key) => key.startsWith(`c:${oldAvatar}:`));
});
if (event_types.ITEMIZED_PROMPTS_LOADED) eventSource.on(event_types.ITEMIZED_PROMPTS_LOADED, readBeforePrint);
// not at APP_READY: "Auto-load Last Chat" prints its chat before
try { installPersistHooks(); } catch (e) { console.warn('[RegexPerf] persist hooks failed', e); }
if (hooksAvailable && settings.persist) openPersistDb();
eventSource.on(event_types.APP_READY, () => {
    try {
        const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (container) {
            container.insertAdjacentHTML('beforeend', settingsHtml());
            bindUi();
            document.addEventListener('click', onTripControl); // ⑧ Undo / Open script, in toasts and the table
            renderPanel();
        }
    } catch (e) { console.warn('[RegexPerf] UI init failed', e); }
    try { registerSlash(); } catch (e) { console.warn('[RegexPerf] slash command failed', e); }
    console.log('[RegexPerf] ready. patched=', patched, 'persistHooks=', hooksAvailable);
});

// Test cases for tests/run.mjs. Each case gets {open, each}: open(variant) boots one harness page, each(scenario)
// runs a scenario from harness/scenarios.js on a fresh page per variant and returns {none, baseline, current}.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/** @type {[string, (t: {open: Function, each: Function}) => Promise<void>][]} */
export const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const num = (s) => Number(String(s).replace(/[^\d.-]/g, ''));
const row = (rows, name) => rows.find(x => x.Script === name) ?? assert.fail(`no row ${name}`);
/** Rows of the extension's text report, each keyed by the column headers. */
function reportRows(text) {
    const lines = text.split('\n');
    const head = lines.indexOf('') + 1; // the table header follows the first blank line
    const cols = lines[head].split(' | ');
    const end = lines.indexOf('', head); // the table ends at the next blank line (sections may follow)
    return lines.slice(head + 1, end === -1 ? undefined : end).filter(Boolean).map(l => Object.fromEntries(l.split(' | ').map((v, i) => [cols[i], v])));
}

/** Asserts two record lists ([label, value][]) are identical, naming the first differing record. */
function sameRecords(a, b, what, skip = () => false) {
    assert.equal(a.length, b.length, `${what}: record count`);
    let compared = 0;
    for (let i = 0; i < a.length; i++) {
        assert.equal(a[i][0], b[i][0], `${what}: record ${i} label`);
        if (skip(a[i][0])) continue;
        compared++;
        if (a[i][1] !== b[i][1]) {
            assert.fail(`${what}: "${a[i][0]}" differs\n        ${JSON.stringify(a[i][1])}\n     vs ${JSON.stringify(b[i][1])}`);
        }
    }
    return compared;
}

for (const profile of ['default', 'allOn', 'allOff', 'tinyMemo', 'compromise']) {
    test(`equivalence (${profile}): baseline and current give SillyTavern's own output`, async ({ each }) => {
        const r = await each('equivalence', { profile });
        const live = (label) => label.startsWith('live display');
        // With streaming skip on, display scripts are skipped while live by design: compare those renders with the
        // baseline only (compromise mode, which the baseline lacks, formats them partially: compare it with neither).
        const vsNone = profile === 'allOff' ? () => false : live;
        const n = sameRecords(r.none.records, r.current.records, 'none vs current', vsNone);
        sameRecords(r.baseline.records, r.current.records, 'baseline vs current', profile === 'compromise' ? live : () => false);
        assert.ok(n > 1500, `compared ${n} records`);
        // The workload must exercise the extension: fewer regex executions than plain SillyTavern...
        if (profile !== 'allOff') assert.ok(r.current.nativeReplaces < r.none.nativeReplaces * 0.8, `executions ${r.current.nativeReplaces} vs ${r.none.nativeReplaces}`);
        // ...and visibly skip display scripts while streaming.
        if (profile !== 'allOff') assert.ok(r.none.records.some(([l, v], i) => live(l) && v !== r.current.records[i][1]), 'streaming skip had no effect');
    });
}

test('harness: every variant boots and the extension patches the engine', async ({ each }) => {
    const r = await each('smoke');
    assert.equal(r.none.wrapped, false);
    assert.equal(r.baseline.wrapped, true);
    assert.equal(r.current.wrapped, true);
    assert.equal(r.none.out, 'Hello [b]world[/b]!');
    assert.deepEqual(r.baseline.out, r.none.out);
    assert.deepEqual(r.current.out, r.none.out);
});

test('item 1: case-insensitive prefilter decides like the regex engine (σ/Σ/ς, µ/μ, ſ)', async ({ each }) => {
    const r = await each('caseFold');
    assert.deepEqual(r.none, ['ΟΔΟ[sigma]', 'οδο[sigma]', 'a 5[micrometre] grain', '[sun]day', '[sophia]']);
    assert.notDeepEqual(r.baseline, r.none, 'baseline skips these (bug reproduced)');
    assert.deepEqual(r.current, r.none);
});

test('item 2: an edited replacement is used after a chat reload or preset switch without clear()', async ({ each }) => {
    const r = await each('staleEdit');
    assert.deepEqual(r.none, ['A there', 'B there', 'C there']);
    assert.notDeepEqual(r.baseline, r.none, 'baseline returns the old cached output (bug reproduced)');
    assert.deepEqual(r.current, r.none);
});

test('item 3: matched text containing {{macros}} or <USER> is not served from the memo', async ({ each }) => {
    const r = await each('macroInMatch');
    assert.deepEqual(r.none, ['Hi (Ann) and (Ann)', 'Hi Ann', ' waves', 'Hi (Bob) and (Bob)', 'Hi Bob', 'Cat waves', 'Roll (1)', 'Roll (2)']);
    assert.notDeepEqual(r.baseline, r.none, 'baseline reuses the first result (bug reproduced)');
    assert.deepEqual(r.current, r.none);
});

test('item 4: ⑤ persisted display output refreshes after a persona or character rename', async ({ each }) => {
    const r = await each('persistNames');
    assert.deepEqual(r.none, ['Ann and Cat  waves', 'Ann and Cat  waves', 'Bob and Cat  waves', 'Bob and Kit Cat waves']);
    assert.notDeepEqual(r.baseline, r.none, 'baseline keeps the old names (bug reproduced)');
    assert.deepEqual(r.current, r.none);
});

test('item 5: escaped-substitution scripts are recognized, memoized and stream-skipped; literal column shows the used needle', async ({ each }) => {
    const r = await each('escapedSubst');
    assert.equal(r.none.first, '<b>hello</b>');
    assert.equal(r.current.first, r.none.first);
    assert.equal(r.none.live, '<b>hello</b>');
    // baseline: unknown script, so no memo and no streaming skip
    assert.ok(r.baseline.second > 0);
    assert.equal(r.baseline.live, '<b>hello</b>');
    assert.match(r.baseline.report, /\(알 수 없음\)/);
    assert.match(r.baseline.report, /^\d+ \| \(알 수 없음\) \|.*\| - \|/m, 'baseline shows no literal for the unknown /abc/');
    // current: second render is a memo hit, display script skipped while streaming, named row, real literal
    assert.equal(r.current.second, 0);
    assert.equal(r.current.live, 'Dr. A (B): hello');
    assert.match(r.current.report, /^\d+ \| Escaped char \|/m);
    assert.match(r.current.report, /^\d+ \| [^|]+ \|.*\| "abc" \|/m, 'the unknown /abc/ row shows its needle');
});

test('item 8: extractNeedle cases and differential fuzz in Chrome (prefilter never skips a match)', async ({ each }) => {
    const seed = Math.floor(Math.random() * 2 ** 31);
    const r = await each('needleFuzz', { seed, patterns: 15000 }, { variants: ['current'] });
    assert.deepEqual(r.current.cases.unsupported, [], 'Chrome supports every case');
    assert.ok(r.current.fuzz.skips > 15000, `seed ${seed}: ${JSON.stringify(r.current.fuzz)}`);
});

test('item 8: group and alternation literals prefilter; optional astral characters under u are not needles', async ({ each }) => {
    const r = await each('needleCoverage');
    assert.deepEqual(r.none.out, ['He said <q>hi</q> and left.', 'a b ']);
    assert.notDeepEqual(r.baseline.out, r.none.out, 'baseline skips the 💬? script (bug reproduced)');
    assert.deepEqual(r.current.out, r.none.out);
    assert.ok(r.baseline.groupRuns > 0 && r.baseline.altRuns > 0, 'baseline has no needle for these');
    assert.equal(r.current.groupRuns, 0, 'group literal prefilters');
    assert.equal(r.current.altRuns, 0, 'alternation prefilters');
});

test('AND prefilter: every mandatory literal must be present; messages shorter than the least match are skipped', async ({ each }) => {
    const r = await each('needleAnd');
    assert.deepEqual(r.none.out, ['xab aby', 'xab only', '!', '123', '#', 'has </status> only', 'ok']);
    assert.deepEqual(r.baseline.out, r.none.out);
    assert.deepEqual(r.current.out, r.none.out);
    assert.deepEqual(r.baseline.both, [1, 1, 1, 0, 0, 0, 0], 'baseline checks one literal');
    assert.deepEqual(r.current.both, [1, 0, 1, 0, 0, 0, 0], '"xab" and "aby" must both be present');
    assert.deepEqual(r.baseline.five, [1, 1, 1, 1, 1, 1, 1], 'baseline always runs a pattern without literals');
    assert.deepEqual(r.current.five, [1, 1, 0, 0, 1, 1, 1], 'a 3-character message (or "!" left by Both) cannot contain 5 digits');
    assert.deepEqual(r.baseline.tag, [0, 0, 0, 0, 0, 1, 1]);
    assert.deepEqual(r.current.tag, [0, 0, 0, 0, 0, 0, 1], 'the opening tag is mandatory too');
    const rows = reportRows(r.current.report);
    assert.equal(row(rows, 'Both').Literal, '"xab" & "aby"');
    assert.equal(row(rows, 'Both')['Min length'], '4');
    assert.match(row(rows, 'Five').Literal, /^- \(Only classes/);
    assert.equal(row(rows, 'Five')['Min length'], '5');
    assert.equal(row(rows, 'Tag').Literal, '"</status>" & "<status>"');
    assert.equal(row(rows, 'Tag')['Min length'], '17');
});

test('shared literal check: one scan per literal per input across scripts; displayed messages keep theirs for re-renders', async ({ each }) => {
    const want = Array(3).fill('no tags here but 2 and <D> ' + 'words '.repeat(50)); // D is case-sensitive
    const save = await each('litMemo', { display: false });
    for (const v of ['none', 'baseline', 'current']) assert.deepEqual(save[v].out, want, v);
    assert.deepEqual(save.none.perRender, [0, 0, 0], 'plain SillyTavern scans nothing');
    assert.deepEqual(save.baseline.perRender, [5, 5, 5], 'baseline: every script scans on every render');
    assert.deepEqual(save.current.perRender, [5, 5, 5], 'save path: each of the three literals once per render ("<a>" is shared), plus the order-conflict checks of "<b>" and "<d>" on the input A2 changed');
    const display = await each('litMemo', { display: true }, { variants: ['baseline', 'current'] });
    for (const v of ['baseline', 'current']) assert.deepEqual(display[v].out, want, v);
    assert.deepEqual(display.baseline.perRender, [5, 5, 5]);
    assert.deepEqual(display.current.scans, { '<a>': 1, '<b>': 2, '<d>': 2 }, 'display path: each literal once ("<b>" and "<d>" also on the input A2 changed, for the order-conflict check)');
    assert.deepEqual(display.current.perRender, [5, 0, 0], 're-renders scan nothing');
});

test('item 6: the memo has a memory budget with LRU eviction', async ({ each }) => {
    const r = await each('memoBudget');
    for (const v of ['none', 'baseline', 'current']) assert.ok(r[v].ok, `${v} output`);
    assert.equal(r.baseline.runsFirst, 0, 'baseline keeps all 100 x 10k-char entries (count cap only)');
    assert.equal(r.current.runsFirst, 1, 'the oldest entry was evicted by the 1 MB budget');
    assert.equal(r.current.runsLast, 0, 'the newest entry is still cached');
    const [first, second, third] = r.current.whole;
    assert.equal(first, 100);
    assert.ok(second < 80 && third === second, `a prompt larger than the budget reuses what fits: ${second} and ${third} of 100 run`);
});

test('item 7: no getContext() per display script outside a generation; exact check during one', async ({ each }) => {
    const r = await each('streamingCheck', null, { hooks: false }); // the engine alone, as before the MessageFormatter hooks
    assert.deepEqual([r.none.idle, r.none.live, r.none.finished, r.none.afterStop], ['AB', 'AB', 'AB', 'AB']);
    assert.ok(r.baseline.idleContexts > 0, 'baseline builds the context for every display script');
    assert.equal(r.current.idleContexts, 0);
    assert.equal(r.current.dryRunContexts, 0, 'dry runs never stream');
    assert.equal(r.current.idle, 'AB');
    assert.equal(r.current.live, 'ab', 'display scripts are skipped while the stream is live');
    assert.equal(r.current.finished, 'AB');
    assert.equal(r.baseline.afterStop, 'ab', 'baseline keeps skipping after the generation stopped');
    assert.equal(r.current.afterStop, 'AB', 'finished messages get their display scripts');
});

test('extra: scripts sharing a pattern keep their own replacement and streaming behavior', async ({ each }) => {
    const r = await each('sharedPattern');
    assert.deepEqual(r.none, ['A  B', 'A <details><thinking>x</thinking></details> B', 'bar']);
    assert.notDeepEqual(r.baseline, r.none, 'baseline serves one script the other one\'s memo entry (bug reproduced)');
    assert.deepEqual(r.current, r.none);
});

test('extra: ⑤ persisted display output refreshes when the message depth or a script\'s placement changes', async ({ each }) => {
    const r = await each('persistDepth');
    assert.deepEqual(r.none, ['Hi <meter>', 'Yo!', 'Hi [HP]', 'Next <meter>', 'Yo!!']);
    assert.notDeepEqual(r.baseline, r.none, 'baseline shows the stored depth-0 output and the old placement (bug reproduced)');
    assert.deepEqual(r.current, r.none);
});

// Words the Korean UI keeps in English: product and SillyTavern setting names, slash command verbs, data formats,
// units, the test's script names.
const EN_ALLOWED = /Regex Perf Kit(?: report)?|SillyTavern|MessageFormatter|IndexedDB|staging|regexperf|reset|text|json|csv|measure|stress|\boff\b|JSON|CSV|Status card|Greedy|Nobody|Digits|status|nothing-here|\bms\b|\bMB\b|\bKB\b|\bST\b|{{(?:user|char|persona|group)}}|\bfuse\b|\bHTML\b|PerformanceObserver|think|dotAll|Chromium|Safari|\biOS\b|regex|markdown|sanitize/g;

/** What the Korean panel must say (the plain-language wording of the panel redesign), as shown on screen. */
const KO_PANEL = [
    '① 프로파일러', '② 리터럴 프리필터', '③ 결과 캐시',
    '④ 스트리밍 중 표시용 스크립트 건너뛰기', '절충안: 완성된 줄은 계속 꾸미기', '⑤ 영구 캐시 (브라우저에 저장)',
    '</status>', // the example tag in ②'s description survives HTML insertion
    '한도', '현재 채팅으로 측정', '리포트 복사', '측정 초기화', '새로고침', '저장된 결과 삭제 (현재 채팅)',
    '정규식 실행', '건너뛴 실행', '부터 측정', '표 읽는 법', '설정만으로 할 수 있는 것',
    '스크립트', '총 ms', '평균', '최대', '치환', '변경', '스킵', '히트', '리터럴',
];

test('item 17: Korean locale shows the plain-language panel in Korean; nothing is left untranslated', async ({ each }) => {
    const r = await each('uiTexts', null, { locale: 'ko-kr', variants: ['current'] });
    const all = r.current.all;
    const shown = r.current.texts.join('\n') + '\n' + all; // texts: before the stats reset, so the run sentences are there
    for (const text of KO_PANEL) assert.ok(shown.includes(text), `panel text "${text}"`);
    assert.match(r.current.report, /^측정 시작: .*채팅 메시지 \d+개$/m);
    assert.match(r.current.report, /절약 추정: (?:≈[\d.]+ ms \(건너뛴 \d+회 × 스크립트별 평균 실행 시간\)|아직 계산할 수 없음 \(측정된 실행 없음\))/);
    assert.match(r.current.report, /^순위 \| 스크립트 \| 출처 \| 실행 \| /m);
    for (const toast of ['측정값 초기화 완료.']) assert.ok(r.current.toasts.includes(toast), `toast "${toast}"`);
    assert.match(r.current.help, /\/regexperf stress/);
    const leftover = (all + '\n' + r.current.report + '\n' + r.current.help.replace(/<[^>]+>/g, ' ')).replace(EN_ALLOWED, '').match(/[A-Za-z]{3,}/g);
    assert.equal(leftover, null, 'untranslated English in the Korean UI');
});

test('numbers: the panel never shows a saved-time estimate without measured runs, and hides patterns that did nothing', async ({ each }) => {
    const r = await each('numbers', null, { variants: ['current'] });
    assert.equal(r.current.before.figures.saved, undefined, 'no runs yet: no estimate at all');
    assert.match(r.current.before.summary, /No runs measured yet/);
    assert.equal(r.current.before.rows, 0, 'wrapped but never run or skipped: no table rows');
    assert.match(r.current.before.empty, /No runs measured yet/);
    assert.equal(r.current.skippedOnly.figures.saved, undefined, 'only prefilter skips, no measured run: still no estimate');
    assert.match(r.current.skippedOnly.summary, /once some runs have been measured/);
    assert.equal(r.current.skippedOnly.figures.skipped, '3');
    assert.equal(r.current.skippedOnly.rows, 1, 'a script that was skipped is listed');
    assert.equal(r.current.skippedOnly.skipped, '3');
    assert.equal(r.current.few.figures.saved, undefined, 'a script\'s first runs compile its pattern: nothing to estimate from yet');
    assert.match(r.current.after.figures.saved, /^[\d.]+ ms$/);
    assert.equal(r.current.after.figures.runs, '6');
    assert.doesNotMatch(r.current.after.panel, /\b0\.00\b/, 'exact zeros are shown as 0');
});

test('missing literals are explained: the Literal cell tooltip and the report say why ② cannot prefilter', async ({ each }) => {
    const en = await each('uiTexts', null, { locale: 'en', variants: ['current'] });
    assert.match(en.current.litTitles.Digits, /^Only classes, escapes or wildcards: no literal character\nShortest possible match: 1 characters/);
    assert.equal(en.current.litTitles.Greedy, 'Shortest possible match: 2 characters. ② skips shorter messages.');
    assert.equal(row(reportRows(en.current.report), 'Digits').Literal, '- (Only classes, escapes or wildcards: no literal character)');
    const ko = await each('uiTexts', null, { locale: 'ko-kr', variants: ['current'] });
    assert.match(ko.current.litTitles.Digits, /^문자 클래스/);
    assert.match(reportRows(ko.current.report).find(x => x['스크립트'] === 'Digits')['리터럴'], /^- \(문자 클래스/);
});

test('item 17: English locale shows no Korean', async ({ each }) => {
    const r = await each('uiTexts', null, { locale: 'en', variants: ['current'] });
    const hangul = [r.current.all, r.current.report, r.current.help, ...r.current.toasts].join('\n').match(/[가-힣ㄱ-ㅎ]+/g);
    assert.equal(hangul, null);
});

test('item 17: every Korean string resolves under SillyTavern\'s real ko-kr.json (no key collisions)', async ({ each }) => {
    const entries = Object.entries(JSON.parse(readFileSync(new URL('../locales/ko-kr.json', import.meta.url), 'utf8')));
    assert.ok(entries.length > 50, `parsed ${entries.length} entries`);
    const r = await each('translations', entries, { locale: 'ko-kr', variants: ['current'] });
    assert.deepEqual(r.current, []);
});

test('locale files: the Korean table lives in locales/ko-kr.json; a locale without a file keeps the English UI', async ({ each }) => {
    const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /const KO = \{/, 'no inline translation table');
    assert.match(src, /locales\/\$\{localeFile\}\.json/, 'loads the locale file');
    const ko = await each('uiTexts', null, { locale: 'ko', variants: ['current'] });
    assert.ok(ko.current.all.includes('① 프로파일러'), 'a bare "ko" locale uses the ko-kr file');
    const xx = await each('uiTexts', null, { locale: 'xx-yy', variants: ['current'] });
    assert.ok(xx.current.all.includes('① Measure run time (profiler)'), 'no file: English');
});

test('item 9: "Measure on this chat" renders with the features off and on and shows the time saved', async ({ each }) => {
    const r = await each('measure', null, { variants: ['baseline', 'current'] });
    assert.equal(r.baseline, null, 'baseline has no such button');
    const m = /\((\d+)\D+\): ([\d.]+) ms .*?, ([\d.]+) ms .*?([-\d.]+) ms .*?\(([-\d]+)%\)/.exec(r.current.text);
    assert.ok(m, r.current.text);
    const [messages, off, on, saved, pct] = m.slice(1).map(Number);
    assert.equal(messages, 8);
    assert.ok(off > on * 2, `the prefilter skips the slow script: ${r.current.text}`);
    assert.ok(Math.abs(saved - (off - on)) <= 0.1 + off * 0.01, 'saved = off - on');
    assert.ok(Math.abs(pct - (off - on) / off * 100) <= 1);
    assert.ok(r.current.statsUnchanged, 'measuring does not count as activity');
    assert.ok(r.current.chatUnchanged);
});

test('per-row stopwatch: re-renders the chat without that script and shows the ms it costs inline; stats restored', async ({ each }) => {
    const r = await each('rowMeasure', null, { variants: ['baseline', 'current'] });
    assert.equal(r.baseline, null, 'baseline has no stopwatch');
    const m = /^([−+])([\d.]+) ms$/.exec(r.current.text);
    assert.ok(m, `inline difference: ${JSON.stringify(r.current.text)}`);
    assert.equal(m[1], '−', 'the chat is faster without the slow script');
    const t = /renders in ([\d.]+) ms instead of ([\d.]+) ms/.exec(r.current.title);
    assert.ok(t, r.current.title);
    const [without, with_] = t.slice(1).map(Number);
    assert.ok(with_ > without * 1.5, `the slow script dominates: ${r.current.title}`);
    assert.ok(Math.abs(Number(m[2]) - (with_ - without)) <= 0.1 + with_ * 0.01, 'shown difference = with - without');
    assert.equal(r.current.boldHas, false, 'only the measured row shows a time');
    assert.ok(r.current.toasts.includes('Measuring...'));
    assert.ok(r.current.statsUnchanged, 'measuring does not count as activity');
    assert.ok(r.current.chatUnchanged);
});

test('order conflicts: an earlier script removing what a later one would have matched is flagged; unrelated pairs are not', async ({ each }) => {
    const r = await each('orderConflict');
    assert.deepEqual(r.none.out, ['a y b 0 ', 'a y b 1 ', 'a y b 2 ', 'plain R text', 'no y:  here']);
    assert.deepEqual(r.baseline.out, r.none.out);
    assert.deepEqual(r.current.out, r.none.out);
    assert.doesNotMatch(r.baseline.report, /Order conflict/);
    const text = '"Strip tag" runs first and removes what "Tagged" would have matched: 3 times';
    assert.equal(r.current.taggedBadge, text);
    assert.deepEqual(r.current.otherBadges, [null, null, null]);
    assert.match(r.current.summary, /Order conflict: Strip tag runs first and removes what Tagged looks for \(3 times\)\. Swap them or merge them\./);
    assert.match(r.current.report, new RegExp(`^Order conflicts \\(an earlier script removed what a later one looks for\\)\n${text.replace(/[()"]/g, '\\$&')}, e\\.g\\. "a <x>y b 0 "$`, 'm'));
    assert.match(row(reportRows(r.current.report), 'Tagged').Warnings, /order conflict/);
    const long = (await each('orderConflict', { long: true }, { variants: ['current'] })).current;
    assert.match(long.taggedBadge, /removes the literal "Tagged" looks for: 3 times \(match not verified: a long input, or a pattern too costly to run again\)$/, 'inputs over 4000 characters are not re-run');
});

test('per-message time: "Measure on this chat" lists the 5 slowest messages under the result and in the report', async ({ each }) => {
    const r = (await each('measure', null, { variants: ['current'] })).current;
    const entry = /#(\d+) \((\d+) chars\) ([\d.]+) ms/g;
    const list = [...r.slowest.matchAll(entry)].map(m => m.slice(1).map(Number));
    assert.equal(list.length, 5, r.slowest);
    assert.match(r.slowest, /^Slowest messages \(features off\): #5 \(33602 chars\) /, 'the six-times-longer message 5 comes first, with its length');
    for (let k = 1; k < list.length; k++) assert.ok(list[k - 1][2] >= list[k][2], 'sorted by time');
    assert.ok(list[0][2] > list[1][2] * 2, `message 5 is clearly slower: ${r.slowest}`);
    assert.ok(r.report.includes('\n' + r.slowest + '\n'), 'the report has the same line');
});


test('item 10: summary shows the estimated time saved, about (hits + streaming skips) x average run time + skips x its matching part', async ({ each }) => {
    const r = await each('insights', null, { variants: ['baseline', 'current'] });
    assert.doesNotMatch(r.baseline.text, /≈/);
    const m = /Estimated time saved: ≈?([\d.]+) ms/.exec(r.current.text);
    assert.ok(m, r.current.text);
    const want = r.current.rows.reduce((acc, x) => acc + (x.runs > 3 ? (x.skips * (x.totalMs - x.replacerMs) + (x.hits + x.streamSkips) * x.totalMs) / x.runs : 0), 0);
    assert.ok(want > 0);
    assert.ok(Math.abs(num(m[1]) - want) <= want * 0.25 + 0.05, `${m[1]} vs ${want}`); // the estimate leaves each script's first 3 of 25 runs out
});

test('item 11: scripts that ran many times without ever matching are flagged; matched is counted apart from changed', async ({ each }) => {
    const r = await each('insights', null, { variants: ['current'] });
    const rows = reportRows(r.current.text);
    assert.ok(num(row(rows, 'Changes').Changed) > 0);
    assert.equal(num(row(rows, 'Changes').Matched), num(row(rows, 'Changes').Changed));
    assert.equal(num(row(rows, 'Never changes').Changed), 0);
    assert.equal(num(row(rows, 'Never changes').Matched), 0);
    assert.equal(num(row(rows, 'Same').Changed), 0, 'the replacement equals the match');
    assert.equal(num(row(rows, 'Same').Matched), 25, 'but it matched on every message');
    for (const name of ['Never changes', 'Slow regex']) assert.match(row(rows, name).Warnings, /no match/, name);
    for (const name of ['Changes', 'Rarely runs', 'Same']) assert.doesNotMatch(row(rows, name).Warnings, /no match/, name);
    assert.match(r.current.text, /Candidates to disable \(ran 20\+ times, never matched\): Slow regex, Never changes$/m, 'slowest first; Same is not listed');
});

test('item 12: replacer (macro) time is measured separately from regex time', async ({ each }) => {
    const r = await each('insights', null, { variants: ['baseline', 'current'] });
    assert.doesNotMatch(r.baseline.text, /Replacer ms/);
    const rows = reportRows(r.current.text);
    const macro = row(rows, 'Slow macro');
    const regex = row(rows, 'Slow regex');
    assert.ok(num(macro['Replacer ms']) >= 150, `30 x 2 ms x 3: ${macro['Replacer ms']}`);
    assert.ok(num(macro['Replacer ms']) >= num(macro['Total ms']) * 0.8);
    assert.ok(num(regex['Total ms']) > 0);
    assert.equal(num(regex['Replacer ms']), 0, 'it never matches, so its replacer never runs');
});

test('item 13: nested quantifiers and execution spikes are flagged', async ({ each }) => {
    const rows = reportRows((await each('insights', null, { variants: ['current'] })).current.text);
    assert.match(row(rows, 'Nested').Warnings, /nested quantifier/);
    assert.match(row(rows, 'Slow macro').Warnings, /spike/);
    assert.ok(num(row(rows, 'Slow macro')['Max ms']) > 50);
    assert.doesNotMatch(row(rows, 'Changes').Warnings, /nested|spike/);
});

test('spike samples: the newest run over 50 ms keeps its input length and first 80 characters, in the ⚡ tooltip and the report', async ({ each }) => {
    const r = (await each('insights', null, { variants: ['current'] })).current;
    const head = '@'.repeat(30) + '2'; // the third (newest) slow input
    const sample = new RegExp(`Last spike: [\\d.]+ ms on 31 characters, starting ${JSON.stringify(head)}`);
    assert.match(r.badges['Slow macro']['⚡'], /^One run took [\d.]+ ms \(more than 50 ms\)\n/);
    assert.match(r.badges['Slow macro']['⚡'], sample);
    const section = r.text.slice(r.text.indexOf('\nSpikes (newest run over 50 ms per script)\n'));
    assert.match(section, new RegExp(`^Slow macro: ${sample.source}$`, 'm'));
    assert.doesNotMatch(section, /^Changes:/m, 'only scripts with a spike');
    assert.equal(row(reportRows(r.text), 'Slow macro').Script, 'Slow macro', 'the table is still parsed up to the section');
    const long = (await each('insights', { longHead: true }, { variants: ['current'] })).current;
    assert.match(long.badges['Slow macro']['⚡'], /on 101 characters, starting "@{80}"(\n|$)/, 'the sample is cut at 80 characters');
});

test('exports and slash verbs: JSON and CSV (buttons and /regexperf), /regexperf measure, /regexperf off <name>', async ({ each }) => {
    const r = (await each('exports', null, { variants: ['current'] })).current;
    const data = JSON.parse(r.json);
    const textRows = reportRows(r.text);
    assert.equal(data.rows.length, textRows.length);
    assert.deepEqual(data.rows.map(x => x.name), textRows.map(x => x.Script), 'same rows in the same order');
    const alpha = data.rows.find(x => x.name === 'Alpha, "quoted"');
    assert.equal(alpha.runs, 3);
    assert.deepEqual(alpha.literal, [['alpha']]);
    assert.equal(alpha.pattern, '/alpha/g');
    assert.equal(data.totals.calls, Number(/Ran (\d+) times/.exec(r.text)[1]));
    assert.equal(typeof data.generatedAt, 'string');
    const csv = r.csv.split('\r\n');
    assert.equal(csv[0], 'Rank,Script,Source,Runs,Total ms,Avg ms,Max ms,Replacer ms,Matched,Changed,Added chars,Skips,Hits,Stream skips,Literal,Min length,Warnings');
    assert.equal(csv.length, 1 + textRows.length);
    assert.ok(csv.some(l => l.includes('"Alpha, ""quoted""",global,3,')), `quoted name: ${csv[1]}`);
    assert.ok(csv.some(l => l.includes(',"""alpha""",5,')), 'the literal column is quoted too');
    assert.deepEqual(r.copied.map(c => c[0]), ['{', 'R'], 'the JSON and CSV buttons copy the same formats');
    assert.deepEqual(Object.keys(JSON.parse(r.copied[0])), Object.keys(data));
    assert.equal(r.copied[1].split('\r\n')[0], csv[0]);
    assert.match(r.measure, /^This chat \(1 messages on screen\): [\d.]+ ms with the features off/);
    assert.match(r.measureShown, /^This chat \(1 messages on screen\)/, 'the panel shows it too');
    assert.equal(r.offMissing, '"nope" is not in the Regex extension\'s list.');
    assert.equal(r.offAmbiguous, 'Turned off: Beta', 'an exact name wins over a longer one containing it');
    assert.equal(r.offExact, 'Already off: Beta', 'the same command again does not turn off another script');
    assert.equal(r.offPartial, 'Turned off: Betamax', 'a unique partial match works');
    assert.equal(r.offNone, 'Usage: /regexperf off <script name>');
    assert.deepEqual(r.disabled, [false, true, true]);
    for (const verb of ['json', 'csv', 'measure', 'stress', 'off']) assert.match(r.help, new RegExp(`/regexperf ${verb}`));
});

test('chat open: optional auto-measure and a one-time hint when the first render was slow', async ({ each }) => {
    const r = (await each('chatOpen', null, { variants: ['current'] })).current;
    assert.deepEqual(r.before, { auto: false, hintMs: 3000 }, 'defaults: off, 3 s');
    assert.equal(r.quiet, 0, 'nothing at the defaults');
    assert.deepEqual([r.afterHint.hints, r.afterHint.measures], [1, 0]);
    assert.match(r.afterHint.text, /^Rendering this chat took 0\.\d s\. A lower "# Msg\. to Load" \(User Settings\) opens chats faster\.$/);
    assert.deepEqual(r.second, { hints: 1, measures: 0 }, 'the hint is shown once per session');
    assert.equal(r.auto.hints, 1);
    assert.equal(r.auto.measures, 1, 'auto-measure ran once after the chat opened');
    assert.match(r.auto.shown, /^This chat \(4 messages on screen\)/);
    assert.equal(r.auto.setting, true);
});

test('reset settings restores the defaults; open sections are remembered across loads', async ({ each }) => {
    const r = (await each('resetSettings', null, { variants: ['current'] })).current;
    assert.deepEqual(r.openAtStart, { limits: false, lint: false, legend: false, tips: false }, 'closed by default');
    assert.deepEqual(r.changed, { prefilter: false, memoMaxEntries: 4, persistDbMaxMB: 2 });
    const features = { ...r.after };
    delete features.ui;
    assert.deepEqual(features, { profiler: true, timeReplacer: true, prefilter: true, memo: true, memoStatic: true, memoPostHoc: true, fastPath: true, fastPathStatic: true, htmlMemo: true, sanitizeMemo: true, markdownMemo: true, htmlMemoMaxEntries: 2000, streamingIncremental: true, streamingParagraphCache: true, adaptive: true, frameStats: false, memoMaxEntries: 50000, memoMaxLen: 20000, streamingSkip: true, streamingThrottle: false, streamingThrottleMs: 500, persist: true, persistMaxLen: 60000, persistDbMaxMB: 64, autoMeasure: false, loadHintMs: 3000, fuse: false, fuseLen: 20000, breaker: false, breakerMs: 500, breakerCount: 3, lint: true, listBadges: true, boost: true, cardCheck: true, freezeGuard: true, schema: 3 }, 'defaultSettings; those that depend on the device are not saved');
    assert.deepEqual(r.controls, { prefilter: true, memoMaxEntries: '50000', persistDbMaxMB: '64' }, 'the controls follow');
    assert.ok(r.saved >= 1, 'saved');
    assert.equal(r.toast, 'Settings restored to their defaults.');
    assert.deepEqual(r.uiAfterOpen, { limits: true }, 'opening a section is remembered');
    assert.deepEqual(r.uiAfterClose, { limits: false });
    const again = (await each('resetSettings', null, { settings: { ui: { limits: true, tips: true } }, variants: ['current'] })).current;
    assert.deepEqual(again.openAtStart, { limits: true, lint: false, legend: false, tips: true }, 'remembered sections open on load');
});

test('other wrappers of RegexProvider.instance.get are noticed, at patch time and later, and warned about once', async ({ each }) => {
    const clean = (await each('wrapperWarning', null, { variants: ['current'] })).current;
    assert.equal(clean.out, 'y');
    assert.doesNotMatch(clean.summary, /get\(\)/, 'no warning normally');
    assert.deepEqual(clean.warns, []);
    const pre = await each('wrapperWarning', null, { prewrap: true, variants: ['baseline', 'current'] });
    assert.equal(pre.baseline.out, 'y');
    assert.doesNotMatch(pre.baseline.summary, /get\(\)/, 'baseline cannot tell');
    assert.equal(pre.current.out, 'y', 'still works');
    assert.match(pre.current.summary, /⚠ Another extension had already replaced the regex engine's get\(\) when Regex Perf Kit loaded/);
    assert.equal(pre.current.warns.length, 1, 'console.warn once');
    assert.equal(pre.current.warnsAfterSecondRender, 1, 'and only once');
    const later = (await each('wrapperWarning', { replaceLater: true }, { variants: ['current'] })).current;
    assert.equal(later.out, 'y');
    assert.match(later.summary, /⚠ Another extension replaced the regex engine's get\(\) after Regex Perf Kit/);
    assert.equal(later.warns.length, 1);
});

test('item 14: a table row opens its script in the regex editor; its off button disables the script', async ({ each }) => {
    const r = await each('rowActions', null, { variants: ['current'] });
    const [alpha, beta] = r.current.ids;
    assert.deepEqual(r.current.events, [`edit ${alpha}`], 'opening uses the drawer; turning off goes through the engine, not the switch');
    assert.deepEqual(r.current.disabled, [false, true]);
    assert.ok(beta);
    assert.equal(r.current.unknownHasActions, false, 'patterns that are not scripts get no actions');
});

test('sortable table: a header click sorts by that column, again flips it; the filter box narrows by name; nothing is saved', async ({ each }) => {
    const r = (await each('sortFilter', null, { variants: ['current'] })).current;
    assert.deepEqual([...r.initial].sort(), ['Alpha', 'Beta', 'Gamma'], 'default: by total time (sub-millisecond runs may tie)');
    assert.deepEqual(r.initialRanks, ['1', '2', '3']);
    assert.deepEqual(r.byRuns, ['Alpha', 'Beta', 'Gamma'], 'runs 4, 3, 0');
    assert.match(r.runsHeader, /Runs ▾$/);
    assert.deepEqual(r.byRunsAsc, ['Gamma', 'Beta', 'Alpha']);
    assert.match(r.runsHeaderAsc, /Runs ▴$/);
    assert.equal(r.ranksAsc[0], String(r.initial.indexOf('Gamma') + 1), 'the # column keeps the rank by total time');
    assert.deepEqual(r.byName, ['Alpha', 'Beta', 'Gamma'], 'text sorts A to Z first');
    assert.deepEqual(r.afterAct, r.byName, 'the actions column is not sortable');
    assert.deepEqual(r.filtered, ['Alpha', 'Beta', 'Gamma'].filter(n => /a/i.test(n)), 'filter "A" is case-insensitive');
    assert.equal(r.noneLeft, 'No script name contains "zzz".');
    assert.deepEqual(r.saved, [], 'sorting and filtering are not settings');
    assert.equal(r.settingsSaves, 0);
});

test('item 15: memo and ⑤ limits are editable (validated) and memo / ⑤ usage is shown', async ({ each }) => {
    const r = await each('limits', null, { variants: ['baseline', 'current'] });
    assert.deepEqual(r.baseline.found, [false, false, false, false]);
    assert.deepEqual(r.current.found, [true, true, true, true]);
    assert.deepEqual(r.current.values, { memoMaxEntries: 4, memoMaxLen: 0, memoMaxMB: 64, persistMaxLen: 123457 });
    assert.match(r.current.usage, /cache: 4 entries/);
    assert.match(r.current.usage, /⑤ saved results: 3 of this chat \([\d.]+ MB, in memory too\), [\d.]+ of 64 MB in all chats/);
});

test('⑤ key: 64 bits of the text, so same-length fnv1a collisions do not share a result; chat-file entries of old versions are left alone', async ({ each }) => {
    const r = await each('persistKey');
    assert.deepEqual(r.none.out, ['zhj0tclp', 'ti0fsnfk', 'ti0fsnfk']);
    assert.deepEqual(r.baseline.out, ['zhj0tclp', 'zhj0tclp', 'zhj0tclp'], 'baseline serves the colliding message the stored result (bug reproduced)');
    assert.deepEqual(r.current.out, [...r.none.out, 'ti0fsnfk'], 'a chat-file entry is not served');
    assert.equal(r.current.rows, 2, 'a row per message text (chat + hash): the text before the edit keeps its row until it ages out');
    assert.match(r.current.key, /^[0-9a-z]+-[0-9a-z]+:8:/, 'two hashes, then the length');
    assert.deepEqual(r.current.legacy, { k: r.current.key, v: 'OLD' }, 'the chat-file entry is left as it was');
    assert.equal(r.current.legacyChatRows, 1, 'the recomputed result went to IndexedDB');
});

test('⑤ budget: beyond the size limit the rows stored longest ago are dropped first; usage is shown against the limit', async ({ each }) => {
    const r = (await each('persistBudget', null, { variants: ['current'] })).current;
    const kept = r.stored.map((v, i) => v ? i : -1).filter(i => i >= 0);
    assert.ok(kept.length >= 17 && kept.length <= 21, `about 19 x 48 KB fit in 90% of 1 MB: ${kept.length}`);
    assert.deepEqual(kept, Array.from({ length: kept.length }, (_, k) => 26 - kept.length + k), 'the newest messages are kept, the oldest dropped');
    assert.ok(r.bytes <= 1048576, 'within the limit');
    assert.match(r.usage, new RegExp(`⑤ saved results: ${kept.length} of this chat \\([\\d.]+ MB, in memory too\\), [\\d.]+ of 1 MB in all chats`));
    assert.equal(r.hasLimit, true);
    assert.equal(r.limit, 2, 'the limit is editable under Limits');
    assert.equal(r.inChat, false, 'nothing is written into the chat');
});

test('item 16: streaming compromise mode formats completed lines at most every N ms; final render is complete', async ({ each }) => {
    const on = await each('streamThrottle', { throttle: true }, { variants: ['current'] });
    const off = await each('streamThrottle', { throttle: false });
    const final = 'A <b>one</b>\nB <b>two</b>\nC <b>three</b>\nD <b>four</b>';
    assert.deepEqual(on.current, [
        'A <b>one</b>\nB **t', 1,
        'A <b>one</b>\nB **two**\nC **th', 0,
        // 2: the incremental run on the new lines plus its check against a full run (the script's first incremental runs)
        'A <b>one</b>\nB <b>two</b>\nC <b>three</b>\nD **f', 2,
        'A <b>one</b>\nB <b>two</b>\nC <b>three</b>\nD **fou', 0,
        final,
    ]);
    assert.deepEqual(off.none.filter(x => typeof x === 'number'), [1, 1, 1, 1], 'plain SillyTavern formats every chunk');
    assert.deepEqual(off.current, off.baseline, 'off by default: same as the baseline (display scripts skipped while live)');
    assert.equal(off.current.at(-1), final);
});

test('release hygiene: manifest version in the changelog, auto_update on, screenshots present and linked', async () => {
    const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
    const manifest = JSON.parse(read('manifest.json'));
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    assert.equal(manifest.auto_update, true);
    assert.match(manifest.homePage, /^https:\/\/github\.com\/Penterson\/st-regex-perf$/);
    assert.match(read('CHANGELOG.md'), new RegExp(`^## ${manifest.version.replace(/\./g, '\\.')} — \\d{4}-\\d{2}-\\d{2}$`, 'm'), 'the changelog has an entry for this version');
    for (const shot of ['docs/screenshot-desktop.png', 'docs/screenshot-mobile.png']) {
        assert.ok(read(shot).length > 10000, shot);
        for (const readme of ['README.md', 'README.en.md']) assert.ok(read(readme).includes(`src="${shot}"`), `${readme} shows ${shot}`);
    }
});

test('unchanged vs baseline: settings, controls, toggles, /regexperf and ⑤ clearing behave as before', async ({ each }) => {
    for (const locale of ['ko-kr', 'en']) {
        const r = await each('ux', null, { locale, variants: ['baseline', 'current'] });
        const added = ['memoMaxMB', 'streamingThrottle', 'streamingThrottleMs', 'persistDbMaxMB', 'autoMeasure', 'loadHintMs', 'ui', 'fastPath', 'memoStatic', 'memoPostHoc', 'profilerSampling', 'timeReplacer', 'fuse', 'fuseLen', 'breaker', 'breakerMs', 'breakerCount', 'lint', 'listBadges', 'fastPathStatic', 'htmlMemo', 'htmlMemoMaxEntries', 'htmlMemoMaxMB', 'streamingIncremental', 'adaptive', 'frameStats', 'streamingParagraphCache', 'boost', 'cardCheck', 'sanitizeMemo', 'markdownMemo', 'freezeGuard', 'schema'];
        assert.deepEqual(Object.keys(r.current.initial).filter(k => !added.includes(k)), Object.keys(r.baseline.initial));
        // ⑤ is on by default since it stores in IndexedDB instead of the chat file (0.5.0); ③ holds the prompt of a long chat (0.14.0)
        for (const [k, v] of Object.entries(r.baseline.initial)) if (!['persist', 'memoMaxEntries'].includes(k)) assert.equal(r.current.initial[k], v, `default ${k}`);
        assert.equal(r.current.initial.persist, true);
        assert.equal(r.current.initial.memoMaxEntries, 50000);
        assert.equal(r.current.initial.streamingThrottle, false);
        const gone = ['rpk_persist_label', 'rpk_htmlMemo_label']; // 0.8.0: ids nothing used
        for (const id of r.baseline.ids) if (!gone.includes(id)) assert.ok(r.current.ids.includes(id), `#${id}`);
        assert.deepEqual({ ...r.current.checked, rpk_persist: 0 }, { ...r.baseline.checked, rpk_persist: 0 });
        assert.deepEqual(r.current.checked.rpk_persist, { checked: true, disabled: r.baseline.checked.rpk_persist.disabled });
        // ⑥ verifies a script's first fast-path runs against SillyTavern's callback, so those runs execute the regex twice
        assert.deepEqual({ ...r.current.toggled, rerun: Math.min(r.current.toggled.rerun, 1) }, r.baseline.toggled);
        // ⑤ now stores the formatted HTML (h) in an IndexedDB row instead of the after-regex text (v / same) in the chat
        assert.deepEqual(r.current.stored, ['at,chat,h,id,k,ms,n,s,sk'], 'a row holds the HTML and, since 0.10.0, the sanitized HTML and its key');
        assert.deepEqual(r.current.storedInChat, [], 'nothing is written into the chat');
        assert.deepEqual(r.baseline.storedInChat, ['k', 'same']);
        // the argument help grew with the new verbs; SillyTavern shows it as HTML (0.8.0: escaped and translated)
        assert.deepEqual(r.current.slash.args, [`reset | text | json | csv | measure | stress | off &lt;${locale === 'ko-kr' ? '스크립트 이름' : 'script name'}&gt; | on &lt;${locale === 'ko-kr' ? '스크립트 이름' : 'script name'}&gt;`]);
        // the button cleared the one row; the chat file held nothing, so it was not saved (the baseline saved its chat)
        assert.deepEqual({ ...r.current.cleared, saved: 0, toast: 0 }, { ...r.baseline.cleared, saved: 0, toast: 0, rows: 0 });
        assert.equal(r.current.cleared.saved, 0);
        if (locale === 'ko-kr') { // the baseline's UI is Korean in every locale
            assert.equal(r.current.cleared.toast, '저장된 결과 1개 삭제 완료.');
            assert.deepEqual({ ...r.current.slash, args: 0, textStarts: 0 }, { ...r.baseline.slash, args: 0, textStarts: 0 });
            assert.equal(r.current.slash.textStarts, 'Regex Perf Kit 리포트 ');
        } else {
            assert.equal(r.current.cleared.toast, 'Removed 1 persistent cache entries.');
            assert.deepEqual({ ...r.current.slash, reset: 0, args: 0 }, { ...r.baseline.slash, reset: 0, args: 0 });
            assert.equal(r.current.slash.reset, 'Stats reset');
        }
    }
});

test('unchanged vs baseline: saved user settings are kept as they are', async ({ each }) => {
    const saved = { profiler: false, prefilter: false, memo: false, memoMaxEntries: 10, memoMaxLen: 99, streamingSkip: false, persist: true, persistMaxLen: 7 };
    const r = await each('ux', null, { settings: saved, variants: ['baseline', 'current'] });
    for (const [k, v] of Object.entries(saved)) {
        assert.equal(r.baseline.initial[k], v);
        assert.equal(r.current.initial[k], v, k);
    }
    assert.deepEqual(r.current.checked, r.baseline.checked);
});

test('feature list 3 row 3: bypass does not stick when something throws between the two hooks', async ({ each }) => {
    const r = await each('bypassStuck', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none, ['y', 'y', true, 'q', 'y']);
    assert.deepEqual(r.current, r.none);
});

test('feature list 3 row 4: ⑤ keys use a display-only version, so editing a prompt script keeps the stored results', async ({ each }) => {
    const r = await each('persistDisplayVersion', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none, ['b p', 0, 'b p', 0, 'b p', 0, 'c p', 0]);
    assert.deepEqual(r.current, ['b p', 0, 'b p', 1, 'b p', 2, 'c p', 0], 'the display script edited: formatted again, and its figures start afresh');
});

test('feature list 3 row 2: a find pattern with a changing macro keeps its script name and ④; nothing is kept of its runs', async ({ each }) => {
    const r = await each('dynamicFind', null, { variants: ['none', 'current'] });
    const allowed = new Set(['X [b] U', '[a] X U']);
    for (const o of [...r.none.outs, ...r.current.outs]) assert.ok(allowed.has(o), o);
    assert.equal(r.current.live, '[a] [b] Ann!', 'display scripts rest while streaming');
    assert.doesNotMatch(r.current.report, /\(unknown\)/);
    const names = r.current.rows.map(x => x.name);
    assert.equal(names.filter(n => n === 'Dyn').length, 1, `one row for the raw pattern: ${names.join(', ')}`);
    assert.ok(names.includes('Var'));
    const dyn = r.current.rows.find(x => x.name === 'Dyn');
    assert.deepEqual([dyn.runs, dyn.hits], [6, 0], JSON.stringify(dyn));
    assert.equal(dyn.streamSkips, 1);
});

test('feature list 1.1: the fast path gives SillyTavern\'s own output for every template (differential fuzz, off vs on)', async ({ each }) => {
    const seed = Math.floor(Math.random() * 2 ** 31);
    const r = await each('fastPathEquivalence', { seed, scripts: 80 }, { variants: ['current'] });
    assert.equal(r.current.mismatch, null, `seed ${seed}: ${JSON.stringify(r.current.mismatch)}`);
    assert.deepEqual(r.current.fallbacks, [], `seed ${seed}: the self-verification disagreed`);
    assert.equal(r.current.compared, 640);
    assert.ok(r.current.fastRuns >= 20, `seed ${seed}: only ${r.current.fastRuns} fast runs`);
});

test('feature list 1.1: the fast path removes the replacer time; matched, changed and the output are unchanged', async ({ each }) => {
    const r = await each('fastPathStats', null, { variants: ['current'] });
    assert.equal(r.current.same, true);
    assert.equal(r.current.off.fastRuns, 0);
    assert.equal(r.current.on.fastRuns, 1);
    assert.equal(r.current.on.replacerMs, 0);
    assert.deepEqual([r.current.on.matched, r.current.on.changed], [r.current.off.matched, r.current.off.changed]);
});

test('feature list 1.1: self-verification turns the fast path off for a script whose replacer disagrees, with a warning', async ({ each }) => {
    const r = await each('fastPathFallback', null, { variants: ['current'] });
    assert.deepEqual(r.current, ['ZZ', true, 'b']);
});

test('feature list 1.1: matched text that assembles a macro with the replacement is still substituted', async ({ each }) => {
    const r = await each('fastPathAssembled', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none, ['Ann', 'Ann and Ann']);
    assert.deepEqual(r.current, r.none);
});

test('feature list 1.2: {{char}} replacements are cached per value set and miss after a rename; {{random}} is never cached', async ({ each }) => {
    const r = await each('memoStatic', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none.outs.slice(0, 5), ['Cat', 'Cat', 'Cat', 'Cat', 'Dog']);
    assert.deepEqual(r.current.outs.slice(0, 5), r.none.outs.slice(0, 5));
    assert.notEqual(r.current.outs[5], r.current.outs[6], 'two rolls');
    assert.equal(r.current.hits.Who, 3, JSON.stringify(r.current.hits));
    assert.equal(r.current.hits.Dice ?? 0, 0);
});

test('feature list 1.2: macro syntax outside the matched text does not prevent caching; inside a match it does', async ({ each }) => {
    const r = await each('memoPostHoc', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none.outs, ['use {{user}} like this: <b>x</b>', 'use {{user}} like this: <b>x</b>', 'say <b>Ann</b> now', 'say <b>Bob</b> now']);
    assert.deepEqual(r.current.outs, r.none.outs);
    assert.equal(r.current.afterOutside, 1, 'the second run was a hit');
    assert.equal(r.current.afterInside, 1, 'a match with macro syntax is never served from the memo');
});

test('feature list 1.2: an unchanged output is stored as a marker, not as a copy', async ({ each }) => {
    const r = (await each('memoSame', null, { variants: ['current'] })).current;
    assert.equal(r.same, true);
    assert.equal(r.hits, 1);
    assert.equal(r.bytes, r.len * 2 + 200, `bytes ${r.bytes} for a ${r.len}-character input`); // and the entry itself
});

test('feature list 3 row 5: script info is rebuilt on events or a change in the script lists, never on a timer', async ({ each }) => {
    const r = (await each('rebuilds', null, { variants: ['current'] })).current;
    assert.deepEqual(r.outs, ['AB', 'Ab']);
    assert.equal(r.builds[1], r.builds[0], 'no rebuild while nothing changed');
    assert.equal(r.builds[2], r.builds[0] + 1, 'one rebuild after the switch, caught by the snapshot');
    assert.deepEqual(r.active, [2, 2, 1]);
});

test('feature list 1.4: "Measure on this chat" yields to the page while it runs', async ({ each }) => {
    const r = (await each('measureAsync', null, { variants: ['current'] })).current;
    assert.match(r.text, /^This chat \(120 messages on screen\)/);
    assert.ok(r.ticks >= 2, `the page ran ${r.ticks} timer ticks around the measurement`);
    assert.ok(r.maxGap < 100, `the longest stretch without a turn: ${r.maxGap} ms (a light chat needs few yields; heavy messages: see measureSlices)`);
});

test('feature list 1.3: ⑤ usage is kept as rows are stored and dropped, and matches a scan of the database', async ({ each }) => {
    const r = (await each('persistAccounting', null, { variants: ['current'] })).current;
    for (const [shown, scanned] of [r.a, r.b]) {
        assert.deepEqual({ entries: shown.entries, bytes: shown.bytes }, scanned, 'this chat');
        assert.deepEqual({ entries: shown.dbRows, bytes: shown.dbBytes }, scanned, 'all chats: this page has the one chat');
        assert.ok(scanned.bytes <= r.max && scanned.entries >= 5, JSON.stringify(scanned));
    }
});

test('⑤ IndexedDB: rows come back when the chat opens again, two chats keep rows of their own, clearing is per chat', async ({ each }) => {
    const r = await each('persistDb', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.current.first.map(x => x[0]), r.none.first.map(x => x[0]));
    assert.deepEqual(r.current.second.map(x => x[0]), r.none.second.map(x => x[0]));
    assert.equal(r.current.rowsA, 3);
    assert.equal(r.current.rowsAll, 6, 'the other chat got rows of its own');
    assert.equal(r.current.again[0], r.none.first[0][0]);
    assert.ok(r.current.again[1] < 10, `served from the row read back from IndexedDB (${r.current.again[1]} characters converted)`);
    assert.equal(r.current.hits, 1);
    assert.equal(r.current.toast, 'Removed 3 persistent cache entries.');
    assert.deepEqual(r.current.rowsAfterClear, { a: 0, b: 3 });
    assert.match(r.current.usage, /⑤ saved results: 0 of this chat \([\d.]+ MB, in memory too\), [\d.]+ of 64 MB in all chats/);
    assert.equal(r.current.inChat, false);
});

test('feature list 1.3: sampled profiling after 1000 runs; the replacer timing can be turned off', async ({ each }) => {
    const r = (await each('sampling', null, { variants: ['current'] })).current;
    assert.equal(r.sampled.sampled, true);
    for (const k of ['runs', 'changed', 'matched']) assert.ok(Math.abs(r.sampled[k] - 1100) <= 8, `${k}: ${JSON.stringify(r.sampled)}`);
    assert.deepEqual(r.untimed, { runs: 5, replacerMs: 0, matched: 5, sampled: false });
});

test('feature list 1.3: the panel refreshes on its own after activity, on a frame, not on a timer', async ({ each }) => {
    const r = (await each('autoRefresh', null, { variants: ['current'] })).current;
    assert.equal(r.immediately, r.before, 'nothing is rendered inside the regex call');
    assert.notEqual(r.later, r.before, 'rendered within 1.3 s without the refresh button');
    assert.equal(r.later, '7');
});

test('feature list 1.5: with the fuse and the breaker off (defaults) a risky script runs as always; the analyzer flags it', async ({ each }) => {
    const r = await each('breakerFuse', { mode: 'off' }, { variants: ['none', 'current'] });
    assert.deepEqual(r.none.outs, ['Y' + 'a'.repeat(1500) + ' Q', 'x'.repeat(22) + ' Q', 'x'.repeat(22) + ' Q', 'Y Q']);
    assert.deepEqual(r.current.outs, r.none.outs);
    assert.deepEqual(r.current.after, { fused: 0, broken: 0, tripped: false, redos: 'exp' });
    assert.deepEqual(r.current.plain, { fused: 0, broken: 0, tripped: false, redos: null });
    assert.equal(r.current.toast, '');
});

test('feature list 1.5: the fuse skips inputs over fuseLen for risky scripts only', async ({ each }) => {
    const r = (await each('breakerFuse', { mode: 'fuse' }, { variants: ['current'] })).current;
    assert.deepEqual(r.outs, ['xxy' + 'a'.repeat(1500) + ' Q', 'x'.repeat(22) + ' Q', 'x'.repeat(22) + ' Q', 'Y Q']);
    assert.deepEqual(r.after, { fused: 1, broken: 0, tripped: false, redos: 'exp' });
    assert.deepEqual(r.plain, { fused: 0, broken: 0, tripped: false, redos: null }, 'the long input ran through the plain script');
});

test('feature list 1.5: the circuit breaker turns a script off after N long runs, with an Undo in the toast', async ({ each }) => {
    const r = (await each('breakerFuse', { mode: 'breaker' }, { variants: ['current'] })).current;
    assert.deepEqual(r.outs.slice(0, 3), ['Y' + 'a'.repeat(1500) + ' Q', 'x'.repeat(22) + ' Q', 'x'.repeat(22) + ' Q']);
    assert.equal(r.outs[3], 'xxy Q', 'skipped after the trip');
    assert.deepEqual(r.after, { fused: 0, broken: 1, tripped: true, redos: 'exp' });
    assert.match(r.toastText, /^"Risky" was turned off for this session: 2 runs took over 5 ms\. Undo Open script$/);
    assert.match(r.toast, /class="rpk-undo interactable" role="button" tabindex="0"/);
    assert.equal(r.undone, 'Y Q', 'Undo turns it back on');
});

test('feature list 1.5: the report and the badges explain each backtracking risk with a rewrite suggestion', async ({ each }) => {
    const r = (await each('redosReport', null, { variants: ['current'] })).current;
    assert.deepEqual(r.redos.Nested, { severity: 'exp', kind: 'nested', snippet: '(?:\\w+\\s?)+' });
    assert.deepEqual(r.redos.Adjacent, { severity: 'poly', kind: 'adjacent', snippet: '\\s*\\s*' });
    assert.deepEqual(r.redos.Fine, { severity: null, kind: null, snippet: null });
    assert.deepEqual(r.redos.Dot, { severity: null, kind: 'dotalt', snippet: '(.|\\n)*', cls: '[^\\r\\u2028\\u2029]' });
    assert.match(r.badges.Nested['(a+)+'], /^Exponential backtracking: nested quantifier \(\?:\\w\+\\s\?\)\+\. Repeat one thing only/);
    assert.match(r.badges.Adjacent['a*a*'], /^Polynomial backtracking: adjacent overlapping quantifiers \\s\*\\s\*\. Merge them/);
    assert.deepEqual(Object.keys(r.badges.Fine), []);
    assert.deepEqual(Object.keys(r.badges.Dot), [], 'a suggestion alone gets no badge');
    const section = r.report.slice(r.report.indexOf('\nBacktracking risks'));
    assert.match(section, /^Nested: exponential: nested quantifier \(\?:\\w\+\\s\?\)\+\. Repeat one thing only: /m);
    assert.match(section, /^Adjacent: polynomial: adjacent overlapping quantifiers \\s\*\\s\*\. Merge them into one quantifier/m);
    assert.match(section, /^Dot: \(\.\|\\n\)\* → the character class \[\\s\\S\]$/m);
    assert.doesNotMatch(section, /^Fine:/m);
    assert.deepEqual([r.counts.redos, r.counts.redosExp], [2, 1]);
});

test('feature list 2.2: invalid patterns are listed with the engine\'s error in the summary, the report and the JSON', async ({ each }) => {
    const r = (await each('invalidList', null, { variants: ['current'] })).current;
    assert.equal(r.out, 'OK (abc', 'SillyTavern leaves the text alone for a broken script');
    assert.equal(r.invalid.length, 1);
    assert.equal(r.invalid[0].name, 'Broken');
    assert.equal(r.invalid[0].type, 'global');
    assert.match(r.invalid[0].error, /Unterminated group/);
    assert.equal(r.counts.invalid, 1);
    assert.match(r.summary, /Invalid patterns \(1\), doing nothing: Broken \(Invalid regular expression: \/\(abc\/g: Unterminated group\)/);
    assert.match(r.report, /^Invalid patterns \(1\)\nBroken: Invalid regular expression: \/\(abc\/g: Unterminated group$/m);
});

test('feature list 2.2: spikes keep a history with the message; the ⚡ badge scrolls to it; a repro can be copied', async ({ each }) => {
    const r = (await each('spikes', null, { variants: ['current'] })).current;
    assert.deepEqual(r.spikes.map(s => s.messageId), [2, 1, 0], 'newest first');
    assert.deepEqual(r.spikes.map(s => s.len), [31, 31, 31]);
    assert.deepEqual(r.scrolled, ['2']);
    assert.match(r.copied, /^\/@\/g\n31 chars\n"@{30}2"$/);
    assert.match(r.title, /Click to scroll to message #2/);
    assert.match(r.title, /\n[\d.]+ ms on 31 characters \(#1\)\n[\d.]+ ms on 31 characters \(#0\)/);
    assert.match(r.report, /^Slow macro: Last spike: [\d.]+ ms on 31 characters, starting "@{30}2" \(#2\)\n {2}[\d.]+ ms \/ 31 \(#1\)\n {2}[\d.]+ ms \/ 31 \(#0\)$/m);
    assert.ok(r.toasts.includes('Copied to the clipboard.'));
});

test('feature list 2.3: lint rows (missing g, group references, double escapes, browser support, duplicates); a fix and the off switch save through the engine', async ({ each }) => {
    const r = (await each('lintRules', null, { variants: ['current'] })).current;
    assert.deepEqual(r.outs, ['bar foo foo 0', 'bar foo foo 1', 'bar foo foo 2', 'xY 1']);
    const rules = Object.fromEntries(r.rows.map(x => [x.rule, x]));
    assert.deepEqual(Object.keys(rules).sort(), ['browser-compat', 'double-escape', 'duplicate', 'group-ref', 'missing-g']);
    assert.deepEqual([rules['missing-g'].script, rules['missing-g'].fix], ['NoG', 'Add g']);
    assert.deepEqual([rules['group-ref'].script, rules['group-ref'].fix], ['Ref', null]);
    assert.deepEqual([rules['double-escape'].script, rules['double-escape'].fix], ['Esc', 'Unescape']);
    assert.deepEqual([rules['browser-compat'].script, rules['browser-compat'].fix], ['Look', null]);
    assert.deepEqual([rules.duplicate.script, rules.duplicate.fix], ['Dup1, Dup2', null]);
    assert.ok(r.lint.some(x => x.rule === 'missing-g' && x.fixable && x.ids.length === 1), JSON.stringify(r.lint));
    assert.equal(r.fixBoxes.length, 2, JSON.stringify(r.fixBoxes));
    for (const box of r.fixBoxes) assert.ok(box.lines <= 1.3 && box.inside, `the ${box.label} button is one line high, inside its row, under SillyTavern's min-content .menu_button: ${JSON.stringify(box)}`);
    assert.ok(r.fixBoxes[0].rowLines <= 1.3, `the button does not make its one-line row taller (SillyTavern's 5px button margin): ${JSON.stringify(r.fixBoxes[0])}`);
    assert.equal(r.fixed, '/foo/g', 'the fix was saved through saveScriptsByType');
    assert.equal(r.off, true, 'turned off through saveScriptsByType, no Regex drawer in the page');
    assert.ok(r.saves >= 2, `saveSettingsDebounced ran for both saves (${r.saves})`);
    assert.ok(r.popups >= 1, 'the fix was confirmed in a popup first');
    assert.ok(r.toasts.includes('Saved: NoG') && r.toasts.includes('Turned off: Ref'), r.toasts.join(' | '));
});

test('feature list 2.1: a cost chip after each script in the Regex extension\'s list, restored when the list is re-rendered', async ({ each }) => {
    const r = (await each('listBadges', null, { variants: ['current'] })).current;
    assert.match(r.chip1 ?? '', /^[\d.]+ ms · \d+%$/, `chip ${r.chip1}`);
    assert.equal(r.chip2, r.chip1);
    assert.equal(r.chipOff, null, 'turning the option off removes the chips at once');
    assert.equal(r.chipOn, r.chip1, 'turning it on again brings them back');
});

test('unchanged vs baseline: without MessageFormatter hooks ⑤ is disabled with a note', async ({ each }) => {
    const r = await each('ux', null, { hooks: false, variants: ['baseline', 'current'] });
    assert.deepEqual({ ...r.current.checked, rpk_persist: 0 }, { ...r.baseline.checked, rpk_persist: 0 });
    assert.equal(r.current.checked.rpk_persist.disabled, true);
    assert.match(r.current.note, /MessageFormatter/);
    assert.deepEqual([r.current.stored, r.current.storedInChat], [[], []], 'nothing is stored without hooks');
    assert.deepEqual(r.baseline.storedInChat, []);
});

// ---- 0.4.0 ----

test('⑨ HTML cache: a re-render reuses the formatted HTML (the converter sees a placeholder), volatile scripts and setting changes miss', async ({ each }) => {
    const r = await each('htmlMemo', { persist: false }, { variants: ['none', 'current'] });
    const n = r.none;
    const c = r.current;
    // the same output every time, with and without the extension
    assert.equal(c.first[0], n.first[0]);
    assert.equal(c.second[0], n.second[0]);
    assert.equal(c.third[0], c.first[0]);
    assert.equal(c.encoded[0], n.encoded[0]);
    assert.ok(c.first[1] > 20, `the first render converted the message (${c.first[1]} chars)`);
    assert.ok(c.second[1] < 10, `the second render converted the placeholder only (${c.second[1]} chars)`);
    assert.equal(c.second[2], 0, 'the converter was not even called for the placeholder (showdown wrapper)');
    assert.equal(c.first[2], 1);
    assert.ok(c.third[1] < 10, 'back to the old markdown settings: the old key hits');
    assert.ok(c.encoded[1] > 20, 'a markdown setting changed: formatted again');
    assert.ok(c.dice[0][1] > 10 && c.dice[1][1] > 10, 'a message a {{random}} script matched is formatted every time');
    assert.equal(c.dice.length, n.dice.length, 'rolls are not compared (random), only that both renders happened');
    assert.ok(c.reasoning[0][1] >= 10 && c.reasoning[1][1] < 10, 'reasoning is cached in memory too');
    assert.equal(c.reasoning[1][0], n.reasoning[1][0]);
    assert.deepEqual(c.stored, [null, null, null], '⑤ off: nothing in the chat');
    assert.equal(c.pipeline.hits, 3, `hits: ${JSON.stringify(c.pipeline)}`);
    assert.ok(c.pipeline.full >= 5 && c.pipeline.stores >= 3, JSON.stringify(c.pipeline));
    assert.ok(Math.abs(c.pipeline.pct - 100) <= 2, `shares add up: ${c.pipeline.pct}`);
    assert.match(c.usage, /⑨ HTML cache: \d+ messages, [\d.]+ of 32 MB/);
    assert.deepEqual(c.bar.map(b => b[0]), ['pipe-regex', 'pipe-markdown', 'pipe-sanitize', 'pipe-hook']);
});

test('⑨ with ⑤: the finished HTML is stored (h) and serves the chat when it opens again', async ({ each }) => {
    const r = (await each('htmlMemo', { persist: true }, { variants: ['current'] })).current;
    assert.deepEqual(r.stored, [null, null, null], 'nothing is written into the chat');
    assert.deepEqual(r.rows, ['at,chat,h,id,k,ms,n,s,sk', 'at,chat,h,id,k,ms,n,s,sk'], 'the message and the reasoning, with their sanitized HTML; not the volatile message');
    assert.ok(r.fromChat[1] < 10, `served from the row read back from IndexedDB (${r.fromChat[1]} chars converted)`);
    assert.equal(r.fromChat[0], r.first[0]);
    assert.ok(r.persistHits >= 1);
});

test('⑨ limits: the memory cap drops the oldest formatted messages first; usage is shown', async ({ each }) => {
    const r = (await each('htmlMemoBudget', null, { variants: ['current'] })).current;
    assert.equal(r.oldest, false, 'the oldest entry was dropped');
    assert.equal(r.newest, true, 'the newest is still there');
    assert.ok(r.bytes <= 1048576 && r.entries >= 2 && r.entries <= 4, JSON.stringify(r)); // of about 300 KB each: the HTML, the conversion and the sanitized HTML
    assert.match(r.usage, /⑨ HTML cache: \d+ messages, [\d.]+ of 1 MB/);
});

test('④ incremental: the line-local analysis refuses anything that can match or look across a line', async ({ each }) => {
    const patterns = {
        '/\\*\\*(.+?)\\*\\*/g': true, '/\\bme\\b/g': true, '/^Step (\\d+):/gm': true, '/[a-z]+$/gm': true, '/(?<=x)y/g': true, '/x(?!y)/g': true,
        '/a|b/g': true, '/[^\\n]+/g': true, '/\\d{2,}/gu': true, '/(a)\\1/g': true,
        '/<s>([\\s\\S]*?)<\\/s>/g': false, '/a\\sb/g': false, '/[^a]/g': false, '/a.b/gs': false, '/\\n/g': false, '/\\W/g': false,
        '/^x/g': false, '/x$/g': false, '/\\[x$|b\\]/g': false, '/(?s:a.b)/g': false, '/(?-m:^x)/gm': false, '/[$^]x/g': true, '/\\$x/g': true, '/x/': false, '/x/gy': false, '/a\\Db/g': false, '/[\\s\\S]/g': false,
    };
    const r = (await each('lineLocal', Object.keys(patterns), { variants: ['current'] })).current;
    assert.deepEqual(r, patterns);
});

test('④ incremental: in compromise mode line-local scripts format the new lines only, with SillyTavern\'s own output', async ({ each }) => {
    const on = await each('streamIncremental', { incremental: true }, { variants: ['none', 'current'] });
    const off = (await each('streamIncremental', { incremental: false }, { variants: ['current'] })).current;
    assert.deepEqual(on.current.outs, on.none.outs, 'every live render equals plain SillyTavern on the same text');
    assert.deepEqual(off.outs, on.none.outs);
    assert.equal(on.current.finalOut, on.none.finalOut);
    assert.deepEqual(on.current.warnings, [], 'no incremental run disagreed with a full run');
    const inc = on.current.incrementalRuns;
    assert.ok(inc.Bold >= 8 && inc.Who >= 8, `incremental runs: ${JSON.stringify(inc)}`);
    assert.equal(inc.Block, 0, 'a multi-line pattern always runs on the whole prefix');
    assert.deepEqual(Object.values(off.incrementalRuns), [0, 0, 0]);
    // after the checked runs, one execution per tick for the line-local scripts (the check doubles the first three)
    const tail = on.current.runs.slice(5);
    assert.ok(tail.every(t => t.Bold === 1 && t.Who === 1 && t.Block === 1), JSON.stringify(on.current.runs));
    assert.ok(on.current.runs.slice(1, 4).every(t => t.Bold === 2), 'the first incremental runs are checked against a full run');
});

test('④ paragraph cache: in compromise mode the converter and the sanitizer see the last paragraph only; every live render equals plain SillyTavern', async ({ each }) => {
    const on = await each('streamParagraphs', { on: true }, { variants: ['none', 'current'] });
    const off = (await each('streamParagraphs', { on: false }, { variants: ['current'] })).current;
    assert.deepEqual(on.current.outs, on.none.outs, 'every live render equals plain SillyTavern on the same text');
    assert.deepEqual(off.outs, on.none.outs);
    assert.equal(on.current.finalOut, on.none.finalOut);
    assert.deepEqual(on.current.warnings, [], 'no split render disagreed with a whole one');
    const p = on.current.paragraph;
    // 4 boundaries appear while the reply grows (after the first paragraph, the heading, the paragraph before the fence, the fence): 4 renders take a new finished part from the whole text, the others reuse it
    assert.ok(p.passes >= 8 && p.hits === p.passes - 4 && p.fallbacks === 0, `split renders: ${JSON.stringify(p)}`);
    assert.deepEqual(off.paragraph, { passes: 0, hits: 0, fallbacks: 0 });
    // the last tick: the whole reply is there, the converter and the sanitizer saw the paragraph being written (after the quote block, which is never a boundary)
    const last = on.current.steps.length - 1;
    assert.ok(on.current.steps[last].length > 200, `reply length ${on.current.steps[last].length}`);
    assert.ok(on.current.chars[last] < off.chars[last] / 3, `converted ${on.current.chars[last]} of ${off.chars[last]} characters on the last tick`);
    assert.ok(on.current.sanChars[last] < off.sanChars[last] / 3, `sanitized ${on.current.sanChars[last]} of ${off.sanChars[last]} characters on the last tick`);
    // a tick that finishes a paragraph converts the whole text, and the paragraph being written apart
    const split = on.current.chars.map((n, i) => n !== off.chars[i]).indexOf(true);
    assert.ok(split > 0 && on.current.chars[split] > off.chars[split] && on.current.chars[split] < off.chars[split] * 1.5, `the first split tick (${split}) converted ${on.current.chars[split]} vs ${off.chars[split]} characters`);
    assert.match(on.current.text, /^④ paragraph cache: \d+ streaming renders reused the finished paragraphs' HTML and converted the last paragraph only \(\d+ renders were split\)$/m);
});

for (const mode of ['rest', 'live']) {
    test(`④ paragraph cache without the compromise (${mode === 'rest' ? 'display scripts resting, the default' : '④ off'}): the converter and the sanitizer see the last paragraph only, every live render as without it`, async ({ each }) => {
        const on = await each('streamParagraphs', { on: true, mode }, { variants: ['none', 'current'] });
        const off = (await each('streamParagraphs', { on: false, mode }, { variants: ['current'] })).current;
        assert.deepEqual(on.current.outs, off.outs, 'every live render equals the whole conversion in the same mode');
        if (mode === 'live') assert.deepEqual(on.current.outs, on.none.outs, 'and, with ④ off, plain SillyTavern');
        assert.equal(on.current.finalOut, on.none.finalOut);
        assert.deepEqual(on.current.warnings, [], 'no split render disagreed with a whole one');
        assert.ok(on.current.paragraph.passes >= 8 && on.current.paragraph.fallbacks === 0, JSON.stringify(on.current.paragraph));
        assert.deepEqual(off.paragraph, { passes: 0, hits: 0, fallbacks: 0 });
        const last = on.current.steps.length - 1;
        assert.ok(on.current.chars[last] < off.chars[last] / 3, `converted ${on.current.chars[last]} of ${off.chars[last]} characters on the last tick`);
        assert.ok(on.current.sanChars[last] < off.sanChars[last] / 3, `sanitized ${on.current.sanChars[last]} of ${off.sanChars[last]} characters on the last tick`);
    });
}

test('④ paragraph cache: a conversion that depends on the whole text fails the first self-check, and the message goes back to whole renders', async ({ each }) => {
    const r = await each('streamParagraphs', { on: true, converter: 'numbered' }, { variants: ['none', 'current'] });
    assert.deepEqual(r.current.outs, r.none.outs, 'the checked render returned the whole conversion');
    assert.equal(r.current.finalOut, r.none.finalOut);
    assert.equal(r.current.warnings.length, 1, JSON.stringify(r.current.warnings));
    assert.match(r.current.warnings[0], /split markdown differed from the whole one for message #0/);
    assert.deepEqual(r.current.paragraph, { passes: 0, hits: 0, fallbacks: 1 });
    assert.equal(r.current.chars.length, r.current.steps.length, 'one conversion count per tick');
    assert.ok(r.current.chars.every((n, i) => n >= r.current.steps[i].length), 'after the fallback every tick converts the whole text');
});

test('⑥ static-macro fast path: {{char}}/{{user}} templates per name set give SillyTavern\'s output, also with $ in a name and a {{char}} trim string', async ({ each }) => {
    const on = await each('fastPathStatic', { on: true }, { variants: ['none', 'current'] });
    const off = (await each('fastPathStatic', { on: false }, { variants: ['current'] })).current;
    assert.deepEqual(on.none.outs.slice(0, 2), ['Cat! and Cat!', 'Ann greets Bob and Cat (is here)']);
    assert.deepEqual(on.none.outs.slice(-3), ['Do$g $1! and Do$g $1!', 'Ann greets Bob and Do$g $1 (is here)', 'A$&B greets Bob and Do$g $1 (is here)']);
    assert.deepEqual(on.current.outs, on.none.outs);
    assert.deepEqual(off.outs, on.none.outs);
    assert.deepEqual(on.current.warnings, [], 'no template disagreed with the callback');
    assert.ok(on.current.fast.Who >= 2 && on.current.fast.Both >= 2 && on.current.fast.Trim >= 2, `fast runs after the checked ones: ${JSON.stringify(on.current.fast)}`);
    assert.deepEqual(off.fast, { Who: 0, Both: 0, Trim: 0 });
});

test('① adaptive: when regex is a negligible share of the renders, the profiler samples 1 in 64 and the panel says so; the measurement gives a verdict', async ({ each }) => {
    const r = (await each('adaptive', null, { variants: ['current'] })).current;
    assert.equal(r.light, true, `light mode after 70 passes with regex at ${r.regexPct}%`);
    assert.ok(r.regexPct <= 2, `regex share ${r.regexPct}% (rounded)`);
    assert.equal(r.sampled, true);
    assert.match(r.summary, /under 2% of the renders here/);
    assert.match(r.legend, /One display render: [\d.]+ ms on average, \d+% of it the regex stage \(with the features as they are set\)\./);
    assert.ok(r.verdict.some(v => /regex stage was \d+%, markdown \d+%, sanitizing \d+%/.test(v)), JSON.stringify(r.verdict));
    assert.ok(r.verdict.some(v => /Messages over a frame/.test(v)), JSON.stringify(r.verdict));
    assert.ok(r.verdict.some(v => /What helps more: User Settings/.test(v)), JSON.stringify(r.verdict));
});

test('① verdict: an unfelt saving comes with the SillyTavern settings hint, whatever share of a tiny render it is', async ({ each }) => {
    const stages = { off: { regex: 0, markdown: 99, sanitize: 1, hook: 0 } };
    const r = (await each('verdictLines', {
        // a fast CI runner: 4 ms saved out of 10 is a 40% share, still under a frame for the whole chat
        unfeltBigShare: { off: 10, on: 6, messages: 10, over16: { off: 0, on: 0 }, stages },
        // a felt saving on short messages: no hint, the extension is what helps
        felt: { off: 200, on: 100, messages: 20, over16: { off: 3, on: 0 }, stages },
        // a negligible regex stage with a "saving" over a frame that is only noise between two renders: the stage split decides
        negligibleNoise: { off: 230, on: 205, messages: 70, over16: { off: 0, on: 0 }, stages: { off: { regex: 2, markdown: 226, sanitize: 1, hook: 1 } } },
    }, { variants: ['current'] })).current;
    const hint = v => v.some(l => /What helps more: User Settings/.test(l));
    assert.ok(r.unfeltBigShare.some(l => /no difference a user can feel/.test(l)) && hint(r.unfeltBigShare), JSON.stringify(r.unfeltBigShare));
    assert.ok(!r.felt.some(l => /no difference a user can feel/.test(l)) && !hint(r.felt), JSON.stringify(r.felt));
    assert.ok(r.negligibleNoise.some(l => /under 2% of the render with the features off/.test(l)) && hint(r.negligibleNoise), JSON.stringify(r.negligibleNoise));
});

test('① verdict: two renders of a heavy chat that differ by a frame or two are no reason to turn features off; without the hooks no share of the regex stage is claimed', async ({ each }) => {
    const heavy = { messages: 60, over16: { off: 60, on: 60 } };
    const r = (await each('verdictLines', {
        noise: { ...heavy, off: 1301, on: 1327, stages: { off: { regex: 1295, markdown: 3, sanitize: 2, hook: 1 } } },
        slower: { ...heavy, off: 400, on: 700, stages: { off: { regex: 390, markdown: 5, sanitize: 4, hook: 1 } } },
        noHooks: { ...heavy, off: 1322, on: 1270, stages: null },
        even: { ...heavy, off: 1000, on: 1080, stages: { off: { regex: 100, markdown: 500, sanitize: 380, hook: 20 } } },
    }, { variants: ['current'] })).current;
    assert.ok(r.even.some(l => /^No difference: /.test(l)) && !r.even.some(l => /less than one frame|took longer/.test(l)), JSON.stringify(r.even));
    assert.ok(r.noise.some(l => /The regex stage is most of this render/.test(l)) && !r.noise.some(l => /took longer/.test(l)), JSON.stringify(r.noise));
    assert.ok(r.slower.some(l => /took longer with the features on/.test(l)), JSON.stringify(r.slower));
    assert.ok(!r.noHooks.some(l => /The regex stage/.test(l)), JSON.stringify(r.noHooks));
});

test('① felt: the frame sampler counts frames during a generation only; long tasks where the browser reports them', async ({ each }) => {
    const r = (await each('frameStats', null, { variants: ['current'] })).current;
    assert.equal(r.before.frames, 0);
    assert.ok(r.during.frames >= 3, `frames while streaming: ${r.during.frames}`);
    assert.ok(r.during.dropped >= 1 && r.during.frozen >= 1, JSON.stringify(r.during));
    assert.equal(r.after.frames, r.during.frames, 'the sampler stopped with the generation');
    if (r.after.longTasks) assert.ok(r.after.streamLongTasks >= 1, JSON.stringify(r.after));
    assert.match(r.text, /^Stutter: frames late during a generation: \d+ of \d+/m);
});

test('settings saved by an older version are brought up to date once: the stutter option turned off (before 0.5.3), ③\'s old limit of 3000 entries raised (before 0.14.0); a later choice is kept', async ({ open }) => {
    const read = async (settings) => {
        const p = await open('current', { settings });
        try {
            return await p.page.evaluate(() => ({ ...window.__h.extension_settings.regex_perf_kit }));
        } finally { await p.close(); }
    };
    const old = await read({ profiler: true, frameStats: true, memoMaxLen: 99 }); // 0.5.2 and before: no schema
    assert.equal(old.frameStats, false, 'migrated once');
    assert.equal(old.schema, 3);
    assert.equal(old.memoMaxLen, 99, 'other settings kept');
    const chosen = await read({ frameStats: true, schema: 1 }); // turned on again under 0.5.3 or later (0.5.2 wrote no schema: its choice is migrated like older ones)
    assert.equal(chosen.frameStats, true, 'a choice made with the schema stays');
    const fresh = await read({});
    assert.equal(fresh.frameStats, false, 'a fresh install: the default');
    const limit = async (settings) => (await read(settings)).memoMaxEntries;
    assert.deepEqual([await limit({ schema: 2, memoMaxEntries: 3000 }), await limit({ schema: 2, memoMaxEntries: 5000 }), await limit({ schema: 3, memoMaxEntries: 3000 })], [50000, 5000, 3000]);
});

test('① stutter: "Measure on this chat" leaves no long tasks of its own in the counters', async ({ each }) => {
    const r = (await each('measureLongTasks', null, { variants: ['current'] })).current;
    assert.ok(r.measureMs > 150, `the measurement took ${r.measureMs} ms: too quick to hold long tasks`);
    assert.deepEqual(r.after, r.before, 'the stutter counters after the measurement');
    assert.ok(r.later.longTasks >= r.before.longTasks + 1, `a long task after the measurement is still counted: ${JSON.stringify(r.later)}`);
    assert.equal(r.offCleared, 0, 'turning the option off clears the figures');
});

test('① felt: a long task is split into the display passes it held and the rest', async ({ each }) => {
    const r = (await each('longTaskPipe', null, { variants: ['current'] })).current;
    assert.ok(r.renders >= 5, `renders inside the task: ${r.renders}`);
    if (!r.felt.longTasks) { // the browser did not report long tasks: nothing to split (headless Chrome without the entry type)
        console.log('      (no longtask entries from this browser: the split is not checked)');
        return;
    }
    const last = r.felt.lastLongTask;
    assert.ok(last && last.ms >= 100, JSON.stringify(r.felt));
    assert.ok(last.pipeMs >= 30 && last.pipeMs <= 75, `about 60 ms of renders inside the ${last.ms} ms task: ${JSON.stringify(last)}`);
    assert.ok(r.felt.longTaskPipeMs <= r.felt.longTaskMs, JSON.stringify(r.felt));
    assert.match(r.text, /display renders inside those tasks: [\d.]+ ms of [\d.]+ ms; the latest task: [\d.]+ ms of [\d.]+ ms/);
});

test('⑤ in SillyTavern\'s order: a chat printed before its CHAT_CHANGED gets its own rows, and its first render is served from them', async ({ each }) => {
    const r = (await each('persistChatOrder', null, { variants: ['current'] })).current;
    assert.deepEqual(r.rows, { a: 2, b: 3 }, 'the rows of a chat printed before CHAT_CHANGED belong to that chat');
    assert.equal(r.firstRenderHits, 0, 'printed unannounced, the first pass only starts the read');
    assert.equal(r.nextRenderHits, 2, 'the next render is served');
    assert.deepEqual(r.openedHits, [3, 2], 'the rows are read before SillyTavern prints the chat');
    assert.equal(r.rowsAfter, 5, 'no row was filed under another chat');
});

test('⑦ ⑧: a pass with a fused or tripped script is not kept by ⑨ or ⑤; turning ⑧ off lets the script run again', async ({ each }) => {
    const r = (await each('skipNotCached', null, { variants: ['current'] })).current;
    assert.deepEqual(r, { fused: false, afterFuseOff: true, afterFuseOffFromDb: true, tripRun: true, trippedPass: false, afterBreakerOff: true, afterBreakerOffFromDb: true });
});

test('① "Reset stats" then "Measure on this chat": a later spike is recorded on a stat the measurement created', async ({ each }) => {
    const r = (await each('measureAfterReset', null, { variants: ['current'] })).current;
    assert.equal(r.error, null, 'the slow render throws nothing');
    assert.equal(r.spikes, 1);
    assert.equal(r.spike, true);
});

test('④ the streaming skip rests the streamed message only; a stream ended by an error gets one more render, a finished one does not', async ({ each }) => {
    const r = (await each('streamOtherMessage', null, { variants: ['current'] })).current;
    assert.equal(r.other, 'about YOU', 'another message rendered during the stream keeps its display scripts');
    assert.equal(r.streamed, 'me streaming', 'the streamed message rests');
    assert.equal(r.rerendersAfterError, 1);
    assert.equal(r.final, 'YOU streaming');
    assert.equal(r.rerendersAfterFinish, 0);
});

test('⑨ wraps the converter instance (showdown keeps makeHtml as an own property) and wraps a remade converter again', async ({ each }) => {
    const r = (await each('showdownInstance', null, { variants: ['current'] })).current;
    assert.equal(r.ownProperty, true, 'the stand-in has showdown\'s shape');
    assert.equal(r.first[1], 1);
    assert.deepEqual(r.second, [r.first[0], 0], 'the hit does not call the converter');
    assert.deepEqual(r.third, [r.first[0], 0], 'the remade converter is wrapped before the next markdown stage');
    assert.equal(r.wrapped, true);
});

test('{{group}} in a display replacement follows a renamed group member', async ({ each }) => {
    const r = (await each('groupRename', null, { variants: ['none', 'current'] }));
    assert.equal(r.current.before, 'hello Ann, Bob');
    assert.equal(r.current.again, 'hello Ann, Bob');
    assert.equal(r.current.renamed, 'hello Ann, Rob');
    assert.deepEqual([r.none.before, r.none.renamed], ['hello Ann, Bob', 'hello Ann, Rob']);
});

test('the Limits rows keep their whole tooltip when it holds a double quote', async ({ each }) => {
    const r = (await each('limitTitles', null, { variants: ['current'] })).current;
    assert.equal(r.title, 'Runs "Measure on this chat" once after a chat opens.');
    assert.deepEqual(r.extraAttributes, []);
});

// ---- 0.5.5: the 0.5.4 audit's findings ----

test('a start SillyTavern abandons (a slash command, no backend) costs no getContext() per display script and no idle frames, and ends; a late start is picked up', async ({ each }) => {
    const r = (await each('abandonedStarts', null, { variants: ['current'] })).current;
    assert.equal(r.commandContexts, 0, 'a slash command starts no generation');
    assert.equal(r.commandFrames, 0);
    assert.equal(r.noBackendFrames, 0, 'no frame is counted before SillyTavern marks the page');
    if (r.idleLongTask) assert.equal(r.idleLongTask.streaming, false, 'the abandoned start has ended');
    assert.equal(r.lateLive, 'ab', 'display scripts rest while the late stream is live');
    assert.equal(r.liveContexts, 0, 'the streaming processor is read without getContext()');
    assert.equal(r.lateFinished, 'AB');
});

test('① adaptive sampling: a script that matched is not reported as never matching', async ({ each }) => {
    const r = (await each('adaptiveMatches', null, { variants: ['current'] })).current;
    assert.equal(r.light, true, 'adaptive sampling engaged');
    assert.equal(r.sampled, true);
    assert.equal(r.shown, 12);
    assert.ok(!r.warnings.includes('no match'), r.warnings.join(', '));
    assert.ok(!r.candidates.includes('Phone numbers'), r.candidates.join(', '));
});

test('/regexperf off <name> turns off that script only when another one shares its pattern', async ({ each }) => {
    const r = (await each('offSharedPattern', null, { variants: ['current'] })).current;
    assert.equal(r.reply, 'Turned off: Alpha');
    assert.deepEqual(r.disabled, { Alpha: true, Beta: false });
});

test('what the extension saves (a lint fix, off) is in the Regex drawer\'s own script objects, so a later click there keeps it', async ({ each }) => {
    const r = (await each('drawerKeepsSaves', null, { variants: ['current'] })).current;
    assert.equal(r.fixed, '/a\\nb/g');
    assert.equal(r.offReply, 'Turned off: Escaped');
    assert.equal(r.switchAfterOff, true, 'the drawer\'s switch shows the script off');
    assert.deepEqual(r.after, { findRegex: '/a\\nb/g', disabled: false });
});

test('④ paragraph cache: no boundary inside a multi-line HTML comment or a tag whose attributes span lines', async ({ each }) => {
    const r = (await each('paragraphCutHtml', null, { variants: ['current'] })).current;
    assert.deepEqual(r.comment, ['She looks up.', 'She looks up.\n\n<!-- state\n\nmood: tense\n\ntrust: 3\n-->']);
    assert.deepEqual(r.tag, ['Intro.', 'Intro.\n\n<div class="status"\n  style="color: red">\n\nHP: 10\n\nMP: 4\n\n</div>']);
});

test('"Reset settings" does what unticking does: ⑧ off runs a tripped script again, the stutter figures are cleared', async ({ each }) => {
    const r = (await each('resetSettingsEffects', null, { variants: ['current'] })).current;
    assert.deepEqual([r.before.out, r.before.tripped], ['a', true]);
    assert.ok(r.before.frames > 0, 'frames were counted during the generation');
    assert.deepEqual(r.after, { out: '', tripped: false, frames: 0, breaker: false, frameStats: false });
});

test('"Measure on this chat": the features-off pass runs a script ⑧ turned off, as SillyTavern would', async ({ each }) => {
    const r = (await each('measureTripped', null, { variants: ['current'] })).current;
    assert.equal(r.tripped, true);
    assert.ok(r.off - r.on > 200, `off ${r.off} ms, on ${r.on} ms: 200 runs of a 2 ms macro`);
});

test('⑤ rows: messages with the same text in other places keep a row each, and re-renders store nothing', async ({ each }) => {
    const r = (await each('persistEqualTexts', null, { variants: ['current'] })).current;
    assert.deepEqual(r.equal, { stores: 0, rows: 2 });
    assert.deepEqual(r.distinct, { stores: 0, rows: 2 });
});

test('"Measure on this chat" stores no ⑤ rows or ⑨ entries for the messages it renders', async ({ each }) => {
    const r = (await each('measureStoresNothing', null, { variants: ['current'] })).current;
    assert.equal(r.measured, true);
    assert.deepEqual(r.before, { rows: 5, html: 5 });
    assert.deepEqual(r.after, r.before);
});

test('a RAW find pattern\'s macros: one evaluation per run as in SillyTavern (the extension reads the script list when the chat opens)', async ({ each }) => {
    const r = await each('findMacroEvaluations', null, { variants: ['none', 'current'] });
    assert.equal(r.none, 10);
    assert.equal(r.current, 10);
});

test('a RAW find pattern with {{user}}: after a persona rename the pattern compiled with the new name applies', async ({ each }) => {
    const r = await each('findMacroRename', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none, { before: 'Hello <$&>', afterRename: 'Hello <$&>' });
    assert.deepEqual(r.current, r.none);
});

test('③ with ⑥ off: group text that assembles a macro is substituted by SillyTavern and not served from the cache', async ({ each }) => {
    const r = await each('memoAssembledMacro', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none, { first: 'User', afterRename: 'Renamed' });
    assert.deepEqual(r.current, r.none);
});

test('a wrapper copied with its constructor replaces like a plain RegExp', async ({ each }) => {
    const r = (await each('wrapperClone', null, { variants: ['current'] })).current;
    assert.deepEqual(r, { replaced: 'bbb', lastIndex: 0, split: ['x', 'x'] });
});

test('a renamed script: its new name in the table and the report, and /regexperf off finds it by that name only', async ({ each }) => {
    const r = (await each('renamedScript', null, { variants: ['current'] })).current;
    assert.deepEqual(r.names, ['New name']);
    assert.equal(r.report, true);
    assert.equal(r.offOld, '"Old name" is not in the Regex extension\'s list.');
    assert.equal(r.offNew, 'Turned off: New name');
});

test('the summary and the report tell ⑨ HTML cache and ⑤ saved results apart in what skipped a run', async ({ each }) => {
    const r = (await each('bypassBreakdown', null, { variants: ['current'] })).current;
    assert.equal(r.breakdown, 'prefilter 0, cache 0, streaming 0, HTML cache 2, saved results 0');
    assert.match(r.report, /\| persistent cache bypasses 0 \(hits 0, stored 0\) \| HTML cache bypasses 2$/);
});

test('text that ends up in the panel\'s HTML is escaped: the name filter, a translated tooltip with a double quote', async ({ each }) => {
    const r = (await each('panelEscapes', null, { variants: ['current'] })).current;
    assert.equal(r.offTitle, 'Turn "this" script off');
    assert.deepEqual(r.offAttributes, ['class', 'role', 'tabindex', 'title']);
    assert.equal(r.injected, false);
    assert.equal(r.empty, 'No script name contains "<b id=rpk_probe>".');
});

// ---- 0.5.6 ----

test('cost chips: their own edits do not wake the list observer; nothing is redrawn off screen, and each part is drawn as soon as it shows', async ({ each }) => {
    const r = (await each('chipRefresh', null, { variants: ['current'] })).current;
    assert.equal(r.chips, 20, 'a chip per script');
    assert.ok(r.busy.passes <= 7, `chip passes in 2.1 s of changing stats: ${r.busy.passes} (the refresh beat gives about 5; when the chips' own edits woke the observer, about 30)`);
    assert.equal(r.busy.layoutReads, 0, 'no offsetParent read');
    const { passes, layoutReads, panelWrites, runsUnchanged } = r.hidden;
    assert.deepEqual({ passes, layoutReads, panelWrites, runsUnchanged }, { passes: 0, layoutReads: 0, panelWrites: 0, runsUnchanged: true }, 'off screen: no chip pass, no layout read, the panel untouched');
    assert.ok(r.panelUpdated && r.panelShownMs < 400, `the panel is drawn when it shows: ${r.panelShownMs} ms`);
    assert.ok(r.chipsUpdated && r.chipsShownMs < 400, `the chips are drawn when the list shows: ${r.chipsShownMs} ms`);
});

test('"Measure on this chat" yields by time: with 20 ms messages the page gets a turn after every message, not every tenth', async ({ each }) => {
    const r = (await each('measureSlices', null, { variants: ['current'] })).current;
    assert.match(r.text, /^This chat \(12 messages on screen\)/);
    assert.ok(r.ticks >= 18, `the page ran ${r.ticks} timer turns during 2 passes of 12 messages (a yield every tenth message gave about 3)`);
    assert.ok(r.maxGap < 120, `the longest stretch without a turn: ${r.maxGap} ms (ten 20 ms messages made over 200 ms)`);
});

test('⑤ follows SillyTavern\'s deletions: a deleted chat, group chat or character takes its saved results along, without holding the event', async ({ each }) => {
    const r = (await each('persistDeleted', null, { variants: ['current'] })).current;
    assert.deepEqual(r.before, { keep: 2, solo: 2, group: 2, owned: 2 });
    assert.deepEqual(r.after, { keep: 2, solo: 0, group: 0, owned: 0 });
    assert.ok(r.pendingAfterEmit >= 1, `the deletion was still running when the event returned (pending ${r.pendingAfterEmit})`);
    assert.equal(r.openChatEntries, 0, 'the open chat was the deleted character\'s: its rows in memory went too');
    assert.deepEqual([r.usage.dbRows, r.usage.dbBytes], [r.usage.scanRows, r.usage.scanBytes], 'the usage figures match a scan of the database');
});

// ---- 0.5.7 ----

test('fail-safe: with getContext() throwing, every message renders as in SillyTavern alone; after 20 errors the extension steps aside', async ({ each }) => {
    const r = await each('faultSafety', { mode: 'context' }, { variants: ['none', 'current'] });
    assert.deepEqual(r.current.outs, r.none.outs);
    assert.equal(r.current.faults.count, 20, JSON.stringify(r.current.faults));
    assert.equal(r.current.faults.steppedAside, true);
    assert.equal(r.current.engineGets, 'RegExp', 'the engine gets its own RegExps');
    assert.equal(r.current.errors, 2, 'the first error and the step aside are logged, nothing more');
    assert.match(r.current.warning ?? '', /^⚠ Stopped after 20 internal errors: SillyTavern runs as without this extension until the page is reloaded\. First: /);
    assert.equal(r.current.toasts.length, 1, 'one toast when it steps aside');
    assert.equal(r.current.head, '⚠ Stopped after internal errors', 'the drawer title says so with the panel collapsed');
});

test('fail-safe: a run whose own preparation throws falls back to SillyTavern\'s replace', async ({ each }) => {
    const r = await each('faultSafety', { mode: 'replace' }, { variants: ['none', 'current'] });
    assert.deepEqual(r.current.outs, r.none.outs);
    assert.deepEqual({ count: r.current.faults.count, steppedAside: r.current.faults.steppedAside, first: r.current.faults.first }, { count: 10, steppedAside: false, first: { where: 'A regex run', message: 'probe: static values' } }, 'one error per message: the {{user}} script');
    assert.equal(r.current.engineGets, 'PerfRegExp');
    assert.equal(r.current.errors, 1, 'the first error is logged');
    assert.equal(r.current.warning, '⚠ Internal errors: 10, each handled as SillyTavern alone would. First: A regex run: probe: static values');
    assert.equal(r.current.head, '⚠ Internal errors: 10');
});

test('saved settings of the wrong kind or out of range are repaired when the extension loads; the panel shows the repaired values', async ({ open }) => {
    const p = await open('current', { settings: { schema: 1, memoMaxEntries: null, persistDbMaxMB: 0, memo: 'yes', streamingThrottleMs: '250', fuseLen: 5, breakerCount: 1e9, lint: false, ui: [1], custom: 'kept' } });
    try {
        const r = await p.run('settingsState');
        const pick = (o) => ({ memoMaxEntries: o.memoMaxEntries, persistDbMaxMB: o.persistDbMaxMB, memo: o.memo, streamingThrottleMs: o.streamingThrottleMs, fuseLen: o.fuseLen, breakerCount: o.breakerCount, lint: o.lint, ui: o.ui, custom: o.custom });
        assert.deepEqual(pick(r.settings), { memoMaxEntries: 50000, persistDbMaxMB: 1, memo: true, streamingThrottleMs: 250, fuseLen: 1000, breakerCount: 100, lint: false, ui: {}, custom: 'kept' }, 'wrong kinds get the default, numbers are held to their range, valid values and unknown keys stay');
        assert.equal(r.warnings.length, 1);
        for (const part of ['memoMaxEntries: null → 50000', 'persistDbMaxMB: 0 → 1', 'memo: "yes" → true', 'streamingThrottleMs: "250" → 250', 'fuseLen: 5 → 1000', 'breakerCount: 1000000000 → 100', 'ui: [1] → {}']) assert.ok(r.warnings[0].includes(part), `${part} in ${r.warnings[0]}`);
        assert.deepEqual(r.controls, { memo: true, memoMaxEntries: '50000', persistDbMaxMB: '1', streamingThrottleMs: '250' });
    } finally {
        await p.close();
    }
    assert.deepEqual(p.errors, []);
});

test('"Measure on this chat": one at a time; the figures are this chat\'s only (another chat drops them, an empty chat says so, a switch during a run keeps nothing)', async ({ each }) => {
    const r = (await each('measureChats', null, { variants: ['current'] })).current;
    assert.equal(r.busySlash, 'A measurement is already running.');
    // the busy note of /regexperf measure is a toast too (0.8.0: SillyTavern shows nothing a command typed in the chat box returns)
    assert.deepEqual(r.first.toasts.map(x => x.replace(/ \(\d+ messages on screen\).*/, '')), ['info: Measuring...', 'warning: A measurement is already running.', 'success: This chat']);
    assert.match(r.first.shown, /^This chat \(6 messages on screen\)/);
    assert.equal(r.otherChat, '', 'another chat: the previous chat\'s figures are gone');
    assert.deepEqual(r.empty, { toasts: ['info: Measuring...', 'info: Nothing to measure: the chat is empty.'], shown: '' });
    assert.deepEqual(r.switched, { toasts: ['info: Measuring...', 'info: The chat changed during the measurement: nothing was kept.'], shown: '' });
});

test('a second click while a panel action runs does nothing: one clearing of the saved results, one lint fix popup', async ({ each }) => {
    const r = (await each('busyActions', null, { variants: ['current'] })).current;
    assert.deepEqual(r, { removals: 1, fixFound: true, popups: 1 });
});

test('copying works without the async clipboard API (plain HTTP) and when the API refuses; it says so when nothing can copy', async ({ each }) => {
    const r = (await each('copyFallback', null, { variants: ['current'] })).current;
    assert.match(r.http.copied ?? '', /^Regex Perf Kit report/);
    assert.deepEqual(r.http.toasts, ['success: Report copied to the clipboard.']);
    assert.match(r.refused.copied ?? '', /^Rank,Script,Source,Runs/);
    assert.deepEqual(r.refused.toasts, ['success: Report copied to the clipboard.']);
    assert.deepEqual(r.failed, { copied: null, toasts: ['warning: Could not copy — use the /regexperf command to see the report in a popup.'] });
    assert.equal(r.fieldsLeft, 0, 'the hidden field is removed');
});

test('a pointer down on the table holds its redraws: the row under the finger stays its script until the pointer lets go', async ({ each }) => {
    const r = (await each('tableHold', null, { variants: ['current'] })).current;
    assert.equal(r.before, 'A');
    assert.deepEqual(r.held, { top: 'A', sameRow: true, summaryRuns: '441' }, 'the table waits; the summary does not');
    assert.equal(r.after, 'B', 'drawn once the pointer let go');
});

test('touch screens: the row actions are at least 24 px, and the Limits rows stay inside a 290 px drawer', async ({ open }) => {
    const p = await open('current');
    try {
        await p.page.setViewport({ width: 390, height: 800, isMobile: true, hasTouch: true }); // reloads the page
        await p.page.waitForFunction('window.__ready === true', { timeout: 20000 });
        const r = await p.run('touchLayout');
        assert.equal(r.coarse, true, 'the page reports a touch screen');
        assert.ok(r.icons.length >= 2 && r.icons.every(([w, h]) => w >= 24 && h >= 24), JSON.stringify(r.icons));
        assert.ok(r.overflow <= 0, `the Limits rows reach ${r.overflow} px past their box`);
    } finally {
        await p.close();
    }
    assert.deepEqual(p.errors, []);
});

// ---- 0.6.0 ----

test('the options of a feature that is off are dimmed with a note naming it, and keep their own setting', async ({ each }) => {
    const r = (await each('subOptions', null, { variants: ['current'] })).current;
    const none = { rpk_profilerSampling: null, rpk_memoStatic: null, rpk_stream_throttle: null, rpk_streamingIncremental: null, rpk_fastPathStatic: null };
    assert.deepEqual(r.start, { ...none, rpk_streamingIncremental: '(compromise off)' }, 'the compromise is off by default');
    assert.deepEqual(r.off, { ...none, rpk_memoStatic: '(③ off)', rpk_stream_throttle: '(④ off)', rpk_streamingIncremental: '(compromise off)' });
    assert.deepEqual(r.compromiseOn, { ...none, rpk_memoStatic: '(③ off)', rpk_stream_throttle: '(④ off)', rpk_streamingIncremental: '(④ off)' }, 'the nearest feature that is off');
    assert.deepEqual(r.on, none);
    assert.deepEqual(r.kept, { memoStatic: true, streamingIncremental: true });
});

test('"Measure on this chat": the button shows the progress and stops the measurement when clicked again; the stats stay', async ({ each }) => {
    const r = (await each('measureCancel', null, { variants: ['current'] })).current;
    assert.deepEqual(r.idle, { button: 'Measure on this chat', head: '' });
    assert.match(r.during.button, /^Measuring \d+% \(click to cancel\)$/);
    assert.match(r.during.head, /^Measuring \d+%$/, 'the drawer title shows it too');
    assert.equal(r.stopping, 'Cancelling...');
    assert.deepEqual(r.after, { button: 'Measure on this chat', head: '', toasts: ['info: Measuring...', 'info: Measurement cancelled.'], shown: '', measured: null, statsUnchanged: true });
});

test('a mark explains itself when clicked instead of opening the script; marks, icons and sortable titles are keyboard interactables', async ({ each }) => {
    const r = (await each('markHelp', null, { variants: ['current'] })).current;
    assert.deepEqual(r.toasts, ['info: ' + r.title]);
    assert.match(r.title, /^Exponential backtracking: nested quantifier/);
    assert.deepEqual(r.keyboard, { badge: true, icons: true, headers: true });
    assert.equal(r.unsorted, 'none');
    assert.deepEqual(r.sorted, ['descending', 'none']);
    // a column title explains itself in a toast only where the pointer cannot hover (a headless Linux runner has no mouse)
    assert.equal(r.headerToasts, r.hoverNone ? 1 : 0, `hover: none is ${r.hoverNone}`);
});

test('⚡ to a message that is not on screen says so; to one that is, scrolls, marks it for a moment and says where', async ({ each }) => {
    const r = (await each('spikeJump', null, { variants: ['current'] })).current;
    assert.deepEqual(r.missing, ['info: Message #1 is not on screen: it was not loaded ("# Msg. to Load") or has been deleted.']);
    assert.equal(r.shown.scrolled, '1');
    assert.equal(r.shown.flash, true);
    assert.equal(r.shown.toasts.length, 1);
    assert.match(r.shown.toasts[0], /^info: Scrolled to message #1: its newest spike took [\d.]+ ms on 31 characters\.$/);
    assert.equal(r.shown.flashAfter, false, 'the mark goes after a moment');
});

test('"Reset settings" asks first: declined, nothing changes; accepted, the defaults are back', async ({ each }) => {
    const r = (await each('resetConfirm', null, { variants: ['current'] })).current;
    assert.equal(r.asked, 1);
    assert.match(r.question, /Turn every feature and limit back to its default\?/);
    assert.equal(r.declined, false);
    assert.equal(r.accepted, true);
});

test('the table shows 60 rows at most and says how many there are; the name filter reaches the others', async ({ each }) => {
    const r = (await each('tableMore', null, { variants: ['current'] })).current;
    assert.deepEqual(r.all, { rows: 60, more: 'Showing 60 of 70 scripts: the name filter finds the others.' });
    assert.deepEqual(r.filtered, { rows: 11, more: '' });
});

test('on a touch screen a sortable column title explains itself when tapped', async ({ open }) => {
    const p = await open('current');
    try {
        await p.page.setViewport({ width: 390, height: 800, isMobile: true, hasTouch: true }); // reloads the page
        await p.page.waitForFunction('window.__ready === true', { timeout: 20000 });
        const r = await p.run('touchHelp');
        assert.equal(r.hoverNone, true, 'the page reports a pointer that cannot hover');
        assert.deepEqual(r.toasts, ['info: ' + r.title]);
        assert.equal(r.sorted, 'descending', 'and the column is sorted');
    } finally {
        await p.close();
    }
    assert.deepEqual(p.errors, []);
});

test('a script with both "Alter Chat Display" and "Alter Outgoing Prompt": an edit and the off switch reach messages ⑨ and ⑤ keep', async ({ each }) => {
    const r = await each('bothDisplayAndPrompt', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none, ['b', 'b', 'c', 'a']);
    assert.deepEqual(r.current, r.none);
});

test('an edit shows when SillyTavern prints the chat again, before any event, whatever it changed and even at the same length', async ({ each }) => {
    const r = await each('editThenReload', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none, {
        before: ['#f00 C.t Cat', '#f00 C.t Cat'],
        replacement: '#0f0 C.t Cat',
        placement: '[a] C.t Cat',
        'placement back': '#0f0 C.t Cat',
        depth: '[a] C.t Cat',
        'depth back': '#0f0 C.t Cat',
        match: '[a][a] C.t Cat',
        trim: '[][] C.t Cat',
        'trim changed': 'a]a] C.t Cat',
        'raw macros in the pattern': 'a]a] N Cat',
        'escaped macros in the pattern': 'a]a] N Cat',
    });
    assert.deepEqual(r.current, r.none);
});

test('⑥ leaves \\{ and \\} to SillyTavern, whose macro engine unescapes them in every replacement', async ({ each }) => {
    const r = await each('escapedBraces', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none.outs.slice(-2), ['<q>{1, 2}</q>', 'outside \\{x\\} <q>in</q>']);
    assert.deepEqual(r.current.outs, r.none.outs);
    assert.ok(r.current.fast >= 2, `plain texts still take the fast path: ${r.current.fast}`);
    assert.deepEqual(r.current.warnings, []);
});

test('macro syntax in the matched text: a lookaround\'s capture keeps a result out of ③, a {{random}} keeps the message out of ⑨ and ⑤, a {{user}} does not', async ({ each }) => {
    const r = await each('evaluatedMatch', null, { variants: ['none', 'current'] });
    for (const v of [r.none, r.current]) {
        assert.notEqual(v.ahead[0], v.ahead[1], `rolls again: ${v.ahead}`);
        assert.notEqual(v.dice[0], v.dice[1], `rolls again: ${v.dice}`);
        assert.deepEqual(v.user, ['say <q>Ann</q>', 'say <q>Ann</q>']);
    }
    assert.equal(r.current.htmlHits, 1, 'the {{user}} message is served from ⑨');
});

test('④ incremental: scripts sharing a pattern with different replacements, and scripts with other macros, run on the whole prefix', async ({ each }) => {
    const r = await each('incrementalShared', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.current.outs, r.none.outs);
    assert.ok(Object.values(r.current.incremental).every(n => n === 0), JSON.stringify(r.current.incremental));
    assert.deepEqual(r.current.warnings, []);
});

test('scripts without an id: turning one off or fixing one never touches the others', async ({ each }) => {
    const r = (await each('scriptsWithoutId', null, { variants: ['current'] })).current;
    assert.equal(r.reply, '"NoId A" is not in the Regex extension\'s list.');
    assert.deepEqual(r.scripts, [['/a/', false], ['/b/g', false]]);
    assert.equal(r.actions, 0, 'no edit or off icon on their rows');
});

test('lint "Add g" keeps the pattern when it only looks delimited (/path/to)', async ({ each }) => {
    const r = (await each('addGToPath', null, { variants: ['current'] })).current;
    assert.equal(r.before, 'X /path/to 3');
    assert.equal(r.saved, '//path/to/g');
    assert.equal(r.after, 'X X 4');
});

test('⑤ without IndexedDB: the usage stays at zero', async ({ each }) => {
    const r = (await each('persistUnavailable', null, { variants: ['current'] })).current;
    assert.deepEqual(r.usage, [[0, 0], [0, 0], [0, 0]]);
    assert.match(r.text, /0\.0 of 64 MB in all chats/);
});

test('"Reset stats" clears the cost chips in the Regex extension\'s list', async ({ each }) => {
    const r = (await each('chipsAfterReset', null, { variants: ['current'] })).current;
    assert.deepEqual(r, { before: 1, after: 0 });
});

test('a double tap on the table: the second press holds the redraws as the first did', async ({ each }) => {
    const r = (await each('tableHoldTwice', null, { variants: ['current'] })).current;
    assert.deepEqual(r, { held: 'A', after: 'B' });
});

test('"Clear saved results" drops the HTML ⑨ keeps in memory too: the next render is made again', async ({ each }) => {
    const r = (await each('clearDropsHtml', null, { variants: ['current'] })).current;
    assert.deepEqual(r, ['b one', 'b one', 'b two']);
});

test('the regex editor\'s Test Mode shows the replacement being typed, and what it tried never reaches the chat', async ({ each }) => {
    const r = await each('editorTestMode', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none, { tested: ['NEW[m1]', 'NEW[y]', 'NEW[z]'], chat: ['OLD[y]', 'OLD[z]'], warnings: [] });
    assert.deepEqual(r.current, r.none);
});

test('⑥ with trim strings: a $ in the persona or a name is text, not a group reference', async ({ each }) => {
    const r = await each('dollarInPersona', null, { variants: ['none', 'current'] });
    assert.equal(r.none[5], 'Hi Me5: Earns $2 a day, $1 an hour A$1');
    assert.deepEqual(r.current, r.none);
});

test('a rename that makes a RAW {{user}} pattern equal to another script\'s: each script keeps its own replacement', async ({ each }) => {
    const r = await each('renameOntoPattern', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none.slice(0, 4), ['Minsu and <B>User</B>', '[A]Minsu and User', '<B>Minsu</B> and User', '[A]Minsu and User']);
    assert.deepEqual(r.current, r.none);
});

test('a group reference past the last group inserts the message with its macros: ③, ⑨ and ⑤ keep no such result', async ({ each }) => {
    const r = await each('strayGroupRef', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none, { outs: ['[foo User] {{user}}', '[foo Alice] {{user}}'], rolls: true });
    assert.deepEqual(r.current, r.none);
});

test('④ rests the streamed message only: a bias line and a script run by /regex meanwhile are formatted', async ({ each }) => {
    const r = (await each('streamOtherRuns', null, { variants: ['current'] })).current;
    assert.deepEqual(r, { streamed: 'a', bias: 'A', command: 'A' });
});

test('"Reset stats" during a measurement: the stats are still reset when it ends', async ({ each }) => {
    const r = (await each('resetDuringMeasure', null, { variants: ['current'] })).current;
    assert.deepEqual(r, { before: 20, after: 0, measured: true });
});

test('lint "missing g": only where g would replace more, so not for a pattern anchored at the start', async ({ each }) => {
    const r = (await each('lintAnchored', null, { variants: ['current'] })).current;
    assert.deepEqual(r, ['After', 'Image', 'Note', 'Think', 'Twice']);
});

test('⑦ a script skipped every time is listed in the table with its mark', async ({ each }) => {
    const r = (await each('fusedOnly', null, { variants: ['current'] })).current;
    assert.ok(r?.includes('fuse'), JSON.stringify(r));
});

test('{{persona}} whose description holds {{random}}: rolled on every match as in SillyTavern, kept by no cache; a plain description is cached', async ({ each }) => {
    const r = await each('personaMacro', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.none.calm, ['<Ann the calm> and <Ann the calm>', '<Ann the calm> and <Ann the calm>']);
    assert.deepEqual(r.none.rolled, ['<rolled 1> and <rolled 2>', '<rolled 3> and <rolled 4>', '<rolled 5> and <rolled 1>']);
    for (const key of ['calm', 'rolled', 'calmAgain']) assert.deepEqual(r.current[key], r.none[key], key);
    assert.equal(r.current.calmHits, 1, 'the plain description is served by ⑨');
    assert.equal(r.current.rolledHits, r.current.calmHits, 'the changing one is not');
});

test('④ with a display and a prompt script sharing a pattern: the display one rests while streaming, and the compromise formats a line once', async ({ each }) => {
    const compromise = (await each('streamSharedPrompt', { throttle: true }, { variants: ['current'] })).current;
    assert.deepEqual(compromise, ['axy\nb', 'axy\nbx', 'axy\nbx\nc'], 'finished lines formatted once, the rest raw until the interval is over');
    const rest = (await each('streamSharedPrompt', { throttle: false }, { variants: ['current'] })).current;
    assert.deepEqual(rest, ['ax\nb', 'ax\nbx', 'ax\nbx\nc']);
});

test('④ compromise on every tick: a stream ended by an error still gets its last line formatted, and ③ keeps no prefix of the stream', async ({ each }) => {
    const r = (await each('streamEveryTick', null, { variants: ['current'] })).current;
    assert.match(r.last, /line 4 X\nx last$/, 'the line being written is raw');
    assert.equal(r.rerenders, 1);
    assert.equal(r.stored, 0);
});

test('⚡ belongs to its chat: in another one the mark names no message and jumps nowhere, back in its own it does', async ({ each }) => {
    const r = (await each('spikeOtherChat', null, { variants: ['current'] })).current;
    assert.deepEqual([r.here.jumps, r.here.title, r.here.report, r.here.json.messageId], [1, true, true, 1]);
    assert.deepEqual([r.elsewhere.jumps, r.elsewhere.title, r.elsewhere.report, r.elsewhere.json.messageId], [0, false, false, null]);
    assert.deepEqual(r.back, r.here);
    assert.deepEqual(Object.keys(r.here.json).sort(), ['head', 'len', 'messageId', 'ms'], 'the report names no chat');
});

test('lint: an escaped backslash before \\n is no double escape; scripts writing one pattern differently get no common fix, and each is checked', async ({ each }) => {
    const r = (await each('lintKeepsPatterns', null, { variants: ['current'] })).current;
    assert.deepEqual(r.lint.filter(x => x.rule === 'double-escape'), [{ name: 'JSON copy', rule: 'double-escape', fixable: true }]);
    assert.equal(r.fixed, '/c\\nd\\s/g');
    const shared = r.lint.filter(x => x.name === 'Name, Same, typed');
    assert.deepEqual(shared.map(x => [x.rule, x.fixable]).sort(), [['duplicate', false], ['group-ref', false], ['missing-g', false]]);
});

test('turning a display script off from the panel prints the chat again, as SillyTavern\'s own switch does; a prompt script, or a reply under way, does not', async ({ each }) => {
    const r = (await each('offPrintsChat', null, { variants: ['current'] })).current;
    assert.deepEqual(r.printed, { Shown: 1, Prompt: 0, 'Shown during a reply': 0 });
    assert.deepEqual(r.disabled, [true, true, true]);
});

test('/regex with a card script that is not allowed: a global script with the same pattern keeps its own results, and neither gets the other\'s', async ({ each }) => {
    for (const first of [false, true]) {
        const r = (await each('slashNotAllowed', { first }, { variants: ['current'] })).current;
        assert.deepEqual(r.chat, [0, 1, 2, 3, 4].map(i => `MINE[m${i}]`), `first: ${first}`);
        assert.equal(r.slash, 'CARD[m0]');
        assert.deepEqual(r.again, ['CARD[m0]', 'MINE[m0]']);
    }
});

test('switching SillyTavern\'s macro engine while the page is open reaches the results ③, ⑥ and ⑨ keep', async ({ each }) => {
    const r = await each('macroEngineSwitch', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.current, r.none);
    assert.notEqual(r.none[0], r.none[1], 'the engines differ on this text');
});

test('③ keeps one state of a text that grows while a reply streams, so the next prompt still finds the other messages\' results', async ({ each }) => {
    const r = (await each('memoStream', null, { variants: ['current'] })).current;
    assert.deepEqual([r.first, r.second, r.third], [100, 0, 0], 'prompt script runs');
    assert.ok(r.kept <= 2, `${r.kept} entries of the reply`);
    assert.equal(r.right, true);
});

test('① counts a match that changed nothing without running the pattern a second time', async ({ each }) => {
    const r = (await each('matchedOnce', null, { variants: ['current'] })).current;
    assert.deepEqual(r, { tests: 0, runs: 60, matched: 20, changed: 0 });
});

test('order conflicts: a script that formats a block before another one cleans up its tags is none; swapping the scripts clears the advice', async ({ each }) => {
    const r = (await each('conflictOrder', null, { variants: ['current'] })).current;
    assert.deepEqual(r, { cardFirst: [], stripFirst: ['Strip > Card'], swapped: [], wide: [] });
});

test('"Measure on this chat" trips no script for ⑧ and keeps nothing when the chat grew or was opened again meanwhile', async ({ each }) => {
    const r = (await each('measureLeavesNothing', null, { variants: ['current'] })).current;
    assert.equal(r.plain, 'This chat (4 messages on screen)');
    assert.deepEqual([r.tripped, r.toasts], [false, 1], 'no toast of ⑧, the result\'s own only');
    assert.equal(r.grown, 'The chat changed during the measurement: nothing was kept.');
    assert.equal(r.reopened, r.grown);
});

test('the time a chat took to open leaves out what was rendered before SillyTavern emptied the chat', async ({ each }) => {
    const r = (await each('openingTime', null, { variants: ['current'] })).current;
    assert.equal(r, 'its own time only');
});

test('⑤ usage is the sum of the stored rows after the open chat was deleted', async ({ each }) => {
    const r = (await each('persistUsage', null, { variants: ['current'] })).current;
    assert.deepEqual(r.before.shown, r.before.stored);
    assert.equal(r.before.doomed, 20);
    assert.deepEqual(r.after.shown, r.after.stored);
    assert.equal(r.after.doomed, 0);
});

test('⑤ off reads and keeps no rows and leaves the usage line; they can still be cleared, and on again they are read', async ({ each }) => {
    const r = (await each('persistOff', null, { variants: ['current'] })).current;
    assert.deepEqual([r.reads, r.kept, r.usage], [0, 0, false]);
    assert.deepEqual(r.on, { reads: 1, kept: 2 });
    assert.equal(r.left, 0);
});

test('⑤: a text stored while ⑨ was off is replaced by its HTML once ⑨ is on', async ({ each }) => {
    const r = (await each('persistTextToHtml', null, { variants: ['current'] })).current;
    assert.deepEqual(r, { off: 'text', same: true, hits: 1, on: 'html' });
});

test('⑤ creates no database in a SillyTavern without the MessageFormatter hooks', async ({ each }) => {
    const r = (await each('persistNoHooks', null, { variants: ['current'], hooks: false })).current;
    assert.deepEqual(r, { hooks: false, databases: [] });
});

test('the advice names scripts in use only; the row of one turned off stays, dimmed and without the off button', async ({ each }) => {
    const r = (await each('adviceInUse', null, { variants: ['current'] })).current;
    assert.deepEqual(r.before, [2, { past: false, off: true }]);
    assert.deepEqual(r.after, [0, { past: true, off: false }]);
});

test('a script whose matches all came from stored results is not "never matched", and the runs those saved count in the time saved', async ({ each }) => {
    const r = (await each('storedRuns', null, { variants: ['current'] })).current;
    assert.deepEqual([r.runs, r.matched, r.bypass], [30, 0, 10]);
    assert.ok(!r.warnings.includes('no match'), r.warnings.join());
    assert.deepEqual(r.candidates, []);
    assert.equal(r.saved, true);
    assert.deepEqual(r.hits, [10, 0]);
});

test('⑧: a script it turned off stays off and keeps its row through "Reset stats" and with ① off; the toast\'s controls can be focused, and Undo prints the chat again', async ({ each }) => {
    const r = (await each('breakerState', null, { variants: ['current'] })).current;
    assert.ok(r.tripped.includes('off'), r.tripped.join());
    assert.ok(r.afterReset.includes('off'), r.afterReset.join());
    assert.equal(r.skipped, true);
    assert.deepEqual(r.control, [0, 'underline', 'pointer']);
    assert.equal(r.undone.printed, 1);
    assert.ok(!r.undone.marks.includes('off'), r.undone.marks.join());
});

test('the panel keeps the keyboard\'s place through a redraw and follows a script switched off with nothing run since', async ({ each }) => {
    const r = (await each('panelFollows', null, { variants: ['current'] })).current;
    assert.deepEqual([r.title, r.icon], ['runs', 'Two rpk-off']);
    assert.deepEqual([r.before, r.after], ['2 of 2', '1 of 2']);
});

test('a lint fix never writes over an edit made after the list was drawn', async ({ each }) => {
    const r = (await each('staleFix', null, { variants: ['current'] })).current;
    assert.deepEqual(r, { saved: '/a+c/', listed: false });
});

test('④ paragraph cache: boundaries are where showdown ends a block (lazy lines, fences, references, mismatched tags)', async ({ each }) => {
    const cases = [
        ['a list item goes on in a plain line', 'One.\n\n- item\nmore\n\nnext\n', ['One.']],
        ['a quote too', '> quote\nmore\n\nnext\n', []],
        ['``` with text after it on its line opens no block', '```code``` here\n\nnext\n\n', ['```code``` here']],
        ['a block closes on its own marker only', '~~~\na\n\n```\n\nb\n~~~\n\nnext\n', ['~~~\na\n\n```\n\nb\n~~~']],
        ['the line after the opening one closes nothing', '```\n```\n\na\n```\n\nnext\n', ['```\n```\n\na\n```']],
        ['a reference definition without a space: never split', 'See [1].\n\n[1]:http://a.b\n\nnext\n', []],
        ['nor one that breaks off inside its brackets', 'See [a\nb].\n\n[a\nb]: http://a.b\n\nnext\n', ['See [a\nb].']],
        ['a status in brackets is none', '[HP: 5\nMP: 3]\n\nnext\n', ['[HP: 5\nMP: 3]']],
        ['a closing tag that is not the innermost one\'s', '<div><b>\n\na</div>\n\nb</b>\n\nnext\n', []],
        ['a definition in a code block that is not closed', 'a\n\nb\n\n````\n[x]: y\n```\n', ['a', 'a\n\nb']],
        ['a comment in a comment', '<!--\n<!-->\n\nb -->\n\nnext\n', ['<!--\n<!-->\n\nb -->']],
        ['no cut before a comment', 'a\n\n<!-- x -->\n\nnext\n', ['a\n\n<!-- x -->']],
        ['a plain paragraph', 'a\n\nb\n\nc\n', ['a', 'a\n\nb']],
        ['a line of full-width spaces is text', 'a\n\u3000\nb\n\nc\n', ['a\n\u3000\nb']],
        ['<code> is a tag in inline code too', 'Use `<code>` here.\n\nMore.\n\nThen `</code>`.\n\nnext\n', ['Use `<code>` here.\n\nMore.\n\nThen `</code>`.']],
        ['a wrapper tag HTML does not know ends with its paragraph', '<content>\nOne.\n\nTwo.\n\n</content>\n\nnext\n', ['<content>\nOne.', '<content>\nOne.\n\nTwo.', '<content>\nOne.\n\nTwo.\n\n</content>']],
        ['a stray backtick opens nothing the next paragraph is in', 'It`s one.\n\nTwo.\n\nnext\n', ['It`s one.', 'It`s one.\n\nTwo.']],
        ['an image holds nothing', '<img src="a">\n\nnext\n', ['<img src="a">']],
        ['another tag in inline code is not', 'Use `<b>` here.\n\nnext\n', ['Use `<b>` here.']],
        ['<% %> is one block, blank lines and all', 'a\n\n<% x\n\ny %>\n\nnext\n\nb\n', ['a', 'a\n\n<% x\n\ny %>', 'a\n\n<% x\n\ny %>\n\nnext']],
        ['up to a %> at the end of a paragraph', 'a\n\n<% if (x) { %>\nb\n\nc\n<% } %>\n\nnext\n', ['a', 'a\n\n<% if (x) { %>\nb\n\nc\n<% } %>']],
        ['<? ?> too', '<? x\n\ny ?>\n\nnext\n', ['<? x\n\ny ?>']],
        ['<%> is no whole one', '<%>\n\na %>\n\nnext\n', ['<%>\n\na %>']],
        ['a %> in an element is not its end', '<% x\n\n<div>\ny %>\n\n</div>\n\nz %>\n\nnext\n', ['<% x\n\n<div>\ny %>\n\n</div>\n\nz %>']],
        ['one behind a heading: nothing is cut after it', 'a\n\n# b\n<%= x %>c\n\n<%= y %>\n\nnext\n\nmore\n', ['a']],
        ['in a paragraph it is text', 'a\n\nb\n<%= x\n\nnext\n', ['a', 'a\n\nb\n<%= x']],
        ['a list goes on with a line that begins with a full-width blank', '1. a\n\n\u3000b\n\n2. c\n\nd\n\ne\n', ['1. a\n\n\u3000b\n\n2. c\n\nd']],
        ['which alone is a paragraph', 'a\n\n\u3000b\n\nc\n', ['a', 'a\n\n\u3000b']],
    ];
    const r = (await each('paragraphCuts', cases.map(c => c[1]), { variants: ['current'] })).current;
    cases.forEach(([name, , want], i) => assert.deepEqual(r[i], want, name));
});

test('the verdict of a measurement fits its figures: a render that is mostly regex, a slower run', async ({ each }) => {
    const stages = (regex, rest) => ({ off: { regex, markdown: rest, sanitize: 0, hook: 0 }, on: { regex, markdown: rest, sanitize: 0, hook: 0 } });
    const { stubborn, slower } = (await each('verdictLines', {
        stubborn: { messages: 40, off: 2000, on: 1900, over16: { off: 40, on: 40 }, stages: stages(1800, 200) },
        slower: { messages: 40, off: 400, on: 700, over16: { off: 0, on: 0 }, stages: stages(120, 280) },
    }, { variants: ['current'] })).current;
    assert.ok(stubborn.some(l => l.startsWith('The regex stage is most of this render')), stubborn.join('\n'));
    assert.ok(!stubborn.some(l => l.startsWith('The regex stage is not the cost')), stubborn.join('\n'));
    assert.ok(slower.some(l => l.startsWith('This time the render took longer')), slower.join('\n'));
    assert.ok(![...slower, ...stubborn].some(l => l.includes('costs nothing')), slower.join('\n'));
});

test('a SillyTavern whose regex engine cannot be patched: the extension loads, says so and does nothing else', async ({ each }) => {
    const r = (await each('unsupported', null, { variants: ['current'], old: true, hooks: false })).current;
    assert.deepEqual(r, { head: '⚠ Not supported by this SillyTavern', summary: true, rows: 0, report: true, off: '"Anything" is not in the Regex extension\'s list.' });
});

test('in a narrow Regex list the cost chip is cut before the script\'s name, with its whole text in the tooltip', async ({ each }) => {
    assert.deepEqual((await each('narrowChips', { width: 215 }, { variants: ['current'] })).current, { nameCut: false, chipCut: true, title: true });
    assert.deepEqual((await each('narrowChips', { width: 400 }, { variants: ['current'] })).current, { nameCut: false, chipCut: false, title: true });
});

// ---- 0.7.0 ----

test('⑤ follows SillyTavern\'s renames: what was stored under a chat\'s or a character\'s old name goes, another character\'s chat of the same name stays', async ({ each }) => {
    const r = (await each('persistRenamed', null, { variants: ['current'] })).current;
    assert.deepEqual(r.before, { a: 2, b: 2, c: 2, group: 2 });
    assert.deepEqual(r.after, { a: 0, b: 2, c: 0, group: 0 });
});

test('⑤ in a browser out of storage: the usage is what is stored, old rows make room, and with none left ⑤ says it cannot store', async ({ each }) => {
    const r = (await each('persistQuota', null, { variants: ['current'] })).current;
    assert.deepEqual(r.before.shown, r.before.stored);
    assert.ok(r.before.stored[0] >= 20); // the other tests' chats are in the same database
    assert.deepEqual(r.full.shown, r.full.stored);
    const left = r.full.stored[1] / r.before.stored[1];
    assert.ok(left > 0 && left <= 0.5, `the older half of the stored results made room (${left} left)`);
    assert.deepEqual(r.empty, { shown: [0, 0], stored: [0, 0], available: false });
});

test('SillyTavern\'s "clean" hook deletes the database and the settings, and nothing is stored after it', async ({ each }) => {
    const r = (await each('cleanHook', null, { variants: ['current'] })).current;
    assert.equal(r.rows, 2);
    assert.ok(r.ms < 4000, `SillyTavern waits 5 s for a hook (${r.ms} ms)`);
    assert.deepEqual(r.after, [false, false]);
    assert.deepEqual(r.later, [false, false]);
    assert.equal(r.shown, 'x <b>y</b>');
});

test('⑩ slow patterns: SillyTavern\'s own output in a fraction of the time, also where its engine would not come back', async ({ each }) => {
    const none = (await each('boost', { slow: false }, { variants: ['none'] })).none;
    const ours = (await each('boost', { slow: true }, { variants: ['current'] })).current;
    const { stuck, ...out } = ours.out;
    assert.deepEqual(out, none.out);
    assert.equal(stuck, true);
    assert.ok(ours.times.stuck < 200, `${ours.times.stuck} ms`);
    assert.ok(ours.times.all < none.times.all / 5, `${ours.times.all} ms, ${none.times.all} ms without`);
});

test('⑩ switch: off, the pattern runs as written; on, ⑦ lets a pattern without risk left run and its badge says so', async ({ each }) => {
    const r = (await each('boostPanel', null, { variants: ['current'] })).current;
    assert.deepEqual(r.on, [true, { boosted: 1, fused: 0, badge: true, nested: false, line: true }]);
    assert.deepEqual(r.off, [false, { boosted: 1, fused: 1, badge: false, nested: false, line: true }]);
});

// ---- 0.8.0: what the code review of 0.7.0 found ----

for (const profile of [null, { memo: false, htmlMemo: false, persist: false }]) {
    test(`a {{persona}} find pattern that compiles to another script's pattern keeps its own replacement (${profile ? '③⑨⑤ off' : 'defaults'})`, async ({ each }) => {
        const r = await each('personaCollision', profile);
        assert.deepEqual(r.none.slice(4), ['my PET', 'a PET b', 'my PET', 'a PET b'], 'the harness: A takes over after the change');
        assert.deepEqual(r.current, r.none);
    });
}

for (const [label, arg] of [
    ['defaults, a replacement with an escaped brace', { replaceString: '[{{persona}}]\\{' }],
    ['⑥ off', { replaceString: '[{{persona}}]', profile: { fastPath: false } }],
    ['③⑨⑤ off', { replaceString: '[{{persona}}]', profile: { memo: false, htmlMemo: false, persist: false } }],
]) {
    test(`a persona description that gains {{random}} rolls again on every render (${label})`, async ({ each }) => {
        const r = await each('personaTurnsVolatile', arg);
        assert.ok(new Set(r.none.slice(1)).size > 1, `the harness rolls: ${JSON.stringify(r.none)}`);
        assert.deepEqual(r.current, r.none);
    });
}

test('a {{random}} find pattern next to a fixed pattern it can compile to: each keeps its own replacement', async ({ each }) => {
    const r = await each('randomFindCollision');
    for (const v of ['none', 'current']) {
        assert.deepEqual(r[v].user, ['a [F]', 'a [F]', 'a [F]', 'a [F]'], v);
        assert.ok(r[v].ai.every(out => out === '[R] b' || out === 'a [R]') && r[v].ai.includes('a [R]'), `${v}: ${JSON.stringify(r[v].ai)}`);
    }
});

test('the analysers: ⑩ leaves modifier groups alone, long brace quantifiers, deep nesting and non-string trim strings give SillyTavern\'s output', async ({ each }) => {
    const r = await each('analyserEdges');
    assert.deepEqual(r.current.out, r.none.out);
    assert.equal(r.current.faults, 0, 'no internal error');
});

for (const profile of [null, { fastPath: false }]) {
    test(`a legacy marker split around a group follows a rename (${profile ? '⑥ off' : 'defaults'})`, async ({ each }) => {
        const r = await each('splitMarker', profile);
        assert.deepEqual(r.none, ['hi Ann there', 'hi Ann there', 'hi Bob there', 'hi Bob there'], 'the harness substitutes <user>');
        assert.deepEqual(r.current, r.none);
    });
}

test('⑤: another extension\'s AFTER_REGEX hook ordered before 0 changes a stored text once, not twice', async ({ each }) => {
    const r = await each('hookBeforeOurs');
    assert.deepEqual(r.none, ['b!', 'b!', 'b!']);
    assert.deepEqual(r.current, r.none);
});

test('∅: a script that never matches stays a candidate on a text with escaped braces', async ({ each }) => {
    const r = (await each('neverMatchedEscaped', null, { variants: ['current'] })).current;
    assert.deepEqual(r, { matched: 0, candidate: true });
});

test('lint "double escapes": only for a pattern that never matched, with its fix; not for one that finds a backslash and an n', async ({ each }) => {
    const r = (await each('doubleEscapeLint', null, { variants: ['current'] })).current;
    assert.deepEqual(r, [{ script: 'Copied', fix: true }]);
});

test('the CSV keeps a script name a spreadsheet would run as a formula as text', async ({ each }) => {
    const r = (await each('csvFormula', null, { variants: ['current'] })).current;
    assert.ok(r.includes('"\'=HYPERLINK(""x"")"'), JSON.stringify(r));
    assert.ok(r.includes('plain'), JSON.stringify(r));
});

test('/regexperf typed in the chat box: outcomes show as toasts, an unknown argument says so; the argument help keeps its <script name>', async ({ each }) => {
    const r = (await each('slashToasts', null, { variants: ['current'] })).current;
    assert.equal(r.toasts.length, 3, JSON.stringify(r.toasts));
    assert.equal(r.toasts[0], 'Stats reset');
    assert.match(r.toasts[1], /"nothing-like-it" is not in the Regex extension's list/);
    assert.match(r.toasts[2], /Unknown argument "mesure"/);
    assert.match(r.usage, /off &lt;script name&gt;/);
});

test('auto-measure: once when a chat opens, not again when the same chat is printed again', async ({ each }) => {
    const r = (await each('autoMeasureOnce', null, { variants: ['current'] })).current;
    assert.deepEqual(r, { first: 1, reload: 1, other: 2 });
});

// ---- 0.8.0: features ----

for (const profile of [null, { fastPath: false }, { memo: false }]) {
    test(`feature 1: prompt scripts with {{user}} {{char}} {{persona}} are cached and templated for prompts too, and follow a rename (${profile ? Object.keys(profile)[0] + ' off' : 'defaults'})`, async ({ each }) => {
        const r = await each('promptStatic', profile);
        const { runs, ...outs } = r.current;
        const { runs: noneRuns, ...noneOuts } = r.none;
        assert.deepEqual(outs, noneOuts);
        assert.match(r.none.renamed[0], /\[Dora says hello\] and Ann \(a calm person\)/);
        assert.match(r.none.persona[0], /\(a loud person\)/);
        assert.deepEqual(r.none.sendas, ['say < and Char>', 'say <Zed and >', 'say < and Char>'], 'a trim string\'s {{char}} is the /sendas name');
        const all = (x) => Object.values(x).reduce((acc, n) => acc + n, 0);
        assert.ok(all(noneRuns) >= 80, `SillyTavern runs both scripts on every message: ${JSON.stringify(noneRuns)}`);
        if (profile?.memo !== false) assert.equal(all(runs), 0, `the second prompt is served from ③: ${JSON.stringify(runs)}`);
    });
}

test('feature 2: the last reply\'s prompt and save: regex time, runs, what ② and ③ avoided and the slowest script, in the JSON, the report and the summary', async ({ each }) => {
    const r = (await each('promptPrep', null, { variants: ['current'] })).current;
    assert.equal(r.before, null, 'nothing before a reply');
    assert.equal(r.first.runs, 30, 'the first prompt runs Tag on every message');
    assert.equal(r.first.avoided, 30, 'Absent is skipped by ② on every message');
    assert.equal(r.first.slowest[0].name, 'Tag');
    assert.deepEqual([r.second.runs, r.second.avoided], [0, 60], 'the next prompt: Tag from ③, Absent skipped');
    assert.match(r.text, /^Last reply's prompt and save: regex [\d.]+ ms over 0 runs, 60 avoided by ② and ③$/);
    assert.equal(r.summary, true);
});

test('feature 3: a character\'s scripts are checked when its chat opens: a toast names the risky and the invalid ones, once; the option turns it off', async ({ each }) => {
    const r = (await each('cardCheck', null, { variants: ['current'] })).current;
    assert.equal(r.length, 1, JSON.stringify(r));
    assert.equal(r[0], 'warning: Scripts of Carda: exponential backtracking risk: Words; invalid pattern: Broken. Not allowed yet. Should one freeze the page, it is off when you load the page again (⑪).');
    const off = (await each('cardCheck', { on: false }, { variants: ['current'] })).current;
    assert.deepEqual(off, []);
});

// ---- 0.8.1: this extension's own runs ----

test('the lint and the order check run no pattern where it can backtrack for ever or starts with a repeat, and the lint searches 16 matched runs a script', async ({ each }) => {
    const r = await each('ownRuns', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.current.out, r.none.out);
    assert.ok(r.current.ms < 250, `3 messages took ${r.current.ms} ms: a pattern ran where SillyTavern does not run it (froze the page in 0.8.0)`);
    assert.match(r.current.conflict ?? '', /^"Strip b" runs first and removes the literal "After b" looks for: 3 times \(match not verified: a long input, or a pattern too costly to run again\)$/);
    assert.equal(r.current.advice, 'Possible order conflict: Strip b runs first and removes text After b needs (3 times). Match not verified: a long input, or a pattern too costly to run again.');
    assert.deepEqual(r.current.probes, { digit: 16, open: 0, twice: 0 }, 'the search for a second match: 16 runs of a cheap pattern, none of one starting with [\\s\\S]*?');
});

test('"Measure on this chat" keeps ⑩\'s rewrite of a pattern whose backtracking it removes, in the features-off pass too', async ({ each }) => {
    const r = (await each('measureEased', null, { variants: ['current'] })).current;
    assert.ok(r.ms < 500, `the measurement took ${r.ms} ms: the features-off pass ran the pattern without ⑩`);
    assert.match(r.result, /This chat \(3 messages on screen\)/);
});

// ---- 0.9.0 ----

test('a render served from ⑨ runs no script; each display script SillyTavern would have run (placement, depth) counts a skipped run', async ({ each }) => {
    const r = await each('servedRenders', null, { variants: ['none', 'current'] });
    assert.deepEqual(r.current.first, r.none.first);
    assert.deepEqual(r.current.second, r.none.second);
    assert.equal(r.current.gets, 0, 'a served render reaches no script');
    assert.equal(r.current.htmlHits, 4);
    // messages 0 (AI, depth 3), 1 (user, 2), 2 (narrator, 1), 3 (user, 0); "Shared 1" and "Shared 2" run one after the other on one pattern
    assert.deepEqual(r.current.bypassed, { 'AI only': 1, 'User only': 2, 'Deep': 2, 'Shared 1, Shared 2': 2, 'Narration': 1 });
    const counted = Object.values(r.current.bypassed).reduce((a, b) => a + b, 0);
    assert.equal(counted, r.none.gets, 'as many skipped runs as SillyTavern alone runs scripts on the same render');
});

// ---- 0.10.0 / 0.11.0 ----

test('⑨ sanitized HTML: served renders skip the sanitizer after the first checks; media and hook changes sanitize again; a reopened chat is served from ⑤; a stale hook is caught', async ({ each }) => {
    const r = await each('keptSanitizing', null, { variants: ['none', 'current'] });
    const { current: c, none: n } = r;
    for (const k of ['first', 'second', 'third', 'media', 'back', 'reopened', 'hook', 'after']) assert.deepEqual(c[k].outs, n[k].outs, `${k}: the output is SillyTavern's`);
    assert.ok(n.second.sanitized === 6 && n.third.sanitized === 6, 'SillyTavern sanitizes every render');
    assert.equal(c.first.sanitized, 7, 'six messages and the probe');
    assert.equal(c.second.sanitized, 3, 'served: the first three of the session are checked against the sanitizer');
    assert.equal(c.third.sanitized, 0, 'served');
    assert.equal(c.media.sanitized, 7, 'external media forbidden: another key, sanitized again (and a probe)');
    assert.equal(c.back.sanitized, 0, 'allowed again: the earlier results');
    assert.equal(c.reopened.sanitized, 0, 'a chat opened afresh is served from the sanitized HTML in its ⑤ rows');
    assert.equal(c.hook.sanitized, 7, 'a hook added: sanitized again');
    assert.match(c.hook.outs[0], /<b class="h">/);
    // a hook that follows its own state serves stale output until a sampled check (1 in 64) meets it; then the cache is off
    const caught = c.stale.findIndex(out => out.endsWith('<!--q-->'));
    assert.ok(caught > 0, `stale renders before the check: ${caught}`);
    assert.ok(c.stale.slice(caught).every(out => out.endsWith('<!--q-->')), 'every render after the check is sanitized');
    assert.ok(c.after.outs.every(out => out.endsWith('<!--q-->')));
    assert.equal(c.warnings, 1);
    assert.equal(c.pipeline.off, true);
    assert.equal(c.pipeline.fallbacks, 1);
});

test('⑨ markdown conversions: a reprint after a script edit or a rename converts only the messages whose text changed; a converter change converts all; a stale extension is caught', async ({ each }) => {
    const r = await each('keptMarkdown', null, { variants: ['none', 'current'] });
    const { current: c, none: n } = r;
    for (const k of ['first', 'edit1', 'edit2', 'rename', 'extended', 'after']) assert.deepEqual(c[k].outs, n[k].outs, `${k}: the output is SillyTavern's`);
    assert.ok([n.edit1, n.edit2, n.rename].every(x => x.converted === 6), 'SillyTavern converts every message of every print');
    assert.equal(c.first.converted, 6);
    assert.equal(c.edit1.converted, 2 + 3, 'the two edited messages, and the first three served conversions of the session checked');
    assert.equal(c.edit2.converted, 2, 'the two edited messages only');
    assert.equal(c.rename.converted, 1, 'only the message with the name in it');
    assert.equal(c.extended.converted, 6, 'an extension added to the converter: every message converted again');
    assert.match(c.extended.outs[0], /<b class="x">/);
    const caught = c.stale.findIndex(out => out.endsWith('<!--q-->'));
    assert.ok(caught > 0, `stale renders before the check: ${caught}`);
    assert.ok(c.stale.slice(caught).every(out => out.endsWith('<!--q-->')), 'every render after the check is converted');
    assert.ok(c.after.outs.every(out => out.endsWith('<!--q-->')));
    assert.equal(c.warnings, 1);
    assert.deepEqual([c.pipeline.off, c.pipeline.fallbacks], [true, 1]);
});

// ---- 0.12.0 ----

const wait = (ms) => new Promise(ok => setTimeout(ok, ms));
test('⑪ freeze guard: a script that never came back is off on every later page, until Undo; then nothing is left of it', async ({ open }) => {
    const frozen = await open('current');
    const cdp = await frozen.page.createCDPSession();
    frozen.run('freezeGuard', { step: 'hang' }).catch(() => {});
    await wait(4000);
    cdp.send('Page.crash').catch(() => {}); // the hung page is killed, as the browser's "page unresponsive" dialog does
    await wait(300);
    await frozen.close().catch(() => {});
    const page = async (step, chatId) => {
        const p = await open('current');
        const r = await p.run('freezeGuard', { step, chatId });
        await p.close();
        return r;
    };
    const off = await page('off');
    assert.equal(off.shown, 'a'.repeat(63) + 'b', 'the message shows without the script, the others run');
    assert.deepEqual([off.early, off.toasts], [0, 1], 'told once, when the script is skipped');
    assert.equal(off.toastText, '"Hangs <b>" froze the page: it had not finished on 65 characters (message #1) after 3 s. It is off until you turn it back on or edit its pattern. Undo Open script');
    assert.equal(off.badge, 'Froze the page: off until you turn it back on or edit its pattern. Click to turn it back on.');
    assert.deepEqual([off.row.tripped, off.row.froze, off.row.broken], [true, true, 2]);
    assert.match(off.flags, /froze the page/);
    assert.deepEqual([off.row.spike.len, off.row.spike.head.slice(0, 5)], [65, 'aaaaa'], 'with the text it hung on, for a repro');
    assert.match((await page('off', 'another')).toastText, /on 65 characters \(message #1 of the chat "frozen"\) after 3 s\./, 'in another chat, the number is not one of its messages');
    const gone = await page('gone');
    assert.deepEqual(gone.listed, [['Hangs <b>'], ['Fine']], 'listed while a script has the pattern, before it ran too');
    assert.doesNotMatch(gone.text, /Hangs/);
    const undo = await page('undo');
    assert.deepEqual([undo.shown, undo.toastText], [off.shown, off.toastText], 'off on the next page too');
    assert.equal(undo.undone, 'x', 'Undo turns it back on');
    assert.deepEqual(await page('clean'), { early: 0, shown: 'x', toasts: [], warnings: [] });
});

test('feature 3: a preset\'s scripts are checked too, at the first chat and when another preset is selected, once each', async ({ each }) => {
    const r = (await each('presetCheck', null, { variants: ['current'] })).current;
    const tail = 'Should one freeze the page, it is off when you load the page again (⑪).';
    assert.deepEqual(r, {
        opened: [`warning: Scripts of the preset "Default": exponential backtracking risk: First. ${tail}`],
        again: [],
        other: [`warning: Scripts of the preset "Other": exponential backtracking risk: Second; invalid pattern: Broken. Not allowed yet. ${tail}`],
        back: [],
        plain: [],
    });
});

test('stress test: names the patterns that take over 500 ms on a text made for them, marked by the analyzer or not, and none that never does; the page stays usable; a click stops it', async ({ each }) => {
    const r = (await each('stressTest', null, { variants: ['current'] })).current;
    const slow = Object.entries(r.results).filter(([, x]) => x.slow).map(([name]) => name);
    assert.deepEqual(slow, Object.keys(r.results).filter(name => name.startsWith('Bad')), JSON.stringify(r.results));
    assert.deepEqual([slow.length, Object.keys(r.results).length], [20, 34], 'a script that is turned off is left out');
    assert.match(r.told, /^Stress test of 34 patterns, on texts of up to 5000 characters made to make them backtrack: 20 took over 500 ms\.\n"Bad 0": over 500 ms on \d+ characters, starting "a+/);
    assert.ok(r.gap < 400, `the page answered every ${r.gap} ms at least`);
    assert.deepEqual(Object.keys(r.marks.bad), ['stress'], 'no static mark for .*a.*b');
    assert.match(r.marks.bad.stress, /^Stress test: over 500 ms on \d+ characters, starting "(?:b\\n)?a+/);
    assert.match(r.marks.good['(a+)+'], /\nStress test: at most [\d.]+ ms on the texts it tried, of up to 5000 characters\.$/, 'the static mark says that the test did not confirm it');
    assert.equal(r.idle, 'Stress-test patterns');
    assert.match(r.results['Bad 16'].head, /^<\/thinking>\n<thinking>/, 'a text ② lets through');
    assert.match(r.busy, /^Testing \d+ of 34 \(click to stop\)$/);
    assert.equal(r.again, 'A stress test is already running.');
    assert.equal(r.after, r.idle);
    assert.match(r.stopped, /^Stress test of \d patterns \(stopped before the other \d+\)/);
});

const current = { variants: ['current'] };
const both = { variants: ['none', 'current'] };

test('⑨ ⑤ key: a hidden message is formatted anew when it crosses a script\'s depth limit, as SillyTavern counts its depth', async ({ each }) => {
    const r = await each('hiddenDepth', null, both);
    assert.deepEqual(r.current, r.none);
});

test('a find pattern with a macro inside a macro keeps its own replacement when it comes to equal another script\'s pattern', async ({ each }) => {
    const r = await each('nestedMacroFind', null, both);
    assert.deepEqual(r.current, r.none);
});

test('⑥ a named group called char is a group, not the {{char}} marker: the script keeps its fast path', async ({ each }) => {
    const r = await each('groupNamedChar', null, both);
    assert.deepEqual(r.current.out, r.none.out);
    assert.ok(r.current.fast.speaker > 0);
    assert.equal(r.current.fast.char, r.current.fast.speaker);
    assert.deepEqual(r.current.warnings, []);
});

test('order conflicts are found past a script that leaves the text alone', async ({ each }) => {
    assert.deepEqual((await each('conflictBetween', null, current)).current, [['Strip tags', 'Mood card', 6]]);
});

test('① the sampling counts a prompt script\'s first runs; the last reply\'s figures leave out the streaming updates', async ({ each }) => {
    const r = (await each('countedRuns', null, current)).current;
    assert.equal(r.light, true, 'the sampling is on');
    assert.equal(r.prompt, 30);
    assert.ok(r.generation >= 30 && r.generation <= 34, `30 prompt runs and the save of the finished reply: ${r.generation}`);
});

test('⑨ ⑤ the time saved is what the stored renders took, also with no full render since', async ({ each }) => {
    const r = (await each('storedSaving', null, current)).current;
    assert.equal(r.served?.[0], 5, JSON.stringify(r));
    assert.ok(r.served[1] > r.full * 0.5 && r.served[1] < r.full * 1.5, `the five stored renders took ${r.full} ms: ${JSON.stringify(r)}`);
    assert.equal(r.after[0], 6);
    assert.ok(r.after[1] > r.served[1] * 1.1, `one heavy render more: ${JSON.stringify(r)}`);
});

test('the time stored HTML saves leaves out the setup its first render did', async ({ each }) => {
    const r = (await each('setupSaving', null, current)).current;
    assert.equal(r.htmlHits, 20, JSON.stringify(r));
    assert.ok(r.setup > 5, `the setup took ${r.setup} ms`);
    assert.ok(r.htmlSavedMs < r.setup * 20 / 3, JSON.stringify(r)); // each reuse counted the setup
    assert.ok(r.hook < r.setup, `nor is it in the bar: ${JSON.stringify(r)}`);
});

test('lint: a reference to a group name the pattern does not have', async ({ each }) => {
    assert.deepEqual((await each('misspelledGroup', null, current)).current, [['group-ref', 'Typo']]);
});

test('the lint\'s own search does not freeze on a full-width separator or a counted repeat', async ({ each }) => {
    const r = await each('ownSearch', null, both);
    assert.deepEqual(r.current.out, r.none.out);
    assert.ok(r.current.ms < r.none.ms + 200, `${r.current.ms} ms, SillyTavern alone ${r.none.ms} ms`);
});

test('"Measure on this chat" lets timers run, and ends when one opens a chat', async ({ each }) => {
    const r = (await each('measureYields', null, current)).current;
    assert.match(r.told, /^The chat changed during the measurement/);
    assert.ok(r.ticks >= 3, `${r.ticks} ticks`);
});

test('⑤ serves the first chat of a fresh page, one printed before APP_READY too; each result is counted once', async ({ open }) => {
    const chatId = 'first-chat';
    const page = async (step, options) => {
        const p = await open('current', options);
        try { return await p.run('firstChat', { step, chatId }); } finally { await p.close(); }
    };
    const stored = await page('store');
    assert.deepEqual([stored.converted, stored.hits, stored.stores], [12, 0, 12]);
    for (const [step, options] of [['first', {}], ['autoload', { ready: false }]]) {
        const r = await page(step, options);
        assert.deepEqual(r.out, stored.out, step);
        assert.deepEqual([r.hits, r.stores], [12, 0], step);
        assert.ok(r.loadMs > 0, `${step}: the opening is timed`);
    }
});

test('⑤ results of another SillyTavern version or set of extensions are not served', async ({ each }) => {
    assert.deepEqual((await each('storedElsewhere', null, current)).current, { same: 2, updated: 0, installed: 0, reordered: 2 });
});

test('⑨ ⑤ keep nothing while "Non-markdown strings" holds a macro that can change', async ({ each }) => {
    assert.deepEqual((await each('escapeMacro', null, current)).current, { '{{getvar::sep}}': 0, '{{char}},***': 2 });
});

test('another extension\'s hook gets its own text formatted while a stored result is shown', async ({ each }) => {
    const r = await each('hookFormats', null, both);
    assert.deepEqual(r.current, r.none);
});

test('⑤ goes on storing after another tab deletes its database, also while the rows are counted', async ({ each }) => {
    const r = (await each('closedWhileCounting', null, current)).current;
    assert.deepEqual(r, { out: [10, 10, 10], warnings: [] });
});

test('⑨ the entry limit counts messages, whatever is kept for each', async ({ each }) => {
    assert.equal((await each('htmlMemoRoom', null, current)).current, 10);
});

test('printing a chat builds SillyTavern\'s context once', async ({ each }) => {
    const r = await each('printContexts', null, both);
    assert.deepEqual(r.current.out, r.none.out);
    assert.ok(r.current.contexts - r.none.contexts <= 5, `${r.current.contexts} for 40 messages`);
});

test('/regexperf off takes a quoted name and tells the outcome once', async ({ each }) => {
    assert.deepEqual((await each('offQuoted', null, current)).current, { told: 'Turned off: Alpha one', off: [true, false], toasts: [['info', 'Turned off: Alpha one']] });
});

test('⚡ follows its message past a deletion, and goes nowhere once it is gone', async ({ each }) => {
    assert.deepEqual((await each('spikeMoved', null, current)).current, { before: ['2', 2], deleted: ['1', 1], edited: ['2', 2], gone: [null, null] });
});

test('cost chips claim no time for a script that was never timed', async ({ each }) => {
    const r = (await each('chipUntimed', null, current)).current;
    assert.match(r.timed, /^[\d.]+ ms/);
    assert.equal(r.served, null);
});

test('the table\'s badges stay in reach beside a long script name, however many there are', async ({ each }) => {
    assert.deepEqual((await each('longName', null, { ...current, theme: true })).current, { 900: ['⚡'], 330: ['⚡'] });
    const many = ['(a+)+', 'stress', 'off', '⚡'];
    assert.deepEqual((await each('longName', { many: true }, { ...current, theme: true })).current, { 900: many, 330: many });
});

test('the stress test: no script on, a script with a macro in its pattern, ⑩ switched meanwhile', async ({ each }) => {
    const r = (await each('stressEdges', null, current)).current;
    assert.deepEqual(r.none, [['No script is on: there is nothing to test.'], 'Stress-test patterns']);
    assert.deepEqual(r.midway, ['', false], 'no result before the test is done');
    assert.deepEqual(r.slow, ['Macro', 'Eased'], 'tested again in the form the patterns run in without ⑩');
    assert.match(r.unboosted[0], /^Stress test of 3 patterns, .* 2 took over 500 ms\.$/);
    assert.ok(r.macro.includes('stress'), r.macro.join());
    assert.match(r.twins[0], /^Stress test of 2 patterns, .* 2 took over 500 ms\.$/);
    assert.deepEqual(r.twins[1], ['As it is', 'Escaped']);
    assert.equal(r.cleared, 0, 'with ② switched, the patterns run on other texts');
    assert.deepEqual(r.blocked, [['The stress test could not run: blocked'], '']);
    assert.deepEqual(r.allOff, [['No script is on: there is nothing to test.'], '']);
});

test('⑤ ⑨ serve nothing stored before another extension added its hook or its showdown extension', async ({ each }) => {
    for (const kind of ['hook', 'converter']) {
        const r = await each('lateHook', { kind }, both);
        assert.deepEqual(r.current.out, r.none.out, kind);
        assert.equal(r.current.hits, 4, `${kind}: what is stored with it is served`);
    }
});

test('⑤ a hook another extension added before this one started counts like one added after it', async ({ open }) => {
    const page = async (options, arg) => {
        const p = await open('current', options);
        const { out, hits } = await p.run('hookPages', arg);
        await p.close();
        return [out.filter(html => html.includes('(seen)')).length, hits];
    };
    const early = { seenHook: true };
    assert.deepEqual([await page(), await page()], [[0, 0], [0, 2]]);
    assert.deepEqual([await page(early), await page(early)], [[2, 0], [2, 2]], 'nothing stored without it is served');
    assert.deepEqual(await page({}, { late: true }), [2, 2], 'started later on this page: the same hook');
    assert.deepEqual(await page(), [0, 0], 'gone again');
    for (const order of ['MIN_SAFE_INTEGER', 'MAX_SAFE_INTEGER']) assert.deepEqual(await page({}, { late: true, order }), [2, 0], `with this extension's own order, ${order}`);
});

test('another extension\'s hook that formats a message of its own leaves the stored one it runs for in place', async ({ each }) => {
    const r = await each('hookNests', null, both);
    assert.deepEqual(r.current, r.none);
});

test('⑤ ⑨ a script whose pattern does not compile until a variable is set applies once it is', async ({ each }) => {
    const r = await each('untilSet', null, both);
    assert.deepEqual(r.current, r.none);
    assert.ok(r.none.at(-1).includes('[late]'));
});

test('changing find patterns that come to equal another script\'s keep their own replacements', async ({ each }) => {
    const r = await each('changingFinds', null, both);
    assert.deepEqual(r.current, r.none);
});

test('⑨ messages a prompt script with a changing pattern or a script broken as it is written cannot touch are reused; a changing pattern runs as SillyTavern runs it', async ({ each }) => {
    const r = (await each('changingApart', null, current)).current;
    assert.deepEqual(r, { runs: [['A', 50, false], ['B', 50, false]], htmlHits: 4 });
});

test('⑨ an e-mail address, which showdown encodes at random, does not turn the kept conversions off', async ({ each }) => {
    const r = (await each('addressLinks', null, current)).current;
    assert.deepEqual([r.markdown.off, r.markdown.fallbacks, r.warnings], [false, 0, []]);
    assert.ok(r.markdown.hits > 0);
});

test('⑤ a long chat opens with the rows of the messages it shows, the rest are read after', async ({ each }) => {
    assert.deepEqual((await each('longChatRead', { hook: false }, current)).current, { wholeBefore: 0, printed: 100, wholeAfter: 1, older: 100, rows: 600 });
    for (const hook of ['all', 'the character\'s']) assert.deepEqual((await each('longChatRead', { hook }, current)).current, { wholeBefore: 1, printed: 100, wholeAfter: 1, older: 100, rows: 600 }, hook);
});

test('⑤ rows stored while a long chat\'s are still being read are counted once', async ({ each }) => {
    const r = (await each('countsWhileReading', null, current)).current;
    r.forEach(([counted, there], i) => assert.deepEqual(counted, there, `step ${i}`));
});

test('④ paragraph cache: a heading that comes again in the reply has the id SillyTavern gives it', async ({ each }) => {
    const r = await each('repeatedHeading', null, both);
    assert.deepEqual(r.current.out, r.none.out);
    assert.ok(r.none.out.at(-1).includes('id="one-2"'));
    assert.deepEqual(r.current.paragraph, { passes: 6, hits: 0, fallbacks: 0 }, 'whole conversions only while the repeated one is in the last paragraph');
});

test('④ paragraph cache: a boundary is looked for again when a script takes out what followed it', async ({ each }) => {
    assert.deepEqual((await each('blockGoesAway', null, current)).current, [0, 1, 1, 2]);
});

test('⑤ a chat opened while old results are dropped does not wait for that', async ({ each }) => {
    const r = (await each('openWhileEvicting', null, current)).current;
    assert.ok(r.during, 'they were being dropped');
    assert.ok(r.waited < 300, `${r.waited} ms`);
});

test('without the MessageFormatter hooks only the options that need them are locked', async ({ each }) => {
    assert.deepEqual((await each('noHooksOptions', null, { ...current, hooks: false })).current, { rpk_memoStatic: false, rpk_fastPathStatic: false, rpk_htmlMemo: true, rpk_persist: true });
});

// ---- 0.13.0 ----

test('a script turned off from the table is turned back on from its dimmed row, and by /regexperf on <name>', async ({ each }) => {
    const r = (await each('turnBackOn', null, { variants: ['current'] })).current;
    assert.deepEqual(r.before, { text: 'A B', past: false, off: true, on: false, disabled: [false, false] });
    assert.deepEqual(r.off, { text: 'alpha B', past: true, off: false, on: true, disabled: [true, false] }, 'off: the row stays, dimmed, with the control that turns it back on');
    assert.deepEqual(r.on, { text: 'A B', past: false, off: true, on: false, disabled: [false, false] }, 'back on: the script runs again and its row is as before');
    assert.deepEqual(r.replies, ['Turned off: Beta', 'Turned on: Beta', 'Already on: Beta', '"nope" is not in the Regex extension\'s list.', 'Usage: /regexperf on <script name>']);
    assert.deepEqual(r.after.disabled, [false, false]);
    assert.deepEqual(r.toasts, ['Turned off: Alpha', 'Turned on: Alpha', 'Turned off: Beta', 'Turned on: Beta'], 'each switch is said once, from the table and from the command');
});

test('a second measurement of the same chat says what changed since the one before it', async ({ each }) => {
    const r = (await each('measureAgain', null, { variants: ['current'] })).current;
    assert.equal(r.first.previous, null);
    assert.deepEqual([r.first.shown, r.first.text], [[], []], 'nothing to compare the first one with');
    assert.deepEqual(r.second.previous, { off: r.first.off, on: r.first.on }, 'the second carries the first one\'s figures');
    assert.match(r.second.shown[0], /^Since the measurement before it: [+−][\d.]+ ms with the features off \([\d.]+ → [\d.]+ ms\), [+−][\d.]+ ms with them on \([\d.]+ → [\d.]+ ms\)$/);
    assert.deepEqual(r.second.text, r.second.shown, 'the text report has the same line');
    assert.equal(r.third.previous, null, 'another message count: not compared');
    assert.deepEqual(r.third.shown, []);
});

test('↻: a script whose macro can change is named with the renders ⑤ and ⑨ could not store; a measurement leaves the count alone', async ({ each }) => {
    const r = (await each('cacheBlockers', null, { variants: ['current'] })).current;
    assert.equal(r.unstored, 3, 'the message the dice script matched, at each of its three renders');
    assert.deepEqual(r.rows.Dice, [3, ['{{random::1::2}}']], 'the changing macro is named, the name macro beside it is not');
    assert.deepEqual(r.rows.Bold, [0, []]);
    assert.equal(r.badges.Bold, null, 'a script without such a macro has no mark');
    assert.match(r.badges.Dice, /^Uses \{\{random::1::2\}\}, whose value can change from one render to the next: ⑤ and ⑨ could not store 3 renders because of it/);
    assert.equal(r.summary, '⑤ and ⑨ stored nothing for 3 renders, which are formatted in full every time: a macro whose value can change is used by Dice ({{random::1::2}}).');
    assert.equal(r.text + '.', r.summary, 'the text report has the same line');
    assert.ok(r.warnings.includes('not stored'), r.warnings.join());
    assert.equal(r.hits, 4, 'the other two messages are served from ⑨ on their second and third render');
    assert.equal(r.afterMeasure, 3, 'a measurement stores nothing and counts nothing');
});

test('a find pattern with a changing macro beside a {{user}} one: every value gets its own formatting; /regex runs each of two card scripts with one pattern', async ({ each }) => {
    const r = await each('changingBesideName', null, both);
    assert.deepEqual(r.none.moods.map(x => /<b>(.*?)<\/b>/.exec(x)[1]), ['mood=happy', 'mood=sad', 'mood=angry', 'mood=happy']);
    assert.deepEqual(r.current, r.none);
    assert.deepEqual(r.none.command, ['a one b', 'a TWIN b', 'a two b']);
});

test('"Measure on this chat" renders the messages on screen, with the translations SillyTavern shows: all of them are served from ⑨', async ({ each }) => {
    const r = (await each('measureShown', null, current)).current;
    assert.equal(r.messages, 20, '60 messages, the last 20 on screen');
    assert.match(r.said, /^This chat \(20 messages on screen\): /);
    assert.deepEqual([r.off, r.served], [0, 40], 'the text and the reasoning of each');
    assert.ok(r.slowest.every(i => i >= 40), JSON.stringify(r.slowest));
    assert.equal(r.kept, 20, 'each message once');
    assert.match(r.usage, /⑨ HTML cache: 20 messages, /);
});

test('"Measure on this chat" does not run a pattern that never ends on a text ② keeps it from', async ({ each }) => {
    const r = (await each('measureRisky', null, current)).current;
    assert.match(r.said, /^This chat \(2 messages on screen\): /);
    assert.deepEqual(r.row, [['Summary', 0, 2]]);
});

test('"Measure on this chat" formats the messages of a slice in one go, so the script lists are not read again for each', async ({ each }) => {
    const r = (await each('measureInOneGo', null, current)).current;
    assert.ok(r.renders >= 400 && r.reads < r.renders * 1.5, `${r.reads} reads for ${r.renders} renders (one each is SillyTavern's own)`);
});

test('what the page does during a measurement stays in the stats, nothing of the measurement shows, and a conflict solved meanwhile stays solved', async ({ each }) => {
    const r = (await each('measureBeside', null, current)).current;
    assert.equal(r.during, true, 'the measurement was still running');
    assert.deepEqual(r.conflicts, [1, 0]);
    assert.ok(r.seen.every(n => n === r.passes), `renders shown meanwhile: ${r.seen}, before: ${r.passes}`);
    assert.equal(r.input, 5, 'the five runs of the page itself');
});

test('a measurement, finished or stopped, leaves the chat variables display scripts set as they were', async ({ each }) => {
    const r = (await each('measureVariables', null, current)).current;
    assert.equal(r.printedTo, '59');
    assert.deepEqual(r.finished, { hp: '777' });
    assert.equal(r.said, 'Measurement cancelled.');
    assert.deepEqual(r.stopped, { hp: '777' });
});

test('the time saved leaves out a script\'s first runs, which compile its pattern, takes a run ② skipped for one that finds nothing, and claims nothing for a script that hardly ran', async ({ each }) => {
    const r = (await each('firstRuns', null, current)).current;
    assert.equal(r.early, null, 'two runs tell nothing yet');
    assert.deepEqual(r.skips, [['Tag', 32, 101], ['Rare', 1, 130]]);
    assert.equal(r.found, 0, 'the runs that found a tag, 1 ms each, say nothing of those without one');
    assert.ok(Math.abs(r.saved - 101 / 4) < 0.5, `101 skipped runs of Tag at 0.25 ms, and nothing for Rare, which ran once: ${r.saved}`);
});

test('④ goes on resting while another extension is still busy with the reply before', async ({ open }) => {
    const p = await open('current', { early: 'slowEnd' });
    try {
        const r = await p.run('slowEnd');
        assert.equal(r.rested, 30, 'every update of the second reply');
        assert.equal(r.stored, 2, 'the two finished replies');
    } finally { await p.close(); }
    assert.deepEqual(p.errors, []);
});

test('"Auto-save Message Edits": what is typed in the editor is formatted as ever and kept nowhere; the finished edit is', async ({ each }) => {
    const r = (await each('editorKeys', null, current)).current;
    assert.deepEqual(r.before, [2, 2]);
    assert.deepEqual(r.typing, r.before);
    assert.deepEqual(r.thinking, r.before);
    assert.deepEqual(r.done, [3, 3]);
    assert.match(r.last, /^<b>typed<\/b> k{30}$/);
});

test('④ without the MessageFormatter hooks rests the streamed message only, and renders one whose stream broke off again', async ({ each }) => {
    const r = (await each('streamWithoutHooks', null, { ...current, hooks: false })).current;
    assert.deepEqual(r.live, { streamed: '**new** text', older: '<b>old</b>', prompt: 'Hello' });
    assert.equal(r.broken, 1);
    assert.deepEqual([r.final, r.finished], ['<b>new</b> text', 0], 'a finished stream has its final render');
});

test('④ renders the message of a broken stream before SillyTavern announces it to other extensions', async ({ each }) => {
    assert.deepEqual((await each('brokenStreamOrder', null, current)).current, { atAnnouncement: 1, after: 1 });
});

test('"Last reply\'s prompt and save" keeps the reply\'s figures through a quiet request of an extension', async ({ each }) => {
    const r = (await each('quietRequest', null, { ...current, hooks: false })).current;
    assert.deepEqual([r.reply, r.quiet, r.marked], [10, 10, 10]);
    assert.equal(r.nested, 7, 'a request made while the reply starts');
    assert.equal(r.display, null, 'without the hooks, a run on a displayed message is none of the prompt\'s');
});

test('① stutter: the time a tab was hidden is no freeze; a long chat printed in one task is told apart as a whole', async ({ each }) => {
    const r = (await each('hiddenTab', null, current)).current;
    assert.ok(r.frames >= 2, JSON.stringify(r));
    assert.equal(r.frozen, 0, JSON.stringify(r));
    const p = (await each('longPrint', null, current)).current;
    if (p.longTasks) assert.ok(p.longTaskPipeMs > p.longTaskMs * 0.6, `900 renders in one task: ${JSON.stringify(p)}`);
});

test('an edit of the replacement starts the row\'s figures afresh', async ({ each }) => {
    assert.deepEqual((await each('replacementEdit', null, current)).current, { before: { runs: 25, slow: true }, after: { runs: 5, slow: false } });
});

test('⚡ clicked after a deletion the table has not been drawn for goes to its message', async ({ each }) => {
    const r = (await each('spikeClick', null, current)).current;
    assert.equal(r.marked, '1');
    assert.match(r.toast, /^Scrolled to message #1: /);
});

test('the stopwatch is on the scripts that format the display', async ({ each }) => {
    assert.deepEqual((await each('stopwatches', null, current)).current, { Bold: true, Prompt: false, Saved: false, '(unknown)': true });
});

test('cost chips: a script that is off shows none, also when another one runs its pattern', async ({ each }) => {
    assert.deepEqual((await each('chipOfOff', null, current)).current, { off: [true, false], both: [true, true], again: [true, false] });
});

test('defaults that depend on the device are not saved for the others: a phone opening a PC\'s SillyTavern gets its own', async ({ open }) => {
    const read = async (memory, settings, ua) => {
        const p = await open('current', { memory, settings, ua });
        try { return await p.run('deviceSettings'); } finally { await p.close(); }
    };
    const pc = await read(8);
    assert.deepEqual(pc.start, { memo: 64, html: 32, sampling: false, field: '64' });
    const phone = await read(2, pc.saved);
    assert.deepEqual(phone.start, { memo: 16, html: 8, sampling: true, field: '16' });
    assert.equal(phone.set, 48, 'a value the user sets is saved');
    assert.deepEqual([phone.reset, phone.savedAfter], [phone.start, []], '"Reset settings" goes back to the device\'s own');
    const older = await read(2, { schema: 1, memoMaxMB: 64, htmlMemoMaxMB: 20, profilerSampling: false }); // saved by 0.12.0 or older
    assert.deepEqual(older.start, { memo: 16, html: 20, sampling: true, field: '16' }, 'a PC\'s defaults go, a value of the user\'s own stays');
    const inNetwork = await read(0, undefined, 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36');
    assert.deepEqual(inNetwork.start, { memo: 32, html: 16, sampling: true, field: '32' }, 'a phone that does not say, as over plain HTTP');
    assert.deepEqual((await read(0)).start, pc.start, 'a PC that does not say');
});

test('a card\'s or a preset\'s risky script is named before SillyTavern asks to allow it', async ({ open }) => {
    const p = await open('current', { early: 'regexUi' });
    try {
        assert.deepEqual(await p.run('warnFirst'), ['warning: Scripts of Carda: exponential backtracki', 'popup: allow the scripts of the card?', 'warning: Scripts of the preset "Other": exponenti', 'popup: allow the scripts of the preset?']);
    } finally { await p.close(); }
});

test('reading the scripts: five macros in one pattern and 200 words in another take no time', async ({ each }) => {
    const r = await each('manyMacros', null, both);
    assert.equal(r.none.out, '<b>name-c</b> met [WORD7]');
    assert.equal(r.current.out, r.none.out);
    assert.ok(r.current.ms < 500, `${r.current.ms} ms`);
});

test('a find pattern that does not compile until a variable or a name changes: its depth limit counts from the start, and it is not called invalid', async ({ each }) => {
    const r = await each('patternLater', null, both);
    assert.deepEqual(r.none.out, ['She is happy! now', 'She is <b>happy</b>! now', 'Alice! and C++!', '[Alice!] and C++!']);
    assert.deepEqual(r.current.out, r.none.out);
    assert.deepEqual(r.current.invalid, ['Broken'], 'neither the one that waits for its variable nor the one with a name');
    assert.deepEqual(r.current.rows, ['Mood', 'Name'], 'their runs carry their names');
});

test('reading the scripts evaluates no macro that writes a variable, and none that changes of a script that is not allowed', async ({ each }) => {
    const r = await each('readingWritesNothing', null, both);
    assert.deepEqual(r.none, { read: {}, out: 'a dog', after: { own: '1' } });
    assert.deepEqual(r.current, r.none);
});

test('a changing pattern that comes to equal one written differently, and /regex with a script that is not allowed, keep their own replacements', async ({ each }) => {
    const r = await each('sameFormOtherString', null, both);
    assert.deepEqual(r.none, ['TAG <happy> MOOD', 'TAG MOOD <calm>', 'TAG <happy> MOOD', 'a one', 'a two']);
    assert.deepEqual(r.current, r.none);
});

test('③ ⑥ ⑨ apply to replacements such as <font color=$1>; a macro that comes of a group beside a bracket is SillyTavern\'s to evaluate', async ({ each }) => {
    for (const profile of [null, { fastPath: false }, { memo: false }]) {
        const r = await each('groupBesideBracket', profile, both);
        assert.equal(r.none.out[0][0], '<font color=red>hot</font>');
        assert.equal(r.none.out[0][1], '<b> and Ann');
        assert.ok(new Set(r.none.out.slice(0, 6).map(x => x[2])).size > 1, 'the assembled {{random}} rolls');
        const rolled = (out) => out.map(x => (Array.isArray(x) ? [x[0], x[1], x[3]] : x));
        assert.deepEqual(rolled(r.current.out), rolled(r.none.out), JSON.stringify(profile));
        assert.ok(new Set(r.current.out.slice(0, 6).map(x => x[2])).size > 1, 'and still rolls with the extension');
        assert.ok(r.current.hits >= 10, `the coloured and the plain message are served five times each: ${r.current.hits}`);
    }
});

test('④ paragraph cache: a block converted by a conversion of its own, one that splits differently late in the reply, a line of full-width spaces: every update is SillyTavern\'s own', async ({ each }) => {
    const paras = Array.from({ length: 5 }, (_, i) => `Paragraph **${i}** of the reply.`).join('\n\n');
    for (const [mode, text, fallbacks] of [
        ['para', `${paras}\n\n<div markdown="1">\nInner one.\n\nInner two.\n</div>\n\nAfter it.\n\nEnd.`, 0],
        ['late', `${paras}\n\nThis one [[open]] goes on.\n\nAnd more.\n\nEnd.`, 1],
        ['para', `${paras}\n\none\n\u3000\ntwo\n\nEnd of it.`, 0],
    ]) {
        const r = await each('lateSplits', { mode, text }, both);
        const at = r.current.live.findIndex((x, i) => x !== r.none.live[i]);
        assert.equal(at, -1, `${mode}, update ${at}:\n${r.current.live[at]}\nwant ${r.none.live[at]}`);
        assert.equal(r.current.final, r.none.final);
        assert.ok(r.current.paragraph.hits > 5, JSON.stringify(r.current.paragraph));
        assert.equal(r.current.paragraph.fallbacks, fallbacks, `${mode}: ${JSON.stringify(r.current.paragraph)}`);
    }
});

test('④ compromise: the finished lines come out as with the line being written after them, whatever a script does at their end', async ({ each }) => {
    for (const [findRegex, replaceString, text] of [
        ['/\\s+$/g', '', 'She opens the door.\n\nThe room is dark and quiet'], // trims the end of a message
        ['/<info>([\\s\\S]*?)<\\/info>\\s*/g', '[$1]', 'One.\n<info>HP 3</info>\n\nThe room is dark'], // takes the line breaks along
        ['/\\n/g', '<br>', 'one\ntwo\nthree'], // line-local or not, a line break is gone
        ['/^.*door.*$/gm', '<b>$&</b>', 'The door\nis open'],
        ['/[^\\x00-\\x7f]/g', '', 'caf\u00e9\nau lait'], // strips the mark at the end of the lines too
    ]) {
        const r = (await each('finishedLines', { findRegex, replaceString, text }, current)).current;
        assert.equal(r.last, r.final.slice(0, -1), findRegex);
    }
    // one that takes any line for its own leaves nothing of itself before the line being written
    for (const [findRegex, replaceString, last] of [['/(.+)(\\n|$)/g', '<i>$1</i>$2', '<i>one</i>\n<i>two</i>\nthre'], ['/(.+)\\n?/g', '[$1]', '[one][two]thre'], ['/([\\s\\S]+)/', '<b>$1</b>', '<b>one\ntwo\n</b>thre']]) {
        const r = (await each('finishedLines', { findRegex, replaceString, text: 'one\ntwo\nthree' }, current)).current;
        assert.equal(r.last, last, findRegex);
    }
});

test('a streamed reply\'s updates: the ones ④ rests stay out of the pipeline\'s shares, and what they cost on screen has a line of its own', async ({ each }) => {
    const r = (await each('streamedFigures', null, current)).current;
    assert.equal(r.none, null);
    assert.equal(r.passes, 2, 'the first message and the reply\'s final render');
    assert.ok(r.regexPct > 50, `regex is most of a full render here: ${r.regexPct}%`);
    assert.equal(r.streamed.updates, 59);
    assert.ok(r.streamed.ms > 0 && r.streamed.maxMs <= r.streamed.ms && r.streamed.share > 0 && r.streamed.share <= 1, JSON.stringify(r.streamed));
    assert.match(r.line, /^Last reply on screen: formatted 59 times while it streamed, [\d.]+ ms each \([\d.]+ ms at most\), \d+% of the time it took/);
    assert.match(r.line, /% of the time it took\. A lower "Streaming FPS" \(User Settings\) means fewer updates$/, 'nothing but formatting happened: advice');
    assert.equal(r.summary, true);
    assert.equal(r.kept, 59, 'a quiet request does not replace it');
});

test('lint: a repeated choice between characters can be saved as the class ⑩ runs; not where the pattern holds a macro', async ({ each }) => {
    const r = (await each('saveClass', null, current)).current;
    assert.deepEqual(r.before, [['Block', 'Save the class'], ['With a macro', null]].slice(0, r.before.length));
    assert.equal(r.before.length, 1);
    assert.equal(r.popup, true, 'the change is shown first');
    assert.deepEqual(r.saved, ['/<a>([\\s\\S])*<\\/a>/g', '/{{user}}(.|\\n)*x/g', '/<b>[\\s\\S]*?<\\/b>/g']);
    assert.deepEqual(r.after, []);
});

test('lint "missing g": not for a pattern that marks the one place to insert at', async ({ each }) => {
    assert.deepEqual((await each('lintPlaces', null, current)).current, ['Digit']);
});

test('order conflicts: on a long text too, a block the earlier script took as a whole is none; tags it took out are', async ({ each }) => {
    const r = (await each('conflictLong', null, current)).current;
    assert.deepEqual(r, { card: [], mention: [], real: [['Leftover tags > Window', false]] });
});

test('order conflicts: between a script for the saved text and a display script, swapping is not the advice', async ({ each }) => {
    const r = await each('conflictSaved', null, current);
    assert.deepEqual(r.current.conflicts, [{ earlier: 'Strip asterisks', later: 'Italic', count: 3, saved: true }, { earlier: 'Strip asterisks', later: 'No bold', count: 3, saved: true }]);
    assert.equal(r.current.advice, 'Strip asterisks takes what Italic looks for out of the message as it is saved (3 times), so swapping them alone changes nothing. Tick the box that Italic has ("Alter Chat Display" or "Alter Outgoing Prompt") for Strip asterisks too and list it below Italic, or merge them. New messages are then saved with that text, and the model gets it unless "Alter Outgoing Prompt" is ticked.');
    assert.equal(r.current.report, true);
});

test('⑪ watches the runs of a marked pattern, of one with many repeats that can share a text, and on a long text of one with a few', async ({ each }) => {
    const r = (await each('watchedRuns', null, current)).current;
    assert.deepEqual(r, [['Four', 'Many', 'Marked'], ['Four', 'Many', 'Marked'], ['Three', 'Four', 'Many', 'Marked']]);
});

test('scripts whose find patterns hold a changing macro: a row each, with a stopwatch; ↻ is on them alone, not on the scripts beside them', async ({ each }) => {
    const r = await each('changingRows', null, both);
    assert.deepEqual(r.current.out, r.none.out);
    assert.deepEqual(r.current.rows, [['Bold', 6, 6, 0], ['Never', 0, 0, 0], ['place', 6, 6, 6], ['rival', 6, 6, 6]]);
    assert.equal(r.current.unstored, 6);
    assert.deepEqual(r.current.stopwatches, [true, true, true, true]);
    assert.match(r.current.said, /^⑤ and ⑨ stored nothing for 6 renders, .* is used by (?:place \({{getvar::place}}\), rival \({{getvar::rival}}\)|rival \({{getvar::rival}}\), place \({{getvar::place}}\))\.$/); // both kept 6 out: the one that cost more is first
});

test('a script ⑪ keeps off stays in the table when it is turned off there, and can be turned on again', async ({ each }) => {
    assert.deepEqual((await each('frozenRow', null, current)).current, ['off', 'on', true, null, false], 'on again, it is a script without a run');
});

test('⑪ after the update: a script 0.13.0 noted runs again where ⑩ takes its risk away by now, any other stays off', async ({ each }) => {
    assert.deepEqual((await each('olderNotes', null, current)).current, { shown: ['W', 'one', '<n>'], forgotten: ['<w>'] });
});

test('a script ⑪ keeps off runs again once it is turned on in the panel or with /regexperf on', async ({ each }) => {
    assert.deepEqual((await each('frozenOn', null, current)).current, [false, true, false, 'Turned on: Words', true, 'Already on: Words', true]);
});

test('a find pattern with a macro that is not evaluated ahead of its run is still checked, by its shape', async ({ each }) => {
    const r = (await each('unreadPatterns', null, current)).current;
    assert.match(r.toast, /^Scripts of Dora: exponential backtracking risk: Card dice\./);
    assert.deepEqual(r.slow, ['Card dice', 'Own']);
    assert.deepEqual(r.variables, {});
});

test('④ without the MessageFormatter hooks rests the streamed message in every form SillyTavern formats it in', async ({ each }) => {
    const r = (await each('streamedForms', null, { ...current, hooks: false })).current;
    assert.deepEqual(r, { text: 'Sure: **a** new day', withoutPrefix: '**a** new day', reasoning: '**think** new', other: '<b>another</b> NEW one' });
});

test('"Last reply on screen" claims no share of the time for a reply that came in one piece, and counts no render of a measurement, which ends when a swipe streams', async ({ each }) => {
    const r = (await each('fewUpdates', null, current)).current;
    assert.match(r.one, /^Last reply on screen: formatted 1 times while it streamed, [\d.]+ ms each \([\d.]+ ms at most\)$/);
    assert.equal(r.measured, 'The chat changed during the measurement: nothing was kept.');
    assert.equal(r.updates, 6);
});

test('the check of a card\'s scripts tells each risky script once, whatever is turned on or off meanwhile', async ({ each }) => {
    assert.deepEqual((await each('toldOnce', null, current)).current, [['Words'], [], [], ['More']]);
});

test('a script whose pattern holds a chat variable: going back and forth between chats that set it and chats that do not raises no internal error', async ({ each }) => {
    const r = await each('variableChats', null, both);
    assert.deepEqual(r.current.out, r.none.out);
    assert.equal(r.current.faults, 0);
});

test('⑨ ⑤ a replacement whose groups complete a macro is evaluated at every render, also beside a script that can have the same pattern; one that completes none is stored', async ({ each }) => {
    for (const beside of ['none', 'changing', 'shared', 'card']) {
        const r = await each('completedMacros', beside, both);
        assert.deepEqual(r.current.out, r.none.out, beside);
        assert.ok(r.none.out[0].includes('HP 5') && r.none.out[2].includes('HP 4'), JSON.stringify(r.none.out));
        assert.deepEqual(r.current.served, [0, 1], `${beside}: the message with the macro, the one without`);
    }
});

test('③ ⑥ a card\'s script that is not allowed, whose pattern is nothing but a changing macro, takes no cache from the user\'s own scripts', async ({ each }) => {
    const r = (await each('besideUnallowed', null, current)).current;
    assert.deepEqual(r, { hits: 5, fast: 5 });
});

test('{{newline}} is no macro that changes: ③ ⑥ ⑨ keep what a script with it makes, and no ↻ mark names it', async ({ each }) => {
    const r = await each('newlineMacro', null, both);
    assert.deepEqual(r.current.out, r.none.out);
    assert.equal(r.none.out[0], 'User: <b>one</b>\nend');
    assert.deepEqual(r.current.kept, { hits: 1, fast: true, html: 8, marked: false });
});

test('④ paragraph cache: a reply whose every update finishes a paragraph is converted once per update, as by SillyTavern alone; full-width indentation does not turn the cache off', async ({ each }) => {
    const r = await each('fastReply', null, both);
    assert.deepEqual(r.current.out, r.none.out);
    for (const [k, what] of ['converted', 'sanitized'].entries()) assert.ok(r.current.talk[k] <= r.none.talk[k] * 1.15, `${what}: ${r.current.talk[k]} characters, ${r.none.talk[k]} without the extension`);
    assert.equal(r.current.paragraph.fallbacks, 0);
    assert.ok(r.current.paragraph.hits >= 6, JSON.stringify(r.current.paragraph));
});

test('a row shared by scripts with one find pattern goes on counting when one of them comes or goes, and starts afresh when either is edited', async ({ each }) => {
    assert.deepEqual((await each('sharedRow', null, current)).current, [4, 8, 12, 4]);
});

test('"Measure on this chat" does not freeze on a pattern ② keeps from a long run of blanks', async ({ each }) => {
    const r = (await each('measureBlanks', null, current)).current;
    assert.equal(r.measured, true);
    assert.ok(r.ms < 3000, `${Math.round(r.ms)} ms`);
});

test('a script turned off in the table loses its cost chip and its place in the summary at once; ⑨ counts a message with reasoning once', async ({ each }) => {
    const r = (await each('afterTurningOff', null, current)).current;
    assert.deepEqual(r, { before: [true, true], after: [false, false], report: false, messages: 2 });
});

// ---- 0.14.0 ----

test('a display script that adds a lot of text to a message is marked +9k, with its chip, a line in the summary and the reports; prompts, streamed updates and removals do not count', async ({ each }) => {
    const r = (await each('addedText', null, current)).current;
    assert.equal(r.rows.Card, r.card - '[card]'.length, 'on average, for the two messages it changed');
    assert.equal(r.rows.Prompt, 0);
    assert.ok(r.rows.Small > 0 && r.rows.Small < 10 && r.rows.Cut < -4000, JSON.stringify(r.rows));
    assert.deepEqual(r.marks, { Card: ['+9k'], Small: [], Cut: [], Prompt: [] });
    assert.match(r.chip, /\+9k/);
    assert.match(r.line, /^Scripts that add a lot of text to a message: Card \(\+\d{4} chars\)\. /);
    assert.match(r.text, /^Scripts that add a lot of text to a message: Card \(\+\d{4} chars\)\. /m);
    const [card] = reportRows(r.text).filter(row => row.Script === 'Card');
    assert.equal(Number(card['Added chars']), r.rows.Card);
    assert.match(card.Warnings, /adds \d{4} characters a message/);
});

test('what a script adds is known after a measurement in a chat served from ⑤, whose runs it does not count', async ({ each }) => {
    const r = (await each('addedOnceMeasured', null, current)).current;
    assert.deepEqual(r.before, { runs: 0, bypassed: 2, added: false });
    assert.deepEqual(r.after, { runs: 0, bypassed: 2, added: true });
});

for (const hooks of [true, false]) {
    test(`"Measure on this chat" and the stopwatch count the macros of a find pattern as the script's cost${hooks ? '' : ' (SillyTavern below 1.19)'}`, async ({ each }) => {
        const r = (await each('measureMacros', null, { ...current, hooks })).current;
        assert.ok(r.off >= 80, `40 evaluations of 2 ms with the scripts: ${JSON.stringify(r)}`);
        assert.ok(r.bare < r.off / 2, `none without them: ${JSON.stringify(r)}`);
        if (hooks) assert.ok(r.regex[0] >= 80 && r.regex[1] < 20, JSON.stringify(r));
        assert.ok(r.row <= -30, `half of them without one: ${JSON.stringify(r)}`);
    });
}

test('"Measure on this chat" tells what the display scripts cost in all: a render without them, the regex stage apart from the text they add', async ({ each }) => {
    const r = (await each('measureBare', null, current)).current;
    assert.ok(r.bare < r.off / 2, `${r.bare} of ${r.off} ms`);
    assert.ok(r.stages.bare.markdown < r.stages.off.markdown / 2, JSON.stringify(r.stages));
    assert.ok(r.verdict.some(l => /^Without any display script this chat renders in [\d.]+ ms: of the [\d.]+ ms they cost, [\d.]+ ms are the regex stage/.test(l)), JSON.stringify(r.verdict));
    assert.ok(r.verdict.some(l => l.startsWith('What the display scripts add costs more than running them')), JSON.stringify(r.verdict));
    assert.deepEqual(Object.keys(r.slowest[0]), ['i', 'len', 'ms']);
    assert.equal(r.leaked, false, 'the JSON report does not name the chat');
    assert.equal(r.same, true);
});

test('the verdict on the display scripts: said when they cost a frame and a tenth of the render, the advice only when the text they add is the cost', async ({ each }) => {
    const m = (off, bare, regex, props = {}) => ({ messages: 50, off, on: off * 0.6, bare, over16: { off: 0, on: 0 }, stages: { off: { regex: regex + 5, markdown: (off - regex) * 0.7, sanitize: (off - regex) * 0.3, hook: 0 }, bare: { regex: 5, markdown: bare * 0.7, sanitize: bare * 0.3, hook: 0 } }, ...props });
    const r = (await each('verdictLines', {
        template: m(500, 100, 20),
        pattern: m(500, 100, 390),
        cheap: m(500, 480, 15),
        small: m(20, 8, 2),
        noHooks: { ...m(500, 100, 20), stages: null },
        older: { ...m(500, 100, 20), bare: undefined }, // a result without that render
        shorter: m(250, 190, 130), // they take text out: less markdown than without them
    }, current)).current;
    const cost = (lines) => lines.find(l => l.startsWith('Without any display script')) ?? null;
    const advice = (lines) => lines.some(l => l.startsWith('What the display scripts add'));
    assert.equal(cost(r.template), 'Without any display script this chat renders in 100 ms: of the 400 ms they cost, 20.0 ms are the regex stage, the rest markdown and sanitizing of the text they add.');
    assert.match(cost(r.pattern), /390 ms are the regex stage/);
    assert.match(cost(r.noHooks), /they cost 400 ms, with what markdown/);
    assert.deepEqual([cost(r.cheap), cost(r.small), cost(r.older)], [null, null, null]);
    assert.equal(cost(r.shorter), 'Without any display script this chat renders in 190 ms: they cost 60.0 ms, 130 ms for the regex stage less what markdown and the sanitizer save on the text they take out.');
    assert.deepEqual(Object.values(r).map(advice), [true, false, false, false, false, false, false]);
});

test('a click on one of the slowest messages goes there, also after a deletion before it, and says so when it is gone', async ({ each }) => {
    const r = (await each('slowestClick', null, current)).current;
    assert.match(r.links[0], /^#2 \(\d+ chars\) [\d.]+ ms$/);
    assert.deepEqual([r.first.went, r.moved.went, r.gone.went], [['2'], ['1'], []]);
    assert.match(r.first.said[0], /^Scrolled to message #2: it took [\d.]+ ms with the features off\.$/);
    assert.match(r.moved.said[0], /^Scrolled to message #1: /);
    assert.deepEqual(r.gone.said, ['Message #2 has been deleted or changed since the measurement.']);
});

test('the table says where each script is kept and sorts by it; the summary and the reports give the time by source', async ({ each }) => {
    const r = (await each('sources', null, current)).current;
    assert.deepEqual(r.sorted.map(([, source]) => source), ['global', 'global, preset', 'preset', 'scoped']);
    assert.deepEqual(r.data, { 'From preset': ['preset'], 'From card': ['scoped'], 'My own': ['global'], 'Twin G, Twin P': ['global', 'preset'] });
    assert.deepEqual(Object.keys(r.ms), ['preset', 'scoped', 'global'], 'the most time first: 6, 4 and 2 slow macros');
    assert.ok(Math.abs(Object.values(r.ms).reduce((a, b) => a + b, 0) - r.total) < 0.01, JSON.stringify(r));
    assert.match(r.line, /By source: preset \d+%, scoped \d+%, global \d+%\.$/);
    assert.match(r.report, /^By source: preset \d+%, scoped \d+%, global \d+%$/);
    assert.ok(r.csv.some(([name, source]) => name === 'From card' && source === 'scoped'), JSON.stringify(r.csv));
});

test('lint: HTML written into saved messages, not by a script for the display, the prompt or world info, nor with a macro that rolls; the fix ticks "Alter Chat Display" of that script alone', async ({ each }) => {
    const r = (await each('savedHtml', null, current)).current;
    assert.deepEqual(r.before, ['Saved', 'Twin saved, Twin sent']);
    assert.match(r.asked[0], /^Tick "Alter Chat Display" for "Saved"\?/);
    assert.deepEqual(r.ticked, ['Saved', 'Shown', 'Twin saved']);
    assert.deepEqual(r.after, []);
    assert.deepEqual([r.saved, r.shown], ['[a]', '<div class="b">a</div>']);
});

test('the "Display only" question says what becomes of the messages saved so far, and warns where the pattern finds something in its own HTML', async ({ each }) => {
    const r = (await each('savedHtmlQuestion', null, current)).current;
    assert.deepEqual(Object.keys(r), ['Quotes', 'Level', 'Match', 'Stars', 'Risky']);
    for (const text of Object.values(r)) assert.match(text, /Messages saved until now keep it, and the script runs on them once more when they are shown\./);
    assert.deepEqual(Object.keys(r).filter(name => r[name].endsWith('Its pattern finds something in its own HTML, so those messages will look broken.')), ['Quotes', 'Level', 'Match']);
});

for (const how of ['html', 'saved', 'text']) {
    test(`⑤ ⑨ a rename or an edited persona makes only those messages again whose result holds a name (${how})`, async ({ each }) => {
        const r = await each('namesInResults', how, both);
        assert.deepEqual(r.current.map(([name, out]) => [name, out]), r.none.map(([name, out]) => [name, out]));
        assert.deepEqual(r.none[2][1].slice(1), ['<u>Bob</u> <b>here</b>', 'a <b>Bob</b> b', 'code {{user}} outside', 'Bob made', '[Ann and ]'], 'the harness follows the name');
        // the first and the fourth hold no name; a macro completed by a group (the fifth) is never kept
        assert.deepEqual(r.current.map(([name, , served]) => [name, served]), [['first', 0], ['again', 5], ['user renamed', 2], ['persona edited', 2], ['character renamed', 2]]);
    });
}

test('⑤ ⑨ a pattern that does not compile with one user name is no reason to keep a message once it does with another', async ({ each }) => {
    const r = await each('nameThatCompiles', null, both);
    assert.deepEqual(r.none, ['a <Ann> b', 'a <Ann> b', 'a [me] b', 'a [me] b', 'a <Ann> b']);
    assert.deepEqual(r.current, r.none);
});

// Each of the first list takes seconds on a reply with one line of 3000 blanks (the fourth on [[a|a][[a|a]...), without a mark.
const SHARE_BLANKS = ['/(.*?)\\s*<br>/g', '/(.*?)\\s*\\|/g', '/([^\\n]*)\\s*(?:<\\/status>)/g', '/\\[\\[(.+?)(?:\\|(.+?))?\\]\\]/g', '/(.+?)\\s{2,}(\\S)/g', '/(?:Age:\\s*(.*?)\\s+\\n)?/g'];
const SHARE_NOTHING = ['/"(.+?)"/g', '/\\*\\*(.+?)\\*\\*/g', '/<status>([\\s\\S]*?)<\\/status>/g', '/\\s+$/g', '/Age:\\s*(\\w+)/g'];

test('⑪ watches patterns whose repeats go over the same text again for each start, or each length of one before, on a long text; not those with one repeat', async ({ each }) => {
    const [short, long] = (await each('watchedShapes', [...SHARE_BLANKS, ...SHARE_NOTHING], current)).current;
    assert.deepEqual(short, []);
    assert.deepEqual(long, SHARE_BLANKS);
});

test('the stress test names lists and label loops that freeze on a form left empty', async ({ each }) => {
    const labels = ['Name', 'Age', 'Gender', 'Occupation', 'Location', 'Weather', 'Mood', 'Affection', 'Outfit', 'Thoughts', 'Health', 'Mana', 'Level', 'Gold', 'Goal', 'Time', 'Date', 'Relationship', 'Status', 'Secret', 'Inventory', 'Injuries'];
    const names = ['/<choices>\\s*(?:-\\s*(.+)\\n)+<\\/choices>/g', '/<status>\\s*(?:\\[(\\w+)\\]\\s*(.+)\\n)+<\\/status>/g', `/<info>\\s*(?:(?:${labels.join('|')})\\s*[:：]\\s*[^\\n]*\\n\\s*)+<\\/info>/g`];
    assert.deepEqual((await each('stressNames', [...names, ...SHARE_NOTHING], current)).current, names);
});

test('the stress test names a pattern that freezes on blanks its fixed text does not follow, or on a text that ends in them', async ({ each }) => {
    const names = [SHARE_BLANKS[0], SHARE_BLANKS[2], SHARE_BLANKS[4]];
    assert.deepEqual((await each('stressNames', [...names, ...SHARE_NOTHING], current)).current, names);
});

test('another extension that runs an edited copy of a script, or takes its RegExp for a replacement of its own, gets that, not what ③ and ⑥ keep of the script', async ({ each }) => {
    const r = await each('callers', null, both);
    assert.deepEqual(r.current.out, r.none.out);
    assert.ok(r.none.out.includes('A <i>bracket</i> and <i>two</i>, @name, moon, Color {x} zzz.'), JSON.stringify(r.none.out));
    assert.equal(r.current.foreign, 0, 'no copy was served');
    assert.equal(r.current.own, true, 'the lists\' own runs are');
    assert.deepEqual([r.current.saved, r.current.copied], [false, false], 'what notes the turn is in no saved file and no copy');
});

test('another extension that goes through the script lists itself, or a macro that runs a copy inside a render, gets what the copy makes', async ({ each }) => {
    const r = await each('ownLoops', null, both);
    assert.deepEqual(r.current, r.none);
    assert.ok(r.none.includes('A ([bracket]) of (Char)'), JSON.stringify(r.none));
    assert.ok(r.none.at(-1).includes('one {bracket} of one <b>bracket</b>'), JSON.stringify(r.none));
});

test('SillyTavern 1.15 to 1.17: a chat printed right after a reply is not said to have rendered as long as the reply streamed', async ({ each }) => {
    const ms = (await each('printAfterReply', null, { ...current, hooks: false })).current;
    assert.ok(ms < 200, `${ms} ms`);
});

for (const [name, profile] of [['defaults', {}], ['⑥ off', { fastPath: false }], ['⑥ and ⑨ off', { fastPath: false, htmlMemo: false }]]) {
    test(`a marker completed by two groups with its letters between them follows a rename (${name})`, async ({ each }) => {
        const r = await each('betweenGroups', profile, both);
        assert.deepEqual(r.none, ['Cat waves', 'Catfan too', 'Cat waves', 'Catfan too', 'Dog waves', 'Dogfan too', 'Dog waves', 'Dogfan too']);
        assert.deepEqual(r.current, r.none);
    });
}

test('⑥ a name that begins with a digit or holds a $ is text after a group reference, with trim strings too', async ({ each }) => {
    const r = await each('digitNames', null, both);
    assert.deepEqual(r.current.out, r.none.out);
    assert.match(r.none.out[0], /^oxo9S oo9S /, 'the harness trims the x of the second');
    assert.deepEqual([r.current.fast, r.current.disagreed], [12, 0], 'every script takes the fast path, none was turned back');
});

test('④ without the hooks tells each script\'s run: display scripts rest, a prompt built meanwhile gets its scripts, and the final render is not made twice', async ({ each }) => {
    const r = await each('twinsWithoutHooks', null, { ...both, hooks: false });
    assert.deepEqual(r.current.live, ['<plan>p</plan>', '<plan>p</plan>**a** ~b~'], 'the text as it comes');
    assert.equal(r.none.sent, '-**a** (b)');
    assert.equal(r.current.sent, r.none.sent);
    assert.equal(r.current.final, r.none.final);
    assert.equal(r.current.again, 0);
});

test('④ another chat opened while a reply streams: its message with the reply\'s number is formatted, stored nowhere, and left alone at the end', async ({ each }) => {
    const r = await each('otherChatMeanwhile', null, both);
    assert.deepEqual(r.current.printed, r.none.printed);
    assert.deepEqual(r.current.written, r.none.written);
    assert.equal(r.current.again, 0);
    assert.equal(r.current.rows, 2, 'the two other messages');
});

test('④ a message deleted before the streamed one: the reply that broke off is formatted under the number it has now', async ({ each }) => {
    const r = (await each('deletedMeanwhile', null, current)).current;
    assert.deepEqual(r, { again: 1, made: [[1, '<b>half</b> of it']] });
});

test('④ the end of another request does not end the reply that streams; its own end is noticed without an event', async ({ each }) => {
    const r = (await each('endOfAnother', null, current)).current;
    assert.deepEqual(r, { live: ['**a**', '**a** b', '**a** b **c**'], stored: 0, again: 1, after: '<b>a</b> b <b>c</b>', counted: 0 });
});

test('④ the extra render of a reply that broke off shows the text that streamed, not a translation of what it was; also where SillyTavern announces no end', async ({ each }) => {
    const r = (await each('brokenContinue', null, current)).current;
    assert.deepEqual(r, { continued: [[1, '<b>half</b> and more']], hidden: [[2, '<b>cut</b>']], kept: '**la mitad**' });
});

test('the last reply\'s figures are not an impersonation\'s', async ({ each }) => {
    const r = (await each('impersonation', null, current)).current;
    assert.equal(r.before[1], 3);
    assert.deepEqual(r.after, r.before);
});

test('④ a script that hides a block goes on while a reply streams: the block is gone as soon as it is closed, or at once where the pattern ends with the text; one that formats, or strips single characters, rests', async ({ each }) => {
    const r = await each('hiddenBlock', null, both);
    assert.deepEqual(r.none.live, ['<plan>she le', 'Then', 'Then she le', '<i>x</i>', 'Now']);
    assert.deepEqual(r.current.live, ['<plan>she le', '**Then**', '**Then** *she* le', '<x>x</x>', 'Now']);
    assert.equal(r.current.final, r.none.final);
    assert.equal(r.current.compromise, r.none.compromise);
});

test('⑤ the saved results of all chats can be cleared, after a question that says how many, also while ⑤ is off', async ({ open }) => {
    const p = await open('current');
    await p.run('storeAndLeave');
    assert.deepEqual(await p.run('clearAll', { store: 5 }), { asked: 26, left: 0, toast: 'Removed 26 persistent cache entries.', memory: 0 });
    await p.run('storeAndLeave');
    assert.equal(await p.run('rowsOf', 'left-behind'), 20);
    await p.close();
    const off = await open('current', { settings: { schema: 3, persist: false } });
    try {
        assert.deepEqual(await off.run('clearAll', { store: 0 }), { asked: 21, left: 0, toast: 'Removed 21 persistent cache entries.', memory: 0 });
        assert.equal((await off.run('clearAll', { store: 0 })).toast, 'There are no saved results.');
        const other = await open('current'); // stores rows this page has not counted
        await other.run('storeAndLeave');
        assert.equal(await other.run('rowsOf', 'left-behind'), 20);
        assert.equal((await off.run('clearAll', { store: 0 })).toast, 'Removed 21 persistent cache entries.');
        await other.close();
    } finally { await off.close(); }
});

test('④ paragraph cache: a reply in a wrapper tag of the preset\'s has its finished paragraphs reused too', async ({ each }) => {
    const text = '<content>\n' + ['The **rain** goes on.', 'She waits by the `door.', '*He* nods.', 'And then?'].join('\n\n') + '\n</content>';
    const r = await each('lateSplits', { mode: 'para', text }, both);
    assert.deepEqual([r.current.live, r.current.final], [r.none.live, r.none.final]);
    assert.ok(r.current.paragraph.hits >= 8 && !r.current.paragraph.fallbacks, JSON.stringify(r.current.paragraph));
});

test('"Last reply\'s prompt and save" goes on after an extension\'s request in the middle of the preparation, up to the reply', async ({ each }) => {
    assert.deepEqual((await each('preparedAfterQuiet', null, current)).current, { sent: 6, after: 6, beside: 3 });
});

test('③ with ④ off keeps one state of a streamed text, whatever SillyTavern closes it with, of its reasoning, and of each of several answers', async ({ each }) => {
    const r = (await each('statesKept', null, current)).current;
    assert.ok(r.shown <= 2, `${r.shown} of the reply and its reasoning`);
    assert.ok(r.saved <= 9, `${r.saved} of nine answers`);
});

test('⑨ ⑤ a rename reaches what a markdown rule of another extension made of the name', async ({ each }) => {
    const r = await each('nameInMarkdown', null, both);
    assert.deepEqual(r.none, ['<b>a</b> Ann', '<b>a</b> Ann', '<b>a</b> Bea', '<b>a</b> Ann']);
    assert.deepEqual(r.current, r.none);
});

test('④ paragraph cache: a heading that comes again after the finished part costs one conversion an update, until the next boundary', async ({ each }) => {
    const r = await each('headingAgain', null, both);
    assert.deepEqual(r.current.out, r.none.out);
    assert.match(r.none.out[1], /id="Mood-1"/);
    assert.deepEqual(r.current.each.slice(2, 4), [1, 1], JSON.stringify(r.current.each));
    assert.ok(r.current.hits > 0, 'the cache goes on after the boundary');
});

for (const profile of [null, { streamingThrottle: true, streamingThrottleMs: 0 }]) {
    test(`④ a text another extension's hook formats after the scripts gets them all, also while a reply streams (${profile ? 'compromise' : 'defaults'})`, async ({ each }) => {
        assert.deepEqual((await each('noteWhileStreaming', profile, current)).current, ['a <b>note</b>']);
    });
}

test('⑤ counts right while messages are stored again as the oldest rows are dropped', async ({ each }) => {
    const [said, there, droppings] = (await each('storedWhileDropping', null, current)).current;
    assert.ok(droppings >= 4, `${droppings}`);
    assert.deepEqual(said, there);
    assert.ok(there[1] <= 1048576, `${there[1]} bytes`);
});

test('⑤ counts right for a chat opened as its own rows are being dropped', async ({ each }) => {
    const r = (await each('openedWhileDropping', null, current)).current;
    assert.ok(r.opened);
    assert.deepEqual(r.said, r.there);
    assert.ok(r.there[1] <= 1048576 && r.own > 0, JSON.stringify(r));
});

test('⑤ writes what is pending when the page is left at once', async ({ open }) => {
    const p = await open('current');
    try {
        await p.run('storeAndLeave');
        await p.page.reload();
        await p.page.waitForFunction('window.__ready === true');
        assert.equal(await p.run('rowsOf', 'left-behind'), 20);
        await p.run('leaveBusy');
        await p.page.reload();
        await p.page.waitForFunction('window.__ready === true');
        assert.equal(await p.run('rowsOf', 'left-busy'), 20, 'also behind a job that does not end');
    } finally { await p.close(); }
});

test('⑤ counts the rows another tab stored, half a minute later at most', async ({ open }) => {
    const [one, two] = [await open('current'), await open('current')];
    try {
        await one.run('storeSome', { chatId: 'tab one', n: 5 });
        await two.run('storeSome', { chatId: 'tab two', n: 30 });
        assert.deepEqual(await one.run('storeSome', { chatId: 'tab one again', n: 3, later: 40000 }), [38, 38]);
    } finally {
        await one.close();
        await two.close();
    }
});

test('⑤ turned off: a chat SillyTavern deletes still takes its stored results along', async ({ open }) => {
    const p = await open('current');
    await p.run('storeAndLeave');
    assert.equal(await p.run('rowsOf', 'left-behind'), 20);
    await p.close();
    const off = await open('current', { settings: { schema: 3, persist: false } });
    try {
        assert.deepEqual(await off.run('deletedWhileOff', 'left-behind'), { left: 0, on: false });
    } finally { await off.close(); }
});

test('⑤ a long group chat is waited for after a page load, when ⑨ has nothing of it yet, and its first print served', async ({ open }) => {
    const p = await open('current');
    try {
        await p.run('longGroup', 'all');
        await p.page.reload();
        await p.page.waitForFunction('window.__ready === true');
        assert.deepEqual(await p.run('longGroup'), { loaded: true, served: 100 });
    } finally { await p.close(); }
});

test('⑤ ⑨ a persona whose description gains or loses a macro that changes leaves the results without a name in use', async ({ each }) => {
    assert.deepEqual((await each('personaGainsMacro', null, current)).current, [0, 5, 5, 5]);
});

test('⑤ the opening of a chat does not wait for a group\'s thousand rows a second time, and for a database that does not answer only once', async ({ each }) => {
    const r = (await each('waitsForRows', null, current)).current;
    assert.equal(r.loaded, false, 'printed before they were all read');
    assert.equal(r.read, 1100);
    assert.ok(r.first > 450 && r.later < 250, `waited ${Math.round(r.first)} ms for the first chat, ${Math.round(r.later)} ms at most for the others`);
    assert.equal(r.stored, 1, 'what was made meanwhile is stored once it answers');
});

test('① counts every run over 50 ms, sampled or not, and each for itself', async ({ each }) => {
    const r = (await each('slowUnsampled', null, current)).current;
    assert.equal(r.spikes, 8);
    assert.ok(Math.abs(r.max - 70) < 0.01 && r.marks.includes('⚡'), JSON.stringify(r));
    assert.ok(Math.abs(r.total - (8 * 70 + 1100 * 0.1)) < 5, `eight runs of 70 ms and 1100 of 0.1 ms: ${r.total}`);
    assert.ok(Math.abs(r.runs - 1108) <= 16, `${r.runs} runs`);
});

test('the slowest script turned off: the summary, the highlight and the chips are about the scripts still in use', async ({ each }) => {
    const r = (await each('nextSlowest', null, current)).current;
    assert.deepEqual(r.before, { line: 'Slowest: Slow, 75% of the time of the scripts in use.', hot: ['Slow'], chip: '90.0 ms · 23%' });
    assert.deepEqual(r.after, { line: 'Slowest: Next, 90% of the time of the scripts in use.', hot: ['Next'], chip: '90.0 ms · 90%' });
});

test('⑦ turned off, or its limit raised, prints the chat again when it had left a message raw, and only then', async ({ each }) => {
    assert.deepEqual((await each('fuseOff', null, current)).current, { none: 0, shown: ['(one) xxxxx', '[item: two]'], printed: 1, raised: 1 });
});

test('the panel says when SillyTavern\'s Regex extension is off, what ① off leaves out, and whose a pattern is that is no script; a name can be a number', async ({ each }) => {
    const r = (await each('plainWords', null, current)).current;
    assert.match(r.regexOff[0], /SillyTavern's Regex extension is turned off: no script runs\./);
    assert.ok(!r.regexOff[0].includes('No runs measured yet'));
    assert.deepEqual(r.regexOff.slice(1), ['⚠ Regex extension off', 'SillyTavern\'s Regex extension is turned off: no script runs.']);
    assert.deepEqual(r.regexOn, [false, '']);
    assert.match(r.untimed, /① is off: runs are neither counted nor timed\./);
    assert.match(r.untimed, /\d+ runs were skipped \([^)]*\)\./);
    assert.ok(!/Regex ran|once some runs/.test(r.untimed), r.untimed);
    assert.match(r.untimedReport, /^① is off: runs are neither counted nor timed\.$/m);
    assert.deepEqual(r.foreign, ['/ext\\w+/g (none of SillyTavern\'s scripts: another extension ran it)', false]);
    assert.deepEqual(r.filtered.map(l => l.length), [1, 1, 3]);
    assert.equal(r.sorted.length, 3);
    assert.equal(r.switched, 'Turned off: 42');
});

test('/regexperf off and on reach every script the Regex extension lists; a card\'s scripts that are not allowed count as not active', async ({ each }) => {
    const r = (await each('switchListed', null, current)).current;
    assert.deepEqual(r.said, ['Turned off: Card one', 'Turned on: Card one. Not allowed yet.', 'Already on: Card one. Not allowed yet.', 'Turned off: Empty', 'Turned off: Twin', '"nothing" is not in the Regex extension\'s list.']);
    assert.equal(r.counts, '(global 0/2, preset 0/0, scoped 0/3)');
    assert.deepEqual(r.off, [false, false, false, true, true], 'of the twins, the one in use');
});

test('a script asked for, but not run as its text was gone, leaves nothing behind for the next run of its pattern', async ({ each }) => {
    const r = await each('turnWithoutRun', null, both);
    assert.deepEqual(r.none.out, ['a x b', '', 'a draft b']);
    assert.deepEqual(r.current.out, r.none.out);
    assert.ok(r.current.macroMs < 20, `${r.current.macroMs} ms of macros`);
});

test('the time saved says "or more" where a run that finds nothing takes the engine long and none was timed', async ({ each }) => {
    assert.deepEqual((await each('savedOrMore', '/<x>.*?<\\/x>/g', current)).current, ['6 runs were skipped (prefilter 6, cache 0, streaming 0, HTML cache 0, saved results 0), saving about N ms.', 'saved: ≈N ms']);
    assert.deepEqual((await each('savedOrMore', '/[\\s\\S]*?<\\/x>/', current)).current, ['6 runs were skipped (prefilter 6, cache 0, streaming 0, HTML cache 0, saved results 0), saving N ms or more.', 'saved: N ms or more']);
});

test('③ in a prompt keeps the results of messages that begin alike, and counts a text once however many scripts keep it', async ({ each }) => {
    assert.deepEqual((await each('alikeInPrompt', null, current)).current, [8, 0]);
    const { entries, bytes } = (await each('sharedTexts', null, current)).current;
    assert.equal(entries, 4);
    assert.equal(bytes, 4 * 200 + 2 * 2 * 10004, 'the text, and the changed one');
});

test('order conflicts: the look at an earlier script ends where ⑩ ends its run, on a long text too', async ({ each }) => {
    const r = (await each('longAfterMatch', null, current)).current;
    assert.equal(r.conflicts, 0);
    assert.ok(r.slowest < 1500, `${r.slowest} ms`);
});

test('a script ⑧ keeps off is not named as the slowest one to turn off', async ({ each }) => {
    assert.deepEqual((await each('trippedSlowest', null, current)).current, ['Slowest: Next, 90% of the time of the scripts in use.', ['Next']]);
});

test('"Reset stats" leaves the "off" chip on a script the breaker keeps off', async ({ each }) => {
    assert.equal((await each('chipOfTripped', null, current)).current, 'off');
});

test('the advice on "# Msg. to Load" and "Streaming FPS" is given where they are higher than it says', async ({ each }) => {
    const r = (await each('settingsAdvice', [{ chat_truncation: 0, streaming_fps: 30 }, { chat_truncation: 100, streaming_fps: 30 }, { chat_truncation: 200, streaming_fps: 10 }, { chat_truncation: 50, streaming_fps: 15 }], current)).current;
    assert.deepEqual(r.map(l => l && [l.includes('Msg. to Load'), l.includes('Streaming FPS')]), [[true, true], [false, true], [true, false], null]);
});

const FIELDS = ['Name', 'Age', 'Mood', 'Place', 'Weather', 'Outfit', 'Health', 'Money', 'Time', 'Thought'];
test('⑩ a window of ten fields, aligned with blanks and with a line missing, freezes the page no more; its result is SillyTavern\'s own, also in a measurement', async ({ each }) => {
    const find = '/\\[Status\\]' + FIELDS.map(f => `\\n${f}\\s*[:：]?\\s*(.*)`).join('') + '\\n\\[End\\]/g';
    const r = await each('alignedWindow', { find, fields: FIELDS }, both);
    assert.deepEqual(r.current.whole, r.none.whole);
    assert.match(r.none.whole, /^He is late\. Ann, 27, calm/);
    assert.equal(r.current.lacking, r.current.text, 'nothing matches');
    assert.ok(r.current.ms < 200, `${r.current.ms} ms`);
    assert.ok(r.current.boosted > 0 && r.current.measured && r.current.watched, JSON.stringify(r.current)); // line breaks can still go to either \\s* beside the colon
    assert.deepEqual(r.current.stress, { on: [], off: ['Window'] });
});

test('lint: a pattern whose repeats share blanks, with an exponential mark or in seven fields of a window, can be saved as ⑩ runs it', async ({ each }) => {
    const r = (await each('sharedBlanks', null, current)).current;
    assert.deepEqual(r.rows, [['Loop', 'shared-blanks', 'Save that form'], ['Choice', 'slow-choice', 'Save the class'], ['Window of 7', 'shared-blanks', 'Save that form']]);
    assert.equal(r.saved, '/(?:- *((?!(?= ).).*)\\n)+<end>/g');
});

for (const profile of [null, { streamingThrottle: true, streamingThrottleMs: 0 }]) {
    test(`④ rests SillyTavern's own updates only: another extension's view of the reply gets the display scripts, and stays right once it is finished (${profile ? 'compromise' : 'defaults'})`, async ({ each }) => {
        const r = await each('viewOfReply', profile, both);
        assert.equal(r.none.view, 'It <b>rains</b> and <b>pours</b> on.');
        assert.deepEqual([r.current.view, r.current.final], [r.none.view, r.none.final]);
        if (!profile) assert.equal(r.current.live[4], 'It **rains** and **p', 'SillyTavern\'s own is raw meanwhile');
        assert.ok(r.current.kept <= 3 && r.current.rows === 1, JSON.stringify(r.current));
    });
}

for (const hooks of [true, false]) {
    test(`④ another extension's view gets the display scripts also where it shows the very text SillyTavern has just shown (${hooks ? 'hooks' : 'no hooks'})`, async ({ each }) => {
        const [raw, shown] = ['She waves. <q>"**Hi**, <x> you."</q>', 'She waves. <q>"<b>Hi</b>, + you."</q>'];
        const r = await each('viewOfQuote', null, { ...both, hooks });
        assert.deepEqual(r.none, [shown, shown, shown, shown]);
        assert.deepEqual(r.current, [raw, shown, raw, shown]);
    });
}

test('⑤ stores no text of another extension\'s under a message\'s number, and ⑨ keeps the last state of one that grows', async ({ each }) => {
    const r = await each('growingText', null, both);
    assert.deepEqual(r.current.out, r.none.out);
    assert.deepEqual([r.current.kept, r.current.inTurns, r.current.rows], [2, 2, 2], 'its last state and one before it, asked for again; the last ones of two written in turns; the rows are the two messages\'');
});

test('the last reply\'s figures are its own: requests TavernHelper and Guided Generations make beside it or before its preparation neither replace nor lose them', async ({ each }) => {
    assert.deepEqual((await each('requestsBeside', null, current)).current, [5, 5, 7, 7]);
});

test('without the hooks: a script with both boxes ticked is in the reply\'s figures, and an earlier message with the reply\'s text so far keeps its scripts', async ({ each }) => {
    const r = (await each('olderVersions', null, { ...current, hooks: false })).current;
    assert.deepEqual(r, { runs: 4, earlier: '<b>nods</b>', later: '**nods** and', final: '<b>nods</b> and', again: 0 });
});

test('③ ⑥ a name changed between two texts saved in one go is in the second', async ({ each }) => {
    assert.deepEqual((await each('namesInOneGo', null, current)).current, ['hi Cat', 'hi Dog', 'hi Cat']);
});

test('① counts what SillyTavern spends on the macros of find patterns, for the runs that were skipped too, and ranks the scripts by it', async ({ each }) => {
    const r = (await each('macroTime', null, current)).current;
    assert.deepEqual(r.rows, [['Costly', 0, 30], ['Plain', 30, 0]]);
    assert.ok(r.macroMs >= 55 && r.macroMs < 400, `30 evaluations of 2 ms: ${r.macroMs}`);
    assert.equal(r.ms, r.macroMs, 'no run of its own');
    assert.equal(r.plain, 0);
    assert.ok(r.total >= r.macroMs && r.prompt >= r.macroMs && r.slowest === 'Costly', JSON.stringify(r));
    assert.match(r.title, /ms of it went into the macros of the find pattern/);
    assert.match(r.summary, /Regex ran 30 times, [\d.]+ ms in total\. [\d.]+ ms of it went into the macros of find patterns/);
});

test('lint: "Macros in Find Regex" on for a pattern without one, and off for one that looks for {{user}} and never matched; each fix sets the option', async ({ each }) => {
    const r = (await each('macroOption', null, current)).current;
    assert.deepEqual(r.before, [['idle-macros', 'Idle', 'Turn it off'], ['literal-macro', 'Literal', 'Evaluate macros']]);
    assert.equal(r.after, 0);
    assert.deepEqual(r.options, [0, 2, 2, 0]);
    assert.equal(r.out, '[Ann waves], the text does not. ');
    assert.match(r.asked[0].replaceAll('&quot;', '"').replaceAll('&#39;', '\''), /Set "Macros in Find Regex" of "Idle" to "Don't substitute"\?/);
});

test('lint: an escaped parenthesis or a class before a tag is no group an older browser lacks', async ({ each }) => {
    assert.deepEqual((await each('groupsOrNot', null, current)).current, ['Behind', 'Twice']);
});

test('order conflicts: none where the earlier script takes the later one\'s whole block, however it begins, as long as its search was quick', async ({ each }) => {
    assert.deepEqual((await each('wholeBlockTaken', null, current)).current, [['Mood off', 'Mood card', true]]);
});

test('order conflicts: an earlier script that can match nothing is searched over an emoji too', async ({ each }) => {
    const r = await each('emptyAtEmoji', null, both);
    assert.deepEqual(r.current, r.none);
    assert.equal(r.none.length, 10);
});

test('⑩ the extension\'s own searches do not go over many empty lines in every way a window of value lines can', async ({ each }) => {
    const r = await each('valueLines', null, both);
    assert.deepEqual(r.current.out, r.none.out);
    assert.ok(r.current.slowest < 500, `${r.current.slowest} ms`);
});

test('⑩ a pattern is said to be without the risk only where no text is left that takes its form long; the card toast names the others', async ({ each }) => {
    const r = (await each('curedOrNot', null, current)).current;
    assert.deepEqual(r.marks, { Choices: null, Form: '⑩ runs it in an equivalent form that tries fewer ways, but a text can still take it long.', Dashes: '⑩ runs it in an equivalent form without the risk.' });
    assert.deepEqual(r.lint, [['Form', 'Save that form'], ['Dashes', 'Save that form']]);
    assert.match(r.toast, /^Scripts of Carda: exponential backtracking risk: Choices, Form\./);
});

test('order conflicts: one stays named when another script is turned off, and is gone once the two are swapped', async ({ each }) => {
    assert.deepEqual((await each('conflictStays', null, current)).current, [[['Tags out', 'Card']], [['Tags out', 'Card']], []]);
});

test('in a group the scripts of a member\'s card stay in use between its turns, their share, the slowest one and their order conflict included; not in another chat', async ({ each }) => {
    const between = { past: [], switches: ['Bold'], slowest: 'Costly', conflicts: [['Tags out', 'Card']] };
    assert.deepEqual((await each('groupScripts', null, current)).current, [between, between, { past: ['Card', 'Costly', 'Tags out'], switches: ['Bold'], slowest: 'Bold', conflicts: [] }]);
});

test('order conflicts: "possible" where the earlier script takes only the end of what a later one begins with anything', async ({ each }) => {
    assert.deepEqual((await each('tagTakenFirst', null, current)).current, { tag: [['tag', 'Thinking', false]], html: [['html', 'Thinking', false]] });
});

test('the hint after a slow opening names the script whose one run took most of it, else the setting that loads fewer messages', async ({ each }) => {
    assert.match((await each('hintNames', 'one', current)).current, /^Rendering this chat took [\d.]+ s, [\d.]+ s of it one run of the script "Costly": its row in the table \(⚡\) says on what\.$/);
    for (const which of ['all', 'before']) assert.match((await each('hintNames', which, current)).current, /^Rendering this chat took [\d.]+ s\. A lower "# Msg\. to Load"/, which);
});

test('⑪ is told of a slow script\'s runs with ① off too', async ({ each }) => {
    assert.deepEqual((await each('slowWithoutProfiler', null, current)).current, [2, 3]);
});

test('⑪ with two tabs at the same script: a run that ends in one leaves the note of the run that hangs the other; an Undo takes both', async ({ open }) => {
    const [a, b] = [await open('current'), await open('current')];
    try {
        await a.run('freezeNotes', 'watch');
        await b.run('freezeNotes', 'watch');
        await Promise.all([a.run('freezeNotes', 'run'), b.run('freezeNotes', 'run')]);
        assert.equal(await b.run('freezeNotes', 'ended'), 1);
        assert.equal(await b.run('freezeNotes', 'forget'), 0);
    } finally {
        await a.close();
        await b.close();
    }
});

test('the stress test\'s lines leave out a pattern mended since, and all of them once no script is on', async ({ each }) => {
    const r = (await each('mendedPattern', null, current)).current;
    assert.match(r.before, /^Stress test of 2 patterns, .*: 1 took over 500 ms\."Bad": over 500 ms/);
    assert.match(r.mended, /^Stress test of 1 patterns, .*: 0 took over 500 ms\./);
    assert.equal(r.gone, '');
});

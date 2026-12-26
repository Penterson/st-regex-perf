// Shared by tests/needle-fuzz.mjs (Node) and the browser suite (Chrome, the engine SillyTavern runs on):
// hand-checked extractNeedle() cases, and a differential fuzzer of the prefilter's soundness: whenever the
// prefilter says "skip", the regex must have no match in the string.

/** A small seeded generator of numbers from 0 to 1. */
export const mulberry32 = (seed) => {
    let state = seed;
    return () => {
        state = (state + 0x6D2B79F5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

/** [pattern, flags, expected needles (null: no prefilter)] */
export const CASES = [
    ['</status>', '', ['</status>']],
    ['<status>([\\s\\S]*?)<\\/status>', 'g', ['</status>']],
    ['ab+c', '', ['ab']],
    ['\\101BC', '', ['BC']], ['a\\8b', '', ['a8b']], ['a\\c1', '', ['a\\c1']], ['\\kab', '', ['kab']], ['(?<n>x)\\k<n>ab', '', ['ab']], ['(a)\\2b', '', ['a']], // escapes as the engine reads them
    ['ab?c', '', ['a']],
    ['a*', '', null],
    ['', '', null],
    ['(?:abc)', '', ['abc']],
    ['x(?:abc)y', '', ['xabcy']],
    ['x(abc)y', '', ['xabcy']],
    ['x(?<n>abc)y', '', ['xabcy']],
    ['(?:ab\\dcd)ef', '', ['cdef']],
    ['x(?:ab)+y', '', ['xab']],
    ['(abc)+d', '', ['abcd']],
    ['(?:abc)?d', '', ['d']],
    ['(?:abc){0,2}d', '', ['d']],
    ['foo|bar', '', ['foo', 'bar']],
    ['foo|bar|foo', 'g', ['foo', 'bar']],
    ['<thinking>[\\s\\S]*?<\\/thinking>|<think>[\\s\\S]*?<\\/think>', 'gi', ['</thinking>', '</think>']],
    ['foo|', '', null],
    ['foo|\\d+', '', null],
    ['(?:foo|bar)x', '', ['foo', 'bar']],
    ['(?:a|b)cd', '', ['cd']],
    ['(?:a|b)c', '', ['c']],
    ['q(?:foo|bar)?', '', ['q']],
    ['(?i:abc)', '', null],
    ['x(?i:abc)', '', null], // case modifiers: no needle at all (see extractNeedle)
    ['x(?-i:abc)y', 'i', null],
    ['x(?ms-i:abc)', '', null],
    ['x(?s:a.c)y', '', ['x']],
    ['(?=abc)def', '', ['def']],
    ['(?<=abc)def', '', ['def']],
    ['(?!abc)def', '', ['def']],
    ['(a)\\1', '', ['a']],
    ['\\.\\*\\/', '', ['.*/']],
    ['a\\nb', '', ['a\nb']],
    ['a{', '', ['a']],
    ['a{2}b', '', ['ab']],
    ['😀*', 'u', null],
    ['😀+x', 'u', ['😀x']],
    ['a😀?', 'u', ['a']],
    ['\\u0041bc', '', ['bc']],
    ['k*?\\011*', '', null], // legacy octal escape: \011 is one character, the * repeats it
    ['\\12x', '', ['x']],
    ['(a)\\1bc', '', ['bc']],
    ['\\p{L}+abc', 'u', ['abc']],
    ['(\\p{a)|b}', '', ['p', 'b}']], // without u, \p is the letter p and {a) is not a quantifier
    ['\\p{0,2}x', '', ['x']],
    ['\\u{61}', '', ['u']],
    ['\\u{0}x', '', ['x']],
    ['\\x{2}', '', ['x']],
    ['[abc]', 'v', null],
];

/** [pattern, flags, expected terms (every match satisfies all: a one-literal term must occur, one of a longer term)] */
export const TERMS = [
    ['x(?:ab)+y', '', [['xab'], ['aby']]],
    ['ab?c', '', [['a'], ['c']]],
    ['ab+c', '', [['ab'], ['bc']]],
    ['(?:foo|bar)x', '', [['x'], ['foo', 'bar']]],
    ['x(?:a\\db\\dc)y', '', [['xa'], ['cy'], ['b']]],
    ['(abc)+d', '', [['abcd']]],
    ['xfoo(?:foo|bar)', '', [['xfoo']]], // the alternation is implied by the mandatory run
    ['foo|bar', '', [['foo', 'bar']]],
    ['<status>([\\s\\S]*?)<\\/status>', 'g', [['</status>'], ['<status>']]],
    ['(?=abc)def', '', [['def']]],
    ['a*', '', []],
    ['\\d{5}', '', []],
];

/** [pattern, flags, expected reason code for having no needle (null: it has one)] */
export const REASONS = [
    ['abc', '', null],
    ['', '', 'empty'],
    ['\\d+', '', 'class-only'],
    ['[abc].*', 'g', 'class-only'],
    ['a*', '', 'optional'],
    ['(?:abc)?\\d', '', 'optional'],
    ['(?=abc)\\w+', '', 'lookaround'],
    ['(?<!x)\\d', '', 'lookaround'],
    ['foo|\\d+', '', 'branch'],
    ['(?:foo|\\d+)\\s', '', 'branch'],
    ['foo|', '', 'branch'],
    [Array.from({ length: 17 }, (_, k) => 'w' + k).join('|'), '', 'too-many'],
    ['abc', 'v', 'syntax'], // SillyTavern accepts no v flag
    ['x(?i:abc)', '', 'case-modifier'],
    ['(\\p{a)|b}', 'u', 'syntax'],
];

/** [pattern, flags, expected minimum match length in UTF-16 units] */
export const MINLEN = [
    ['\\uD83D\\uDE00?', 'u', 0], // the mark makes the whole code point optional
    ['\\d{5}', '', 5],
    ['<status>([\\s\\S]*?)<\\/status>', 'g', 17],
    ['ab?c', '', 2],
    ['(?:abc){2,}d', '', 7],
    ['(?=abc)def', '', 3],
    ['(?<!x)y\\b', '', 1],
    ['a|bcd', '', 1],
    ['(a)\\1', '', 1],
    ['^$', 'm', 0],
    ['😀x', 'u', 3],
    ['[😀]x', 'u', 2],
    ['\\p{L}x', 'u', 2],
    ['\\p{0,2}x', '', 1],
    ['\\u{61}', '', 61],
    ['\\u{0}', '', 0],
    ['x{,2}', '', 5],
    ['(?s:a.c)', '', 3],
    ['a\\k<n>(?<n>b)', '', 2],
];

/**
 * [replaceString, pattern, flags, expected native template (null: the fast path does not apply)], feature list 1.1:
 * {{match}}/$0 → $&, $n → two-digit $nn when the group exists (else no template: SillyTavern reads the offset or the
 * input there), $<name> kept only with named groups, every other $ escaped.
 */
export const TEMPLATES = [
    ['$1', '(a)', '', '$01'],
    ['$12', '(a)(b)', '', null], // SillyTavern reads group 12, not group 1 and "2"
    ['$3', '(a)(b)', '', null],
    ['{{match}}', 'a', '', '$&'],
    ['{{MATCH}}x', 'a', 'g', '$&x'],
    ['$0', 'a', '', '$&'],
    ['$00', 'a', '', '$&'],
    ['$007', '(a)(b)(c)(d)(e)(f)(g)', '', '$07'],
    ['$$', 'a', '', '$$$$'],
    ['$&', 'a', '', '$$&'],
    ['$', 'a', '', '$$'],
    ['$<', '(a)', '', '$$<'],
    ['a$b', 'a', '', 'a$$b'],
    ['$<n>', '(?<n>a)', '', '$<n>'],
    ['$<zz>', '(?<n>a)', '', '$<zz>'],
    ['$<n>', '(a)', '', ''],
    ['$10', '(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)', '', '$10'],
    ['$10', '(a)', '', null],
    ['$1$2', '(a)(b)?', '', '$01$02'],
    ['<b>$1</b> ${x}', '(\\w+)', 'g', '<b>$01</b> $${x}'],
];

/**
 * [pattern, flags, expected analyzeRedos().severity], feature list 1.5: nested unbounded quantifiers and unbounded
 * alternations with overlapping branches are exponential, adjacent overlapping unbounded atoms polynomial; shapes the
 * old .* heuristic flagged are not risks by themselves.
 */
export const REDOS = [
    ['(x+)+!', '', 'exp'], ['(a|a)+!', '', 'exp'], ['(\\w|\\d)+!', '', 'exp'], ['(\\s*\\n){3,}!', 'g', 'exp'], ['^(\\s*\\w+)*$', '', 'exp'],
    ['(a*)*!', '', 'exp'], ['(?:ab|a)+b', '', null], ['(\\d+)+$', '', 'exp'], ['([a-z]+)*!', '', 'exp'], ['(.+)+x', '', 'exp'],
    ['(?:\\s|\\t)+!', '', 'exp'], ['(?:\\w+\\s?)+!', '', 'exp'], ['(a|ab)+!', '', null], ['(a|ab|b)+!', '', 'exp'], ['x(\\s*\\s*)*y', '', 'exp'], ['(?:a+){2,}!', '', 'exp'],
    ['<(.*)*>', '', 'exp'], ['(x+x+)+y', '', 'exp'], ['(?:a|b+)*!', '', 'exp'], ['((a*))+!', '', 'exp'],
    ['\\s*\\s*!', '', 'poly'], ['.*.*!', '', 'poly'], ['[\\s\\S]*?[\\s\\S]*!', '', 'poly'], ['\\w*\\w*!', '', 'poly'], ['a+a+!', '', 'poly'], ['[ab]*b*c', '', 'poly'],
    ['abc', '', null], ['<status>([\\s\\S]*?)<\\/status>', 'g', null], ['\\*\\*(.+?)\\*\\*', 'g', null], ['^#+ (.*)$', 'gm', null], ['[^<]*!', '', null],
    ['(a|b)+!', '', null], ['\\d+\\s+\\w+', '', null], ['(?:foo|bar)x', '', null], ['a+b+!', '', null], ['[ \\t]+$', 'gm', null], ['(.|\\n)*!', '', null],
    ['\\bOOC:\\s*(.*)$', 'gim', null], ['(?<who>\\w+) waves', 'g', null], ['<br\\s*\\/?>', 'gi', null], ['\\p{L}+-\\d+', 'u', null],
    ['x[\\s\\S]*?\\d{3}', 'g', null], ['(?:ab)+!', '', null], ['[\\s\\S]*!', '', null], ['.*!', '', null], ['(.+?)\\n', '', null],
    ['("|\')(.*?)\\1', '', null], ['\\[(.*?)\\]', 'g', null], ['(?:<summary>)([\\s\\S]*?)(?:<\\/summary>)', 'g', null], ['(?=a+)+b', '', null],
    // . stops at a \r as well, where neither the line break nor $ holds
    ['(?:.+\\n?)+(?:\\n|$)', 'g', 'exp'], ['((?:.+\\n?)+)(?=\\n|$)', 'g', 'exp'], ['(?:.+\\s*)+(?:\\n|$)', 'g', null], ['(?:- .+(?:\\n|$))+', 'g', null],
    // behind a guard of ⑩'s a blank can go one way only, but for the last one of a line where the first repeat goes on over it
    ['(?:- *((?!(?= ).{2}).+)\\n)+<', 'g', null], ['(?:-\\s*((?!(?=\\s).{2}).+)\\n)+<', 'g', 'exp'], ['(?:- *((?!(?= ).).*)\\n)+<', 'g', null],
    // a round cannot end anywhere but at its delimiter: linear, or quadratic over the starting points at most
    ['(?:.*\\n)+END', 'g', null], ['(?:- .*\\n)+END', 'g', null], ['(?:[^\\S\\n]*\\n){3,}!', 'g', null], ['(?:<br\\s*\\/?>\\s*)+$', 'gi', null], ['(?:<[^>]+>\\s*)+$', 'g', null],
    ['(?:\\w+\\s)+END', 'g', null], ['(?:"[^"]*"\\s*)+$', 'g', null], ['(?:\\w+,\\s*)+\\w+!', 'g', null],
    // a loop at the end that needs 4 rounds or more fails by itself where the text has fewer
    ['<status>(?:\\s*.*\\n){12}', 'g', 'exp'], ['(?:.*\\s*\\n){10}', 'g', 'exp'],
    // nothing after the loop that could fail: the first way through is taken, and no other is tried
    ['(x+)+', '', null], ['(a|ab)+', '', null], ['\\s*\\s*', '', null], ['a+a*b?', '', null], ['(\\n\\s*){3,}', 'g', null], ['(?:\\n\\s*)+', 'g', null], ['(\\w+\\s?)+', 'g', null],
    ['(?:\\s|<br>|\\n)+', 'gi', null], ['\\n+\\s*', 'g', null], ['(\\b\\w+\\b)(?:\\s+\\1)+', 'g', null], ['(\\b\\w+\\b)(?:\\s+\\1)+!', 'g', null],
    ['(?:(a+)+b)*', '', 'exp'], ['(?:a+){20,}', '', 'exp'], ['(x+)+(?=y)', '', 'exp'], ['a(?=(x+)+y)', '', 'exp'], ['a(?!(?:\\w+\\s?)+:)', '', 'exp'],
    // up to n rounds, and repeats of no fixed length inside a loop
    ['(a+){1,5}', '', null], ['(a+){1,3}!', '', null], ['(a+){1,5}!', '', 'exp'], ['(?:.*\\n?){1,5}<end>', 'g', 'exp'], ['(\\w+\\s?){1,10}:', 'g', 'exp'], ['(?:\\d{1,3},?)+%', 'g', 'exp'],
    ['(?:- ?.*\\n)+END', 'g', 'exp'], ['(?:\\w+(?:ed)?\\s)+!', 'g', 'exp'], ['(?:(?:c{1,3}b){1,3})+!', '', 'exp'],
    ['(?:\\d{3},)+%', 'g', null], ['(?:ab?)+!', '', null], ['(?:\\w\\s?)+!', '', null], ['(?:.\\n?)+!', '', null], ['(?:\\d{1,3},)+%', 'g', null],
    ['<(\\w+)(?:\\s+[\\w-]+(?:="[^"]*")?)*>', 'g', null],
    // a choice inside a round, read with what follows it: "c" is both a quoted value and a bare one
    ['<(\\w+)(?:\\s+[\\w-]+(?:=(?:"[^"]*"|[^\\s>]+))?)*>', 'g', 'exp'], ['x(?:(?:\\s|\\n)-)+:', '', 'exp'], ['(?:(?:https?|http):\\/\\/\\S+\\s)+!', '', 'exp'],
    ['(?:- (?:\\*\\*|\\*)\\w+\\n)+!', 'g', null], ['(?:(?:foo|bar)-)+!', '', null], ['(?:(?:"[^"]*"|\\d+),)+!', '', null],
    // <b\b is not the start of <br; without the \b it is
    ['(?:<\\/?(?:b|br|i)\\b[^>]*>\\s*)+$', 'gi', null], ['(?:\\b(?:a|an|the)\\b[^.\\n]*\\.)+!', 'g', null], ['(?:<\\/?(?:b|br|i)[^>]*>\\s*)+$', 'gi', 'exp'],
    ['(?:^(?:HP|HP Max)\\b[^\\n]*\\n)+<end>', 'gm', 'exp'],
    // a backreference ends a run only where its group always has text, and none of the run's own characters
    ['^(["\'*]?)(?:\\w+\\1\\s?)+:', 'm', 'exp'], ['@(\\*{0,2})(?:\\w+\\s?\\1)+:', '', 'exp'], ['(["“*])(?:.*?\\1)+】', '', 'exp'], ['(?<q>["“*])(?:.*?\\k<q>)+】', '', 'exp'],
    ['<div(?:\\s+\\w+=(["\'])[^"\']*\\1)*>', 'g', null], ['(["\'])?(?:\\w+\\1)+!', '', 'exp'], ['(?:(x)?\\w+\\1)+!', '', 'exp'],
    ['(?:(\\w+)\\1)+:', '', 'exp'], ['(?:(a)|b)(?:\\w+\\1)+:', '', 'exp'], ['(\\*\\*?)(?:\\w+\\1\\s?)+:', '', null], ['(?<m>\\*\\*?)(?:\\w+\\k<m>\\s?)+:', '', null],
    // nothing after the loop, but the text can run out before the last round it needs
    ['Items:(?:\\n- (?:\\w+\\s?)+){2,}', '', 'exp'], ['Items:(?:\\n- (?:\\w+\\s?)+){2}', '', 'exp'], ['(?:\\r?\\n\\s*){2,}', 'g', null], ['(?:\\*\\*.+?\\*\\*\\s*){2,}', 'g', null],
    ['(?:^>\\s*.*\\n?){2,}', 'gm', 'poly'], ['((?:^[^:\\n]+:\\s*.+\\n?){2,})', 'gm', 'poly'], ['(?:^>\\s*.*\\n?){2,}!', 'gm', 'exp'], ['(?:^>\\s*.*\\n?){20,}', 'gm', 'exp'],
    // without the u flag, an emoji is two characters
    ['💬(?:.*?💬)+】', '', 'exp'], ['x(?:[🌸💕]+\\s?)+!', '', 'exp'], ['x(?:[🌸💕]+\\s?)+!', 'u', 'exp'], ['(?:💬[^💬\\n]*)+】', '', null], ['(?:💬[^💬\\n]*)+】', 'u', null],
    // the pattern's own characters belong to what . and a negated class match
    ['【(?:.*?。)+】', 'g', 'exp'], ['(?:[^\\n]*[，。！？])+\\n', 'g', 'exp'], ['(?:[^\\n]*\\u3002)+\\n', 'g', 'exp'], ['(?:.*상태.*)+끝', 'g', 'exp'], ['(?:[^。]*。)+】', 'g', null],
    // inside a line no other begins, and inside a word none ends: a round that asks for that has one place to end
    ['((?:^\\d+\\. .+(?:\\n|$))+)$', 'gm', null], ['((?:^>.*\\n?)+)(?=\\n|$)', 'gm', null], ['(?:^\\|.*\\|\\n?)+$', 'gm', null], ['^(?:\\b\\w+\\b\\s*)+:', 'gm', null],
    ['(?:(?:^|\\n)[-*] [^\\n]*)+(?=\\n\\n|$)', 'g', null], ['x(?:\\b ?.)*<\\/a>', 'gm', 'exp'], ['^((\\b|\\*)\\s*\\w+\\n?)*:', 'g', 'exp'], ['(?:.*(?:\\n|$))+<end>', 'g', null],
    // a group that repeats has to be taken as a whole: \s* cannot match <li>
    ['<ul[^>]*>(?:\\s*<li[^>]*>[^<]*<\\/li>)*\\s*<\\/ul>', 'gi', null], ['<div(?:\\s+[\\w-]+="[^"]*")*\\s*>', 'g', null], ['(?:\\((?:[^()]|\\([^()]*\\))*\\)\\s*)+$', 'gm', null],
    ['\\[\\s*"(?:[^"\\\\]|\\\\.)*"(?:\\s*,\\s*"(?:[^"\\\\]|\\\\.)*")*\\s*\\]', 'g', null], ['(?:(?:ab)*c?)+!', '', 'exp'], ['x(?:,\\s?(?:\\w+\\s?)*)+!', '', 'exp'],
    // what a round's last item can leave out, the next one can begin with; a round that is nothing else has to take it
    ['<status>(?:\\s*\\[([^\\]]+)\\](?:\\n|<br>)?)+<\\/status>', 'g', 'exp'], ['<ul>(?:\\s*<li>[^<]*<\\/li>(?:\\r?\\n)?)+<\\/ul>', 'g', 'exp'], ['(?:<li>[^<]*<\\/li>(?:\\r?\\n)?)+<\\/ul>', 'g', null],
    ['(?:,?\\n.*(?:\\n|$))*?(?=!)', 'gm', 'exp'], ['x(.+?(?:\\r?\\n)?(?:^|\\n))*$', 'gm', 'exp'], ['(?:(?:^|\\n)[^\\n]*)+!', 'gm', 'exp'], ['(?:.+\\n?(?:^|\\n))+!', 'gm', 'exp'], ['(?:- .+\\n?(?:\\n|$))+!', 'gm', null], ['((?:\\r?\\n)?)+!', '', null], ['(?:(?:^|\\n)\\s*[-*] .*)+!', 'gm', null],
    // a loop in a loop: the inner one's next round can be the outer one's
    ['<list>\\n(?:\\w+(?:\\s\\w+)*\\n)+<\\/list>', 'g', 'exp'], ['<list>\\n(?:\\w+(?: \\w+)*\\n)+<\\/list>', 'g', null], ['<status>\\n(?:\\[[^\\]]*\\](?:\\s*\\[[^\\]]*\\])*\\n)+<\\/status>', 'g', 'exp'],
    ['(?:(?:^\\|.*\\|\\n?)+\\n)+<\\/table>', 'gm', 'exp'], ['(?:^#+ .*\\n(?:.+\\n)*)+<\\/notes>', 'gm', 'exp'],
    // up to a few rounds a choice doubles the ways a few times only
    ['<ul>(?:\\s*<li>([^<]*)<\\/li>(?:\\n|<br>)?){1,5}<\\/ul>', 'g', null], ['<ul>(?:\\s*<li>([^<]*)<\\/li>(?:\\n|<br>)?){1,50}<\\/ul>', 'g', 'exp'],
    // a $ that what stands before it can always reach is no reason to try again
    ['((?:^> ?.*\\n?)+)$', 'gm', null], ['^>\\s*(.*)(?:\\n>\\s*(.*))*$', 'gm', null], ['^(?:.*\\|){3,}.*$', 'gm', null], ['(?:[^\\n]+\\n?)+$', 'g', 'exp'], ['(?:【[^】]*】\\s*[^【\\n]*\\n?)+$', 'gm', 'exp'],
    // a quote escaped in the text; a lookahead has settled what its group holds
    ['"(?:\\\\"|[^"])*"', 'g', null], ['(["\'])(?:(?=(\\\\?))\\2.)*?\\1', 'g', null],
    // the label's blank can go to either of two repeats, on every line: 2 ways a field
    [`<info>${'(?:\\w:\\s*(.*)\\n)?'.repeat(16)}<\\/info>`, 'g', 'exp'], [`<info>${'(?:\\w:\\s*(.*)\\n)?'.repeat(24)}`, 'g', null], // an optional field that fails is left out
    [`<info>${'\\w:\\s*(.*)\\n'.repeat(16)}<\\/info>`, 'g', 'exp'], [`<info>${'\\w:\\s*(.*)\\n'.repeat(8)}<\\/info>`, 'g', null], [`<info>${'\\w: (.*)\\n'.repeat(24)}<\\/info>`, 'g', null],
    // the repeated passage: every length of the first one is looked for in all that follows
    ['(.{20,})[\\s\\S]*?\\1', 'g', 'poly'], ['(\\b\\w+(?:\\s+\\w+){4,})[\\s\\S]*?\\1', 'g', 'poly'], ['<(\\w+)[^>]*>([\\s\\S]*?)<\\/\\1>', 'g', null], ['<(a|b)>\\s*([\\s\\S]*?)\\s*<\\/\\1>', 'g', null],
    // a group that always matches, (.*), is nothing that could fail; nor is a line's end behind .*
    ['이름\\s*[:：]?\\s*(.*)', 'g', null], ['이름\\s*[:：]?\\s*(.*)\\n나이', 'g', 'poly'], ['^\\s*#?\\s*(.*)$', 'gm', null], ['x\\s*(\\s*|a)', 'g', null],
    ['((?:^\\d+\\.\\s+.*(?:\\n|$))+)', 'gm', null], ['(?:\\d+\\.\\s*.+(?:\\n|$))+', 'g', null], ['(?:\\d+\\.\\s*.+(?:\\n|$))+<end>', 'g', 'exp'], ['((?:^>\\s*.*(?=\\n|$)\\n?)+)', 'gm', null],
    // a round ends where a lookahead says that its delimiter begins, unless the lookahead need not hold
    ['(?:<p>(?:(?!<\\/p>)[\\s\\S])*<\\/p>\\s*)+<\\/div>', 'g', null], ['(?:(?:(?!<\\/p>)[\\s\\S])*<\\/p>\\s*)+<end>', 'g', 'exp'], ['"((?:\\\\"|(?!").)*)"', 'g', null],
    ['(["\'])((?:\\\\\\1|(?!\\1).)*)\\1', 'g', null], ['(["\'])((?:\\\\.|(?!\\1).)*)\\1', 'g', 'exp'], ['(?:\\*\\*(?:(?!\\*\\*).)+\\*\\*\\s*)+$', 'gm', null], ['(?:\\*\\*(?:(?!\\*\\*){0,5}.)+\\*\\*\\s*)+$', 'gm', 'exp'],
    // what follows the loop is how its round begins: without the last round it matches
    ['tags:\\s*((?:[^,\\n]+,\\s*)*[^,\\n]+)', 'gi', null], ['tags:\\s*((?:[^,\\n]+,\\s*)*[^,\\n]+)!', 'gi', 'exp'], ['((?:\\w+\\s*,\\s*)*\\w+)', 'g', null],
    // a choice between characters does not hide what comes after it; a round that has to be there can be empty, and another follow it
    ['<a>(?:.|\\n)*?<b>\\s*,?\\s*;', 'g', 'poly'], ['(?:(?:\\r?\\n|)+- \\w+)+$', '', 'exp'], ['(?:(?:\\s?)+x)+!', '', 'exp'], ['(?:(?:\\s?)*x)+!', '', null], ['(?:(?:\\s|)x)+!', '', null],
    // what can be missing between two repeats
    ['\\s*,?\\s*;', 'g', 'poly'], ['x\\s*,?\\s*,?\\s*;', 'g', 'poly'], ['\\s*\\n?\\s*<br>', 'g', 'poly'], ['\\s*,\\s*;', 'g', null],
];

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Checks the cases; patterns this engine cannot compile (e.g. (?i:) before V8 12.5) are returned, not run. */
export function runCases(extractNeedle, buildTemplate, analyzeRedos) {
    const unsupported = [];
    if (analyzeRedos) {
        for (const [source, flags, want] of REDOS) {
            const got = analyzeRedos(source, flags).severity;
            if (got !== want) throw new Error(`analyzeRedos(/${source}/${flags}).severity = ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
        }
    }
    if (buildTemplate) {
        for (const [replaceString, source, flags, want] of TEMPLATES) {
            const got = buildTemplate(replaceString, new RegExp(source, flags)).template;
            if (got !== want) throw new Error(`buildTemplate(${JSON.stringify(replaceString)}, /${source}/${flags}).template = ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
        }
    }
    for (const [source, flags, want] of CASES) {
        try {
            new RegExp(source, flags);
        } catch {
            unsupported.push(`/${source}/${flags}`);
            continue;
        }
        const got = extractNeedle(source, flags).needles;
        if (!same(got, want)) throw new Error(`extractNeedle(/${source}/${flags}).needles = ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    }
    for (const [source, flags, want] of TERMS) {
        const got = extractNeedle(source, flags).terms;
        if (!same(got, want)) throw new Error(`extractNeedle(/${source}/${flags}).terms = ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    }
    for (const [source, flags, want] of REASONS) {
        const got = extractNeedle(source, flags).reason;
        if (got !== want) throw new Error(`extractNeedle(/${source}/${flags}).reason = ${got}, want ${want}`);
    }
    for (const [source, flags, want] of MINLEN) {
        const got = extractNeedle(source, flags).minLen;
        if (got !== want) throw new Error(`extractNeedle(/${source}/${flags}).minLen = ${got}, want ${want}`);
        let re;
        try {
            re = new RegExp(source, flags);
        } catch {
            unsupported.push(`/${source}/${flags}`);
            continue;
        }
        if (want > 0 && re.test('x'.repeat(want - 1))) throw new Error(`/${source}/${flags} matches a string shorter than ${want}`);
    }
    return { checked: CASES.length + TERMS.length + REASONS.length + MINLEN.length + (buildTemplate ? TEMPLATES.length : 0) + (analyzeRedos ? REDOS.length : 0) - unsupported.length, unsupported };
}

// Characters whose case folding differs between toLowerCase() and the regex engine, astral characters, syntax
// characters (escaped where needed) and plain letters.
const CHARS = ['a', 'b', 'c', 'x', 'A', 'B', 'σ', 'Σ', 'ς', 'µ', 'μ', 'Μ', 'ß', 'ẞ', 'ſ', 's', 'S', 'K', 'k', 'K', 'İ', 'ı', 'i', 'I',
    'ǅ', 'Ǆ', 'ǆ', 'Ω', 'Ω', 'ω', 'Å', 'å', '😀', '😁', '-', ' ', '\n', '_', '1', '<', '>', '=', ':', '"', '#'];
const SYNTAX = ['.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '^', '$', '\\', '/'];
const QUANTS = ['', '', '', '?', '*', '+', '{2}', '{0,2}', '{1,}', '{0}', '{1,3}', '{3}'];
const GROUPS = ['(', '(', '(?:', '(?:', '(?<n>', '(?=', '(?!', '(?<=', '(?<!', '(?i:', '(?-i:', '(?s:', '(?m-i:'];

/**
 * Generates random patterns (biased toward the constructs extractNeedle treats specially) and strings built from
 * their characters, and fails if the prefilter would skip a string the regex matches.
 * @returns {{seed: number, valid: number, skips: number, matched: number, lenSkips: number, andSkips: number}}
 */
export function fuzz(extractNeedle, { seed, patterns }) {
    const rand = mulberry32(seed);
    const pick = (list) => list[Math.floor(rand() * list.length)];
    const chance = (p) => rand() < p;

    const quant = () => {
        const q = pick(QUANTS);
        return q && chance(0.25) ? q + '?' : q;
    };
    const gen = (depth, ctx) => {
        const out = [];
        for (let a = chance(0.15) ? 2 + Math.floor(rand() * 2) : 1; a > 0; a--) {
            let seq = '';
            for (let k = chance(0.08) ? 0 : 1 + Math.floor(rand() * 4); k > 0; k--) seq += atom(depth, ctx) + quant();
            out.push(seq);
        }
        return out.join('|');
    };
    const atom = (depth, ctx) => {
        const r = rand();
        if (r < 0.45) {
            const c = pick(CHARS);
            return c === '\n' ? '\\n' : c;
        }
        if (r < 0.52) return '\\' + pick(SYNTAX);
        if (r < 0.58) return pick(['.', '^', '$', '\\b', '\\B', '\\d', '\\w', '\\s', '\\S']);
        if (r < 0.63) return pick(['[abc]', '[^a]', '[a-z]', '[σς]', '[]', '[^]', '[\\]x]', '[😀]']);
        if (r < 0.66) return pick(['\\u0041', '\\x61', '\\cJ', '\\0', '\\t', '\\-']);
        if (r < 0.68) return ctx.u ? pick(['\\p{L}', '\\P{Lu}', '\\u{1F600}', '\\u{61}']) : pick(['\\p', '\\k', '\\u{61}', 'a{', '}', ']', 'x{,2}', '\\p{a)|b}']);
        if (r < 0.70 && ctx.groups) return '\\' + (1 + Math.floor(rand() * ctx.groups));
        if (depth > 1) return pick(CHARS); // deeper nesting makes the engine itself backtrack for minutes
        const g = pick(GROUPS);
        if (g === '(' || g === '(?<n>') ctx.groups++;
        return (g === '(?<n>' ? `(?<n${ctx.groups}>` : g) + gen(depth + 1, ctx) + ')';
    };
    const sample = (source) => {
        const pieces = [...source.replace(/\\[pPu]\{[^}]*\}|\\./g, ' ')].filter(c => !SYNTAX.includes(c));
        let s = '';
        for (let k = Math.floor(rand() * 11); k > 0; k--) s += chance(0.6) && pieces.length ? pick(pieces) : pick(CHARS);
        return chance(0.5) ? s : chance(0.5) ? s.toUpperCase() : s.toLowerCase();
    };

    let valid = 0;
    let skips = 0;
    let matched = 0;
    let lenSkips = 0; // skips the minimum length alone decided
    let andSkips = 0; // skips a mandatory term decided where the best needle set was present
    for (let p = 0; p < patterns; p++) {
        const ctx = { groups: 0, u: chance(0.35) };
        const source = gen(0, ctx);
        const flags = [...'dgimsy'].filter(() => chance(0.3)).join('') + (ctx.u ? 'u' : '');
        let re;
        try {
            re = new RegExp(source, flags.replace(/[gy]/g, ''));
        } catch {
            continue;
        }
        valid++;
        const { needles, test, minLen } = extractNeedle(source, flags);
        if (!test) continue;
        for (let k = 0; k < 30; k++) {
            const str = sample(source);
            const matches = re.test(str);
            if (matches) matched++;
            if (test(str)) continue;
            skips++;
            if (str.length < minLen) lenSkips++;
            else if (!needles || needles.some(s => str.includes(s))) andSkips++;
            if (matches) {
                throw new Error(`seed ${seed}: /${source}/${flags} has needles ${JSON.stringify(needles)} but matches ${JSON.stringify(str)} (match ${JSON.stringify(str.match(re)?.[0])})`);
            }
        }
    }
    if (skips < patterns || matched < patterns || lenSkips < patterns / 20 || andSkips < patterns / 100) {
        throw new Error(`fuzzer too weak (seed ${seed}): ${skips} skips (${lenSkips} by length, ${andSkips} by a mandatory term), ${matched} matches`);
    }
    return { seed, valid, skips, matched, lenSkips, andSkips };
}

/** easeSource(): [source, flags, the rewritten source or null]. */
export const EASED = [
    ['(?:\\s|\\w)*x', '', '(?:[\\s\\w])*x'], ['(?:a|[b-d]|\\n)+', '', '(?:[ab-d\\n])+'], ['(?<n>a|\\d)+', '', '(?<n>[a\\d])+'],
    ['(?:\\*|_|~)+', '', '(?:[*_~])+'], ['(\\]|-|\\^|\\\\|\\/)+', '', '([\\]\\-\\^\\\\/])+'],
    ['([^<]|\\n)*<', '', '([^<])*<'], ['(.|\\s)*x', '', '([\\s\\S])*x'], ['(?:.|\\n)+', 'g', '(?:[^\\r\\u2028\\u2029])+'], ['(.|\\r|\\n)*', 's', '([\\s\\S])*'], ['x(?:(a|b)+y)*', '', 'x(?:([ab])+y)*'],
    ['(a|b)', '', null], ['(a|b){2,5}', '', null], ['(a|bc)*', '', null], ['(a+|b)*', '', null], ['(a|^)*', '', null], ['[\\s\\S]*', '', null],
    ['(?:[^<]|a)*', 'i', null], ['(?:\\W|a)*', 'iu', null], ['(?:[a\\]]|b)*', '', null], ['(?:[+-]|b)*', '', null],
    // blanks two repeats can take: guards from the second such place on
    ['a:\\s*(.*)\\nb:\\s*(.*)\\n', 'g', 'a:\\s*((?!(?=\\s).).*)\\nb:\\s*((?!(?=\\s).).*)\\n'], ['a:\\s*(.*)\\nb', 'g', null], ['a\\s*:?\\s*(.*)\\nb', '', 'a\\s*(?!(?=\\s).):?\\s*((?!(?=\\s).).*)\\nb'],
    ['<b>\\s*(.*?)\\s*<', '', '<b>\\s*((?!(?=\\s).).*?)\\s*<'], ['<b>\\s*([\\s\\S]*?)\\s*<', '', '<b>\\s*((?!(?=\\s)[\\s\\S])[\\s\\S]*?)\\s*<'],
    ['(?:- *(.+)\\n)+<', '', '(?:- *((?!(?= ).{2}).+)\\n)+<'], ['a *(.+)<b *(.+)<', '', 'a *((?!(?:(?= ).){2}).+)<b *((?!(?:(?= ).){2}).+)<'],
    ['a\\s*(.*)$\\s*(.*)\\n', '', 'a\\s*((?!(?=\\s).).*)$\\s*((?!(?=\\s).).*)\\n'], ['\\[ *([^\\]|]*)(?:\\| *([^\\]|]*))?\\]', '', '\\[ *((?!(?= )[^\\]|])[^\\]|]*)(?:\\| *((?!(?= )[^\\]|])[^\\]|]*))?\\]'],
    // not where the second has to take one, a blank can follow, the first is lazy, a backreference tells the ways apart or the text is read backwards
    ['a\\s*:?\\s+(.*)\\nb:\\s*?(.*)\\n', '', null], ['a\\s*(.*)\\s+b\\s*(.*) ', '', null], ['(a)\\s*(.*)\\nb\\s*(.*)\\n\\1', '', null], ['(?<=a\\s*(.*)\\nb\\s*(.*)\\n)c', '', null], ['a\\s*(.*)\\nb\\s*(.*)\\n', 's', null],
];

/**
 * ⑩ against the engine: every match of easeSource()'s pattern and of replaceUntil() has the same place, text and groups as
 * the pattern's own, and a template gives the same text.
 */
export function fuzzBoost({ easeSource, lastStartOf, replaceUntil }, { seed, patterns }) {
    for (const [source, flags, want] of EASED) {
        const got = easeSource(source, flags);
        if (got !== want) throw new Error(`easeSource(/${source}/${flags}) = ${got}, want ${want}`);
    }
    const rand = mulberry32(seed);
    const pick = (list) => list[Math.floor(rand() * list.length)];
    const ONE = ['.', '\\n', '\\s', '\\S', '\\w', '\\W', '\\d', 'a', 'b', 'K', 'ſ', 'σ', '<', '>', '-', '😀', '\\]', '\\u0041', '\\r', '\\u2028', '\\.', '[ab]', '[a-c]', '[^<]', '[^a]', '[^>b]', '[+-]', '[^]', '[]'];
    const CHARS = ['a', 'b', 'c', 'A', 'B', 'k', 'K', 'K', 's', 'S', 'ſ', 'σ', 'ς', 'Σ', '<', '>', '<t>', '</t>', '-', '+', ']', '.', '😀', '\ud83d', '\n', '\r', '\u2028', ' ', '1'];
    const choice = () => pick(['(', '(?:', '(?<n>']) + Array.from({ length: 2 + Math.floor(rand() * 2) }, () => pick(ONE)).join('|') + ')';
    const open = () => pick(['[\\s\\S]', '.', '\\w', '[^<]', choice(), '(?:a|bc)', '(?:a.)']) + pick(['*', '+', '*?', '+?', '{2,}']);
    const part = () => pick([() => pick(CHARS).replace(/[-.+\]]/g, '\\$&').replace(/\n/g, '\\n'), () => '<t>', () => '<\\/t>', open, () => '(?:a|<t>)', () => '(?=' + pick(['a', '<t>', '$']) + ')', () => '(?<=' + pick(['a', '<t>']) + ')', () => pick(['$', '\\b', '^']), () => '(' + open() + ')?'])();
    const LABELS = ['a', 'b:', '이름', '-', '\\n', '<x>', 'c?', '', '^', '(a|b)', '\\w+'];
    const field = () => pick(LABELS) + pick(['', '', '\\s*', ' *']) + pick(['', '', ':', ':?', '[:：]?', '(:)?', '\\s?', '-*']) + pick(['\\s*', '\\s*', '\\s*', '\\s+', ' *', '[ \\t]*', '[^\\S\\n]*', '\\s*?', '(\\s*)', '\\s{2,}'])
        + pick(['(.*)', '(.*)', '(.*?)', '.*', '(.+)', '(.+?)', '([^<]*)', '([^\\n|]*)', '([\\s\\S]*?)', '((.*))', '(\\S*)', '(.*)?']) + pick(['', '', '\\s*', '\\s?', '\\s+'])
        + pick(['\\n', '\\n', '\\n', '<', '\\|', '$', '(?:\\n|$)', 'a', '(?:x)?\\n', '\\s', '', '(?=\\n)', '\\S', '(?:\\|\\s*(.*))?<']);
    const wraps = [(p) => p, (p) => p, (p) => `(?:${p})+`, (p) => `(?:${p})?`, (p) => `(?=${p})`, (p) => `(?!${p})b`, (p) => `(?<=${p})`, (p) => `(${p}|a)`, (p) => `(${p})\\1?`];
    const fields = () => pick(wraps)(field() + (rand() < 0.7 ? field() : ''));
    const WORDS = [' ', ' ', '  ', '   ', '\n', '\n', '\t', 'a', 'b:', ':', '：', '<', '|', 'x', '이름', '-', '\u3000', '\r', '<x>'];
    const all = (re, replace, str) => {
        const log = [];
        const out = replace(str, (...args) => { log.push(args); return '[' + args[0] + ']'; });
        return JSON.stringify([out, log, replace(str, '<$&>')]);
    };
    const r = { seed, eased: 0, guarded: 0, stopped: 0, matches: 0 };
    for (let p = 0; p < patterns; p++) {
        const window = rand() < 0.4;
        const source = window ? fields() : (rand() < 0.6 ? open() : '') + Array.from({ length: 1 + Math.floor(rand() * 3) }, part).join('');
        const flags = [...'gimsu'].filter(f => rand() < (f === 'g' ? 0.8 : 0.3)).join('');
        let re;
        try { re = new RegExp(source, flags); } catch { continue; }
        const easedSource = easeSource(source, flags);
        const eased = easedSource === null ? null : new RegExp(easedSource, flags);
        const lastStart = lastStartOf(source, flags);
        if (!eased && !lastStart) continue;
        for (let k = 0; k < 16; k++) { // short texts: the engine's own run of (.|.|a)* is exponential in their length
            const str = Array.from({ length: Math.floor(rand() * 8) }, () => pick(window ? WORDS : CHARS)).join('');
            const want = all(re, (s, by) => s.replace(re, by), str);
            if (want.includes('[[')) r.matches++;
            if (eased) {
                r[window ? 'guarded' : 'eased']++;
                const got = all(eased, (s, by) => s.replace(eased, by), str);
                if (got !== want) throw new Error(`seed ${seed}: /${source}/${flags} as /${easedSource}/ on ${JSON.stringify(str)}: ${got}, want ${want}`);
            }
            if (lastStart) {
                r.stopped++;
                const got = all(re, (s, by) => replaceUntil(eased ?? re, s, by, lastStart(s)), str);
                if (got !== want) throw new Error(`seed ${seed}: replaceUntil(/${source}/${flags}) on ${JSON.stringify(str)}: ${got}, want ${want}`);
            }
        }
    }
    if (r.eased < patterns / 2 || r.guarded < patterns / 2 || r.stopped < patterns / 2 || r.matches < patterns / 3) throw new Error('fuzzer too weak: ' + JSON.stringify(r));
    return r;
}

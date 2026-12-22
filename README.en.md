# Regex Perf Kit (SillyTavern extension)

[한국어](README.md)

Speeds up SillyTavern's built-in Regex extension **without changing a single character of your regex scripts**.

<p align="center">
  <img src="docs/screenshot-desktop.png" alt="The panel on a desktop: summary, features, limits, measurement buttons and the per-script table" width="760">
</p>
<p align="center">
  <img src="docs/screenshot-mobile.png" alt="The panel on a phone: the table scrolls sideways and the Script column stays on the left" width="300">
</p>

## When it makes a difference

Rendering one message costs, in order, **the regex scripts → the markdown conversion (showdown) → HTML sanitizing (DOMPurify)**. In a setup with few scripts and short messages the regex part is a few percent of that. So the extension does two things at once.

- **Shrinking the regex stage** (②③④⑥): felt when scripts × messages × streaming frames reaches the thousands.
- **Skipping what lies beyond regex as well** (⑨ HTML cache): when an unchanged message is rendered again (swipes, re-renders, scrolling back; reopening the chat, with ⑤), regex and markdown are both skipped. Re-renders get faster even with ten scripts.

The panel tells you whether it helps in your own setup.

- The **pipeline bar** at the top: where a render's time goes in this chat (regex / markdown / sanitize / this extension's cache lookups).
- **Measure on this chat**: the difference between the features off and on in ms, and a verdict on **whether it can be felt**. If the whole chat saves less than one frame, it says so.
- When regex is under 2% of the renders, the profiler times 1 run in 64 and the summary recommends two SillyTavern settings ("# Msg. to Load", "Streaming FPS") instead of promising savings.
- It costs nothing to leave installed: CI gates on "the warm re-render is not more than 2% slower than no extension".

One note on reading the numbers: the browser's `performance.now()` usually has 0.1 ms resolution (unless the page is cross-origin isolated), so the stage split of a single message is noise. The panel shows accumulated values over dozens of renders; their totals and shares are reliable.

### Benchmark

Numbers from the test harness (SillyTavern's real regex engine, a converter stand-in with showdown-like per-call cost, a 240-message chat, 25 scripts). A synthetic benchmark: take the direction, not the digits. The measure button gives the real ones once installed.

| Scenario | No extension | This extension |
|---|---|---|
| First render of the chat (cold, measured at 0.3.0) | 58.6 ms | 31.8 ms |
| Re-render of the same chat (warm) | 54.0 ms | **18.4 ms** (−66%, `tests/bench-baseline.json`) |
| Save path, 1500 distinct inputs | 1.3 ms | 2.4 ms (+0.7 µs per input) |

## Features

| Feature | Default | What it does |
|---|---|---|
| ① Measure run time (profiler) | ON | Per script: runs, total / max ms, the part spent in the replacement (macros), and how often a run actually changed the text. Finds the slowest scripts and the ones that do nothing. Also times the whole display pipeline (regex / markdown / sanitize / cache lookups) and shows it as a bar. |
| Sampling (an option of ①) | per device | Past 1000 runs of a script, 1 run in 8 is timed and the totals are scaled. On by default on devices reporting 4 GB or less (only Chromium-based browsers report it). |
| Time the replacer separately (an option of ①) | ON | The Replacer column. Two more clock reads per match. |
| Adaptive (an option of ①) | ON | Once regex is under 2% of the renders, 1 run in 64 is timed and the summary says so. |
| Stutter (an option of ①) | OFF | Frames late during a generation and freezes over 100 ms, tasks over 50 ms (Chromium) and the share of those that was display rendering. The figures keep changing while the page runs, so it is off by default, and turning it off clears them. Long tasks overlapping "Measure on this chat" are not counted. The frame sampler runs only during a generation, so idle pages pay nothing. |
| ② Skip runs that cannot match (literal prefilter) | ON | If the message does not even contain the fixed text a script looks for (e.g. both `<status>` and `</status>`, `abc` inside `(?:abc)`, either of `foo\|bar`), or is shorter than the pattern's least possible match, the regex is not run. Results are 100% identical; with the `i` flag the check folds case exactly like the regex engine. |
| ③ Reuse results (memory cache) | ON | When the same script runs on the same message again (swipes, re-renders, reloads), the previous result is reused. Scripts and text with `{{macros}}` are left out. An unchanged output is stored as a marker, not a copy. Limits: 3000 entries, 64 MB (16 / 32 MB on devices reporting 2 / 4 GB); the oldest entries go first. Of a reply that grows while it streams only the last state is kept, so it does not push the other messages out. |
| Name macros (an option of ③) | ON | Scripts whose only macros are `{{user}}`, `{{char}}`, `{{persona}}` or `{{group}}` are cached too, per value set, since the values hold while a message is rendered and while a reply's prompt is built. So in a long chat the "Alter Outgoing Prompt" scripts, which run on every message for every reply, are not computed again from the second reply on (13.2 ms → 1.0 ms in a 400-message test). A script with one of these macros in a trim string is cached in display renders only (elsewhere its `{{char}}` can be a `/sendas` name). A persona description that itself holds a changing macro (`{{random}}`, say) makes `{{persona}}` one of those, and nothing is kept. |
| Macro syntax (an option of ③) | ON | Messages whose macro syntax lies outside the matched text (a code sample, for instance) are cached too. |
| ④ Rest display scripts while streaming | ON | While a reply is being generated, "Alter Chat Display" scripts are skipped and applied once when it finishes, also where a prompt script shares the pattern. |
| Compromise (an option of ④) | OFF | Instead of skipping them, display scripts still format the lines that are already complete, at most once per interval (default 500 ms); the line being written stays raw, and the finished reply gets every script. |
| Incremental (an option of the compromise) | ON | **A script whose matches cannot cross a line break** (no `\n`, `\s`, `[^…]`, dotAll or `^$` without `m`; `g` required) runs only on the lines added since its last run and reuses the rest of its output, so late in a long reply the cost per tick no longer grows with the message. Scripts with macros other than the name ones, scripts sharing a pattern with different replacements, and texts with macro syntax keep running on the whole prefix, as do block patterns such as `[\s\S]*?`. The first three incremental runs are checked against a full run; a difference sends that script back to full runs, with a console warning. |
| Paragraph cache (an option of ④) | ON | SillyTavern converts and sanitizes the whole reply on every streaming update, so late in a long reply each update cost more. While a reply or its reasoning streams, with ④ on or off and with or without the compromise, the HTML of its finished paragraphs (up to the last blank line outside code fences, lists, quotes, tables and raw HTML) is kept, so showdown and DOMPurify run on the paragraph being written. A message's first three split renders are compared with whole ones; a difference sends it back to whole renders, with a console warning. Dropped when the generation ends; the final render is a whole one. |
| ⑤ Save results in the browser (persistent cache) | ON | Stores the display result in the browser's IndexedDB (not in the chat file), so reopening the chat skips the work. Keyed by the chat (character or group + chat id) and the message's hash, invalidated like ⑨. With ⑨ on, the finished HTML is stored, so markdown is skipped too. Beyond a size limit for all chats (64 MB by default) the results stored longest ago are dropped first. While it is off, nothing is read, written or kept in memory, and "Clear saved results" still works. |
| ⑥ Replace without SillyTavern's callback (fast path) | ON | When a script's replacement has no macros, the browser's own string-template replace does the job instead of SillyTavern's per-match callback (the Replacer column). A script's first matching runs are checked, match by match, against the callback; any difference turns ⑥ off for that script, with a console warning. A text holding `\{` or `\}` is left to the callback, as SillyTavern's macro engine unescapes them in the matched text. |
| Name macros (an option of ⑥) | ON | Replacements and trim strings whose only macros are `{{user}}`, `{{char}}`, `{{persona}}` or `{{group}}` take the same path: the template is finished per name set (display renders and prompts; with one of these macros in a trim string, display renders only) and verified the same way. |
| ⑦ Fuse: skip very long inputs for risky patterns | OFF | A pattern the static analyzer flags for catastrophic backtracking is not run on inputs longer than the limit under Limits (20,000 characters); that text is shown as it is. Off by default, as it changes the result. |
| ⑧ Circuit breaker | OFF | After the set number of runs over the set time (3 runs over 500 ms), the script is skipped for the rest of the session, with Undo and Open script in the toast and an `off` badge (click to undo) in the table. Undo, editing the script or turning ⑧ off lets it run again; after Undo and turning ⑧ off the chat is printed again. "Reset stats" leaves it off, and the runs of "Measure on this chat" do not count. The script itself is never changed. Off by default. |
| ⑨ HTML cache | ON | When an unchanged message is rendered again, the HTML made last time (right after the markdown conversion, before sanitizing) is reused: regex scripts and markdown are both skipped, and with the option below the sanitizer too. A message where the text, the display scripts, the name/persona/group values, the depth rules or a markdown-related setting changed is formatted again. A message matched by a script whose value can differ between renders (`{{random}}`, `{{getvar}}`, ...) is not stored. Memory only (2000 messages / 32 MB; 8 MB on devices reporting 2 GB, 16 MB at 4 GB); with ⑤ on, the HTML is saved in IndexedDB too. The key and the hit path are under [How it works](#how-it-works). |
| Markdown conversion (an option of ⑨) | ON | Editing a display script, renaming or changing a markdown setting makes every message's ⑨ key new, and SillyTavern prints the whole chat again; most messages come out of the regex scripts as before, yet showdown ran on all of them. The conversion of a text is kept with ⑨'s HTML, within ⑨'s limits, under a key of the text, the converter (SillyTavern makes a new one when markdown settings change) and every change made to it through its API, and the markdown settings: only the messages whose text changed are converted again. Checked like the sanitized HTML. A chat of 100 messages printed again after an edit that changes 10 of them, with the real showdown and DOMPurify: 179 ms without the extension, 93 ms without this option, 35 ms with it. |
| Sanitized HTML (an option of ⑨) | ON | SillyTavern sanitizes (DOMPurify) every message it shows, a stored one too: that was 87% of a chat reopened from ⑤. The sanitized HTML is kept with ⑨'s HTML, within ⑨'s limits (and saved in ⑤'s rows) under a key of everything it depends on, and served instead of sanitizing again; the first results of a session and 1 in 64 after are checked against the sanitizer's own (see [How it works](#how-it-works)). A chat of 100 messages reopened on a fresh page with the real showdown and DOMPurify: 242 ms without the extension, 126 ms without this option, 19 ms with it. |
| ⑩ Slow patterns | ON | Runs two shapes of pattern that cost more than they need to in a faster way, with exactly the same result. One that begins with "anything", such as `[\s\S]*<\/think>`, stops where no further match can begin (50.9 ms → 0.01 ms on 8,000 characters). One that repeats a choice between characters, such as `(.\|\s)*`, runs as one character class, so it no longer freezes the page where the rest does not match. |
| ⑪ Freeze guard | ON | A pattern that backtracks without end freezes the page every time its chat opens, before the script can be turned off (⑧ counts finished runs only, so it cannot help). A worker watches the runs of scripts with a risk mark or with a run over 50 ms before: when one has not come back after 3 s and the tab is closed, that script is skipped from the next load on. A toast names the script and the message, with Undo; Undo or an edit of the pattern lets it run again. The script itself is never changed. |

## Install

1. Put this folder (`st-regex-perf`) in one of:
   - `SillyTavern/data/<user>/extensions/st-regex-perf/` (recommended)
   - or `SillyTavern/public/scripts/extensions/third-party/st-regex-perf/`
2. Reload SillyTavern in the browser.
3. A **Regex Perf Kit** drawer appears at the bottom of the Extensions panel (🧩).

Requires SillyTavern 1.15.0 or later (a regex engine with `RegexProvider`); the features that use the MessageFormatter hooks (⑤, ⑨, ④'s compromise mode and paragraph cache, the adaptive option of ①) are available from 1.19.0, which introduced them, and their checkboxes are disabled below that. The UI is in Korean when SillyTavern's language is Korean, and in English otherwise; translations are one `locales/<locale>.json` file each, so another language is just another file.

### Uninstall

Tick "Also clean up extension data" when you delete the extension in SillyTavern's extension manager: its settings and the databases of ⑤ and ⑪ go too. Otherwise they stay in the browser.

## Use

### Summary and bar

- Reopen the chat or render a few messages to fill the table. The summary counts scripts as active/total per origin (global / preset / scoped), then gives:
  - How many regex runs really happened and how long they took; how many ②, ③, ④, ⑤ and ⑨ avoided.
  - The **time saved**: skipped runs × each script's average run time. It can exceed the time spent (that is work that never ran). Until a run has been measured, no saving is shown.
  - **The shares of a display render's stages** (regex / markdown / sanitize / cache lookups) with how many renders were shown from stored HTML (⑨'s and ⑤'s apart) and the time that saved; the bar under the summary draws the same shares.
  - **Last reply's prompt and save**: the regex time and runs SillyTavern spent building the reply's prompt (every message through the "Alter Outgoing Prompt" scripts, world info) and saving the reply, the runs ② and ③ avoided, and the slowest script. Also in the text report and the JSON (`generation`).
  - **Stutter** (with the option on): frames late during a generation and freezes over 100 ms, tasks over 50 ms and how many of them during a generation, and how much of those tasks was display rendering (the rest: SillyTavern's DOM work, other extensions, this extension's own storage and panel work). How long opening the chat rendered is shown regardless.
  - When regex is under 2%, it says that ②③④ have little to save here.
- With the drawer collapsed, its title still shows a measurement's progress (Measuring 37%) and the first warning (internal errors, an unsupported version, another extension wrapping the regex engine, ⑤'s storage unavailable); the summary has the details.
- The panel redraws every 0.5 s while the stats change, and only while it is on screen: closed or scrolled out of view, it waits and is drawn as soon as it shows again. A background tab draws nothing.
- Each feature is described under its checkbox, and the table's columns and badges under **How to read the table**.

### Measuring

- **Measure on this chat** re-renders the current chat once with the features off and once on, and shows the time actually saved. It pauses every 12 ms or so of rendering to let the browser handle input and paint, so the page stays usable even through heavy messages; the measurement does not show up in the stats, and ⑤ and ⑨ store nothing for the messages it renders. ⑩'s rewrite of a pattern whose exponential backtracking it removes stays on in the features-off pass too: without it such a pattern can freeze the page, and the measurement with it.
- One measurement runs at a time, whatever asked for it (the button, a row's stopwatch, `/regexperf measure`, the automatic one): the measure button shows its progress (Measuring 37%) and stops it when clicked again (the stats and the last result stay as they were); a row's stopwatch or `/regexperf measure` meanwhile says that one is running.
- The result shows in the chat it measured only: another chat drops it, an empty chat says there is nothing to measure, and a measurement during which the chat changed (another one opened, the same one printed again, a message added or deleted) keeps nothing.
- Under the result (and in the text report) it lists the 5 slowest messages with the features off (index, length, ms) and gives a **verdict**:
  - the stage shares of the render with the features off;
  - how the number of messages taking more than a frame (16.7 ms) on their own changed;
  - when the whole chat saves less than one frame, that nothing can be felt, with the two SillyTavern settings that help more;
  - when regex is most of the render and the features take little off it, that the scripts at the top of the table are what to fix or turn off.
- Since ⑨ makes most of the "on" render cache hits, this measures how much faster a re-render (swipe, reload) gets.
- When opening a chat took longer than the threshold under **Limits** (3 s by default), a toast suggests a lower "# Msg. to Load", once per session. "Measure automatically when a chat opens" (off by default) runs the measurement above once each time another chat opens; the same chat printed again after a script was toggled or edited is not measured.

### Stress-testing patterns

- **Stress-test patterns** (or `/regexperf stress`) runs the pattern of every script that is on (also those not allowed yet) in a web worker, on texts of 24 to 5000 characters made to make that pattern backtrack, and names those that take over 500 ms, with the length and the beginning of the text. A run that does not come back is ended with its worker, so the page does not freeze.
- The `(a+)+` mark next to a name reads the pattern's shape only. Some marked patterns never run long (`(a|ab)+c`), and some without a mark can freeze the page (`.*a.*b`). After a test the mark's explanation has the result, and a pattern that took over 500 ms gets a `stress` badge.
- A pattern ⑩ runs in another form is tested in that form. Run the test again after editing a pattern to see whether it is fixed. The texts are guessed from the pattern: passing is no proof that no message can make it slow.

### The table

- Ordered by total time by default; click a column header to sort by that column, again to flip the direction (the # column keeps the rank by total time). The box above the table shows only scripts whose name contains what you type. Neither is saved.
- Scripts taking **50% or more of the total time** are highlighted: turning off or fixing those helps most.
- **Replacer** is the part of the total spent in SillyTavern's replacer (group filling, trim strings, macros). If it is large, the replacement is slow, not the pattern.
- **Matched** counts the runs where the pattern matched (even if the text came out the same); **Changed** those that actually changed the text.
- Scripts whose **Literal** column says "none" get no benefit from ② and always run (unless the minimum length alone rules a message out). `"a" & "b"` means both must be present, `"a" | "b"` any one of them; hover a cell for the shortest possible match and, when there is no literal, the reason (only classes, every literal optional, a branch without one, ...).
- The table lists only patterns that ran or were skipped at least once, and at most 60 of them (the filter applies first). Past 60, a line under the table says how many there are; the name filter finds the others. In a narrow panel (phones) no column is hidden: the table scrolls sideways, and the Script column sticks to the left.
- Click a row to open the script in SillyTavern's regex editor. The power button at the end of the row turns the script off (saved through the regex engine, so the Regex drawer may stay closed); when the script shows in the chat, the chat is printed again as after SillyTavern's own switch (not while a reply is being generated). The stopwatch button re-renders this chat without that one script and shows the time it costs (ms) inline in the row (measured with ③, ⑤ and ⑨ off; it does not show up in the stats). Patterns that are not scripts have the stopwatch only, no power button.
- A script that was turned off, edited or removed keeps its row, dimmed, until the stats are reset. The advice in the summary (slowest, never matched, order conflicts) is about the scripts in use.
- While a pointer is down on the table it is not redrawn: the 0.5 s refresh re-sorts the rows, and the row under your finger stays the script it was.
- On touch screens the row's buttons, the badges next to a name and the lint's pencil become 28 px targets, and the row's buttons show without hovering.

### Badges next to a name

- `(a+)+` exponential backtracking: a nested quantifier or an alternation whose branches can start with the same character, as the static analyzer reads the pattern's shape (counted repeats such as `{1,10}` included), with something after it that can fail the match. Hover for the reason and a rewrite; the text report has a "Backtracking risks" section.
- `a*a*` polynomial backtracking: adjacent quantifiers that can match the same characters.
- `stress` took over 500 ms in the stress test.
- `fuse` inputs ⑦ skipped. `off` a script ⑧ or ⑪ turned off (click to turn it back on).
- `⚡` a single run took over 50 ms. The 20 newest spikes are kept with the message they happened on: hover the badge for the newest spike's input length and first 80 characters, click it to scroll to that message while the chat it happened in is open (marked for a moment, with a toast saying where; a message that is not on screen, not loaded or deleted, is said to be so), and use the copy icon in the row to put a repro (pattern, input length and head) on the clipboard. Also listed in the text report's "Spikes" section.
- `⇅` order conflict: an earlier script removed what this one looks for, so a match was lost. The summary and the report name the pair and the count; on inputs up to 4000 characters the match is verified by running the patterns, unless one of them has a backtracking risk or begins with an unbounded repeat, or the later one has several repeats of no fixed length, which leave too many ways to try (SillyTavern never runs it on that text, and such a run could freeze the page): those conflicts are called "possible" and say "not verified". A block the earlier script matched as a whole (a status card, then a clean-up of its tags) is no conflict.
- `∅` ran 20+ times without ever matching (a candidate to disable, also listed in the summary). A script that matches but leaves the text as it is gets no mark.
- Click a mark to read its explanation in a toast (a touch screen shows no tooltips); on a touch screen, tapping a column title explains it as well as sorting.
- The marks, the row's buttons and the sortable column titles can be reached with Tab and pressed with Enter (SillyTavern's keyboard controls).

### Lint and invalid patterns

- **Lint** (a section under the table) finds: missing `g` (the pattern matched again further on in a message, 3 times; a script is searched in its first 16 matched runs, and only when its pattern has no backtracking risk, does not begin with an unbounded repeat and leaves few ways to try, as the search is work SillyTavern does not do), group references the pattern cannot fill (`$3` with two groups, `$<name>` without a group of that name), JSON double escapes such as `\\n`, browser support (on Safari and iOS: lookbehind before 16.4, duplicate group names before 17), duplicate patterns.
- Where a fix is mechanical (Add g, Unescape) the button shows the change and saves it through the regex engine once you confirm. Nothing is changed on its own. The double-escape check looks at patterns in which every backslash is doubled, as a JSON copy leaves them, and that never matched in more than 20 messages. A script that really means a backslash and an n, such as `/\\n/g` turning a `\n` the model wrote as text into a line break, is not flagged once it has matched.
- **Invalid patterns** (a script whose pattern does not compile does nothing, silently, in SillyTavern) are listed with the engine's error in the summary and the report.

### Reports and commands

- `/regexperf` shows the report in a popup. `/regexperf text` returns it as text. `/regexperf json` and `/regexperf csv` return data (JSON: the whole report, CSV: the table). The panel's JSON and CSV buttons copy the same to the clipboard. Copying works on a page opened over plain HTTP too (SillyTavern on a PC opened by its LAN address from a phone, say).
- `/regexperf reset` resets the stats. `/regexperf measure` runs "Measure on this chat". `/regexperf stress` runs "Stress-test patterns". `/regexperf off <script name>` turns a script off (exact name, else the only one containing it); another script sharing its find pattern stays on, and a script that is off already is said to be so.
- SillyTavern shows nothing of what a command typed in the chat box returns, so the outcomes of `reset`, `measure`, `stress` and `off` are toasts too (piped on, the result text is passed as before). An unknown argument (`/regexperf mesure`) shows the usage in a toast instead of opening the report.
- With **Show each script's cost in the Regex extension's list** (Limits, on by default) a chip after each script name in SillyTavern's own Regex drawer shows its total ms, share of all regex time and the marks of the table, so cost is visible while you reorder and toggle scripts. The chips are updated only while the list is on screen: with the Regex drawer closed they cost nothing.

### Limits and settings

- **Limits** holds the size limits of ③, ⑤ and ⑨, the compromise interval, ⑦'s and ⑧'s thresholds, and the switches for the lint, the Regex list's cost chips and the check of the scripts a character or a preset brings.
- **Check the scripts a character or a preset brings** (on by default): opening a character's chat or selecting a preset names, in a toast, the scripts it brings (also those not allowed yet) with an exponential backtracking risk ⑩ does not remove and those whose pattern does not compile, once per character or preset and set of scripts in a session. A script that can freeze the page is known before it is allowed.
- The options of a feature that is off are dimmed, with the feature named after them ("(③ off)"); they keep their own setting for when it is on again.
- "Reset settings" asks for confirmation first.
- A saved setting of the wrong kind or out of range (a hand-edited settings file, say) is repaired when the extension loads: the default, or the nearest value in range. The repairs are listed once in the console.
- "③ Key the cache by a hash of the input" (off by default) keeps a 64-bit hash instead of each input, about halving the memory; the cost is hashing every input, and two inputs of the same length and hash (once in billions with 64 bits) would share a result.
- The line above Limits shows ③'s and ⑨'s usage and, while it is on, ⑤'s (results stored for this chat; size of all chats against the limit).
- **Reset settings** turns every feature and limit back to its default. Whether the Limits, legend, tips and Lint sections are open is remembered.

## SillyTavern settings that help

- **User Settings → "# Msg. to Load"**: how many messages are rendered when a chat opens. 0 = all. 50–100 makes loading much faster.
- **User Settings → "Streaming FPS"**: screen updates per second while streaming. Every update runs all display regexes, so 10–15 reduces lag.

These two often do more than anything this extension does. When the measurement's verdict is "nothing can be felt", or regex is a few percent of the render, keep the extension for its profiler, lint and ⑨, and adjust these first.

## How it works

SillyTavern's regex engine compiles every pattern through `RegexProvider.instance.get()`. This extension wraps that method to
return a RegExp subclass with an instrumented `[Symbol.replace]`. `String.prototype.replace()` dispatches through that symbol, so
every script run passes through one place. The matching itself runs on a plain RegExp, keeping V8's fast path.
No SillyTavern core file is modified.

- Script info (every field of every script) is compared with SillyTavern's script lists once per burst of runs (a chat's print, a prompt, a
  streaming tick) and re-read only when something differs, so an edit, a switch or a preset change takes effect at once, also before
  SillyTavern's own events say so, and opening another chat or saving the settings costs nothing when the scripts are the same. When several
  scripts share a pattern, ③ and ⑥ apply only while their replacements and trim strings are the same.
- ②'s literal check runs once per input string: however many scripts look for the same literal, and however often a displayed message is re-rendered (the 256 most recent are remembered, or twice the chat's messages when that is more), each literal is scanned once.
- Run outside a display render, the regex editor's open Test Mode gets SillyTavern's own replace: it tries an unsaved copy of a script with the saved one's pattern.
- Streaming is only checked while a generation runs, so display scripts pay nothing for the check otherwise. A generation runs from
  `GENERATION_AFTER_COMMANDS` (a slash command typed in the chat box emits `GENERATION_STARTED` alone) until
  `GENERATION_ENDED`/`GENERATION_STOPPED`; a start that SillyTavern gives up on before it marks the page as generating
  (`body[data-generating]`: no backend connection, the server unreachable) ends after 3 s, and the stutter sampler counts frames
  only while that mark is there.
- Pipeline timing: SillyTavern's `messageFormatting()` runs, per message, BEFORE_REGEX hooks → regex scripts → AFTER_REGEX hooks → markdown fix-ups, quotes, showdown → AFTER_MARKDOWN hooks → name strip → DOMPurify. This extension's hooks sit at the stage boundaries (last of BEFORE_REGEX, first of AFTER_REGEX and AFTER_MARKDOWN), and `DOMPurify.sanitize()` is wrapped to recognize the `MESSAGE_SANITIZE` config only `messageFormatting()` uses. So one display render is timed in four parts (cache lookups / regex / markdown / sanitize). The output is untouched.
- ⑨'s key: a 64-bit hash of the text + the display scripts' version + the name, persona and group values + the depth rules + the message's placement (user / narrator / character / reasoning) + the markdown-related settings (auto-fix, encode tags, reasoning prefix/suffix, escape strings) + SillyTavern's version + the installed extensions and those turned off (Regex itself included) + the hooks other extensions have put between the regex scripts and markdown and the converter's showdown extensions (an extension can start after SillyTavern printed the last chat, and the HTML made before lacks what it does) + a result format number (raised by a release that changes how results are made, so older rows are made again). "Show names" applies after the stored HTML and is not in the key. A message where a script whose find pattern holds a macro such as `{{random}}` applied is not stored either, and nothing is while "Non-markdown strings" hold such a macro. During a generation only the streamed message is left alone; another message rendered meanwhile (scrolling up, an edit) is looked up and stored as usual.
- A ⑨ hit returns an empty text at BEFORE_REGEX, on which `getRegexedString()` runs no script at all (until 0.8.1 a placeholder went through every one: its find pattern's macros, the engine's cache, a replace; the warm re-render is a third faster without that). Each display script SillyTavern would have run on the message, by its placement and depth, is counted as a run skipped. This extension's AFTER_REGEX hook (the first) hands on a short placeholder, the markdown fix-ups run on three characters, a wrapper around the converter's `makeHtml` (showdown sets it as an own property of each `Converter`, so the instance SillyTavern uses is wrapped, and wrapped again when SillyTavern remakes it) passes that placeholder through unconverted, and AFTER_MARKDOWN swaps in the stored HTML. showdown's cost is largely per call rather than per character, so without this wrapper a hit would still pay most of the markdown stage. Every other `makeHtml` call (other extensions' converters included) passes through. The name strip runs as always, then DOMPurify, unless its result is kept (below).
- ⑨'s markdown conversions: inside the `makeHtml` wrapper, for the markdown stage of a display pass that is not served (the placeholder) and not streamed (the paragraph cache), the output is kept under a key of a hash of the input and its length, the converter instance, a counter that every call of its `addExtension`, `useExtension`, `removeExtension`, `setOption` and `setFlavor` raises, and the markdown settings of the ⑨ key. SillyTavern's exclusion extension evaluates the "Non-markdown strings" on every call: when they hold a macro nothing is kept. A showdown extension of another extension that reads state of its own is what the key cannot see: the first three conversions served in a session and 1 in 64 after are converted again and compared, and one difference turns the option off for the session, with a console warning. Volatile passes and the measurement keep nothing.
- ⑨'s sanitized HTML: DOMPurify's output depends on state as well as on its input (external media allowances, for one), so a kept result is served only under a key of everything that decides it: a hash of the input and its length, the config, DOMPurify's version, a counter that every call of its `addHook`, `removeHook(s)`, `removeAllHooks`, `setConfig` and `clearConfig` raises (wrapped when the extension loads), whether SillyTavern's hooks keep external media for the open character or group (`isExternalMediaAllowed()`: the global switch and the per-character overrides), and the hash of what the sanitizer makes of a fixed probe (a SillyTavern update that changes its hooks changes it). A result is the sanitizer's own output for exactly that input, so serving it cannot let through what the sanitizer removes. What no key can see is another extension's hook whose output follows state of its own, added before this extension loaded: the first three results served in a session and 1 in 64 after are sanitized again and compared, and one difference turns the option off for the session, with a console warning (until then a few renders can show the older output). The probe holds no external URL, so it never triggers SillyTavern's "external media blocked" toast; the toast of a message itself is shown when it is first sanitized, as before. Streaming passes, volatile passes and the measurement keep nothing.
- Incremental streaming (an option of ④'s compromise mode) applies only to scripts the pattern analyzer judges line-local, and a script's first three incremental runs are compared with a full run: the same self-verification principle as the fast path (⑥).
- The paragraph cache (an option of ④, with or without the compromise and with ④ off) works inside the `makeHtml` wrapper: the text is split at its last paragraph boundary (a blank line after a plain paragraph, a heading or a closed code fence, outside fences, HTML comments and open HTML tags, a tag's attributes included when they run over several lines, with an even number of backticks before it; lists, quotes and tables take the plain lines right after them along, as in showdown), and the kept HTML of the finished part is joined to the converted tail by one line break. showdown joins blocks with one line break, so that equals a whole conversion (compared on 22,500 random documents, line by line, with showdown and SillyTavern's converter options; only the `id` of a second heading with the same text can differ until the reply is finished). A message holding a reference-style link definition (`[id]: url`) is never split.
- The marker between the two HTML parts is taken out by this extension's own AFTER_MARKDOWN hook (the first to run), which remembers where it was; the `DOMPurify.sanitize` wrapper splits there and sanitizes the tail only, reusing the finished part's sanitized HTML. If another hook changed the finished part, the whole HTML is sanitized. The first three split renders are compared with whole ones.
- ⑤'s storage: one row per message in the `results` store of the IndexedDB database `regex_perf_kit`, keyed by the chat key (character avatar or group id + chat id) and the message's hash, length, placement and speaker; the row holds the whole ⑤/⑨ key, the HTML, its sanitized HTML with that one's key (with the option of ⑨ on), the time stored and an estimated size. A row made by an earlier version is replaced when its message is rendered. The hooks are synchronous and SillyTavern prints a chat before it emits CHAT_CHANGED, so a chat's rows are read into memory before that and the hooks look there only. Right before it prints a chat SillyTavern emits ITEMIZED_PROMPTS_LOADED and waits for its listeners: the rows are read there (500 ms at most; in a chat of 500 messages or more those of the messages about to be printed first and the rest a second later; without a wait while old results are being dropped), so the first render is served, also of the first chat after a page load and of one printed by "Auto-load Last Chat". The database is opened with the page. The first display pass and CHAT_CHANGED read too, for a chat printed another way. Stores reach memory at once and IndexedDB 200 ms later, in one transaction.
- ⑤'s limit: over the size for all chats, a key cursor over an `[at, n]` index (no rows read) deletes the rows stored longest ago down to 90% of the limit.
- ⑤ and renames: the rows stored under a chat's or a character's old name are deleted. When the browser is out of storage, the older half of the rows makes room; with none left, results are kept in memory only.
- ⑩, stopping early: every match holds the fixed text ② looks for, so none can begin after its last occurrence. The engine alone tries again from each character after it, over the rest of the text: a cost that grows with the square of what is left. Used for patterns with the `g` flag where more than 256 characters are left.
- ⑩, rewriting: only repeats whose branches are each a single character. Every branch takes one character, so the matches and groups are the same; where a class is not certain to match the same, the pattern stays as it is. The script itself is not changed, and ⑦ does not skip a pattern whose risk is gone this way.

## Caveats

- This extension runs arbitrary JS. All of it is in `index.js`; read it before installing. Nothing is sent anywhere.
- An error in this extension's code does not stop a message from being shown, sent or saved: that step is done as SillyTavern does it alone, and the panel's summary and the report show the count and the first error (the console has the first one too). At 20 errors the extension steps aside until the page is reloaded (the regex engine and the display pipeline run without it), with a toast.
- ⑤ writes the results kept in memory 200 ms later and once more when the tab is hidden or closed; a tab killed at that very moment can lose the last few, which are computed again next time. It stores in the browser's IndexedDB (site data of this SillyTavern address): chat files do not grow, and nothing is shared with another browser or device. "Clear saved results (this chat)" removes this chat's rows and what versions before 0.5.0 left in the chat file, and empties ⑨'s memory cache, which would store the same results again. Deleting or renaming a chat, a group chat or a character in SillyTavern deletes the rows stored under it too.
- ⑤ and ⑨ do not store a message that a script using `{{random}}`, `{{time}}`, `{{getvar}}` and the like **matched**, nor one whose matched text itself holds such a macro (its value may differ per render, so it is computed every time). Script changes, name, persona and group changes, message depth (min/max depth) and the markdown-related User Settings are picked up automatically.
- This extension's hooks sit at the stage boundaries (BEFORE_REGEX the last, AFTER_REGEX and AFTER_MARKDOWN the first). So the text ⑤ stores holds what the regex scripts made only, and another extension's AFTER_REGEX hook runs on a stored text once. The HTML ⑨ stores includes what other extensions' **AFTER_REGEX hooks** and **showdown extensions** did to that message; on a hit the AFTER_REGEX hooks see the three-character placeholder (AFTER_MARKDOWN hooks run again on a hit). Installing, deleting or switching an extension and updating SillyTavern change the key, so the results are made again; after changing an extension's own settings or updating it, press "Clear saved results" in the chat (it empties ⑨'s memory cache too).
- Long tasks among the stutter figures are counted only where `PerformanceObserver` offers them (Chromium-based browsers). The frame sampler works everywhere. The JSON report keeps the key `felt`.
- If a SillyTavern version has no `RegexProvider`, patching fails and the panel shows a warning (everything stays off, no side effects). If another extension had already replaced `RegexProvider.instance.get()`, or replaces it later, the panel and the console warn once.

## Development

```
npm install
npm test
```

- `npm test` lints with SillyTavern's ESLint rules, fuzzes the literal extractor (`extractNeedle`; it fails if the regex matches text the prefilter skipped), and compares no extension / the baseline commit (`BASELINE` in `tests/server.mjs`) / the working tree in headless Chrome on SillyTavern's real regex engine (`RegexProvider`/`runRegexScript`), its real MessageFormatter and the body of its `messageFormatting()`. What that body calls is a stand-in (`tests/harness/st/script.js`): the markdown converter (the identity by default, or, with `setConverter('para')`, one with showdown-like per-call cost, shaped like showdown's `Converter`), DOMPurify, the markdown fix-ups (identities), a small macro engine (`{{user}}`, `{{char}}`, `{{persona}}`, `{{group}}`, `{{random}}`; like SillyTavern's default engine, it unescapes `\{` and `\}`) and `getContext()`.
- The harness server sends cross-origin isolation headers so `performance.now()` has 5 µs resolution (otherwise 0.1 ms, which makes stage times noise).
- SillyTavern's files are downloaded at test time from the commits pinned in `tests/st-version.json` (one release, one staging; they are AGPL, so they are not part of this repository). `ST_REF=release npm test` picks the other one (default staging); set `CHROME_PATH` to choose the Chrome binary. The tests pin Chrome to en-US and `navigator.deviceMemory` to 8.
- `node tests/run-one.mjs <scenario>` runs one scenario on the working tree and prints its result. `BASELINE_COMMIT=<sha> npm run bench` makes the bench's "baseline" variant that commit, interleaved with the working tree.
- `npm run screenshots` regenerates the README's panel screenshots (`docs/`) from the harness.
- GitHub Actions runs the same tests against both pinned commits on every push to `main` and every pull request. `npm run bench -- --gate` fails when the warm re-render of a long chat is more than 10% slower than the previous commit's (`BASELINE_COMMIT`: the commit before the push or the pull request's base, `HEAD~1` locally; measured interleaved in the same run) or **more than 2% slower than no extension** (re-measured up to twice, as runners are noisy). Ratios differ by machine, so `tests/bench-baseline.json` (`npm run bench -- --update`) is printed for comparison only; plain `npm run bench` prints no extension / the baseline commit / the working tree.

# Changelog

## 0.14.0 — 2026-12-26

Why this release: the panel timed the regexes and said nothing of what they leave behind. A script that puts an 8,000-character status window into every message makes SillyTavern take three times as long to show it, and the panel called that "markdown". A review of the whole code in SillyTavern 1.15 to 1.20.1, area by area, also found that a status window whose fields are aligned with blanks can freeze the page for good, that message UIs of other extensions stayed raw while a reply streamed, that long chats got little of ③ and ⑤, and that the time saved was still said to be tens of times what it is.

### New

- "Measure on this chat" also renders the chat without any display script, and says what the scripts cost in all: how much of it is the regex stage, how much markdown and sanitizing of the text they add (or what they save there on the text they take out). In SillyTavern 1.20.1, a chat of 63 messages with a status window in every second one: 110 ms, 82 of them the scripts', 8 of those the regex stage. Where the added text is the cost, the verdict says that shorter templates or a "Max Depth" help more than a faster pattern.
- `+5k` marks a script that adds that much text to a message when it is shown (from 2,000 characters on average), in the table, the cost chips, the summary and the reports.
- ⑩ runs a third shape of pattern another way: fields such as `Name:\s*(.*)\n`, where the blanks before the value can go to either repeat. In a window that lacks its last line every way to divide them was tried: over 5 s for ten aligned fields, under 0.01 ms now, with the same result. Lint offers to save that form into the script where it can freeze the page, so that aligned blanks do no harm without this extension either. A script that froze the page of 0.13.0 this way, and that ⑪ keeps off since, runs again after the update.
- The time SillyTavern spends on the macros of a find pattern ("Macros in Find Regex") counts as the script's: it is spent for every message, also where the run is skipped. Twenty prompt scripts with that option over 600 messages took 134 ms per prompt (2.1 s with the old macro engine), shown as 0 until now. Lint finds the option on a pattern without a macro, and a pattern that looks for `{{user}}` with the option off and never matched; its buttons set the option.
- ④ lets a script that hides a block (`<plan>` to `</plan>`, replaced with nothing) go on while a reply streams: the block is gone as soon as it is closed, or never seen where the pattern takes an unfinished one too, instead of standing there until the end.
- The table has a Source column (global, preset, scoped), and the summary the time by source: whether a preset or a card just added is what costs.
- Lint finds scripts that write HTML into the messages SillyTavern saves (neither box ticked): the chat file and the prompts carry it, and ④ cannot rest the script. "Display only" ticks "Alter Chat Display" for it, after a question that says what becomes of the messages saved so far, and warns where the pattern finds something in its own HTML.
- "(all chats)" beside "Clear saved results (this chat)": empties ⑤'s storage, after a question that says how much there is. Until now that was possible chat by chat only.
- A script ⑪ turned off keeps the beginning of the text it hung on, to copy with its pattern; the hint about a slow chat names the script whose one run took most of the time; `/regexperf off` and `on` take every script the Regex extension lists; a click on one of the measurement's slowest messages scrolls to it.

### Fixes: what is shown

- A message UI another extension draws while the reply streams (TavernHelper's streaming views) got the text without the display scripts, as ④ rested them for every render of that message. Only SillyTavern's own updates of it rest now.
- An extension that ran an edited copy of a script (a preview with another replacement, say), or used the RegExp of a script's pattern for a replacement of its own, got what ③ and ⑥ kept of the script in the list. Only the runs SillyTavern makes of its lists are served now.
- A replacement whose letters stand between two groups (`$1char$2` for `<` and `>`) kept the old name after a rename.
- The streamed message was known by its number. When an earlier message was deleted meanwhile, the reply stayed without its display scripts; when another chat was opened, that chat's message with the number did. It is known by itself now.
- ④'s paragraph cache: a paragraph after inline code that names the `<code>` tag, a line that begins with `<%` or `<?`, a window that begins with `<style type="text/css">` and a link definition over two lines looked different until the reply was finished. In 31,000 random documents over 1.1 million updates none differs now.
- A "Continue" of a translated message that broke off with an error showed the old translation instead of the text that had arrived.
- Turning ⑦ off, or raising its limit, left the messages it had skipped raw until the chat was printed again.
- With trim strings, ⑥ read `$1{{char}}` as group 12 for a character called "2B", and stopped serving the script with a false warning.
- SillyTavern 1.15 to 1.18: a script with both boxes ticked was left out of the prompt of a request that another extension announced while a reply streamed, so what it hides was sent; a reply could be rendered once more after it was announced, which wiped what other extensions had put into it.
- The end of another extension's request, announced while a reply streams, was taken for the reply's: ④ stopped resting the scripts, and every update after it went into ⑨ and ⑤ (196 and 65 entries for one reply; 7 and 2 now).

### Fixes: freezes

- ⑪ did not watch, and the stress test passed, patterns that go over the same blanks again from every place: `(.*?)\s*<br>`, `(.*?)\s*\|`, `(.+?)\s{2,}(\S)`, `([^\n]*)\s*</status>`. One line of 3000 blanks in a reply froze the page for over 5 s, at every opening of the chat. Of 3,700 patterns without an exponential mark, variations of 835 realistic ones, none takes over 0.7 s on a text of up to 5000 characters without being watched now.
- The stress test passed patterns that do take long: of 835 realistic ones it names 29 more now. Its texts also hold what a pattern begins with, forbids (`(?!</x>)`) and repeats, windows with a line missing and forms left empty.
- The search with which lint and the order check confirm a finding froze the page for 20 s on a window with optional lines.
- Common harmless patterns are no longer marked, nor announced as a risk of the card that brings them: a lookahead that forbids what a repeat could take (`(?:(?!</b>)[\s\S])*`) is read now.
- With SillyTavern open in two tabs, a slow run that ended in one took away ⑪'s note of the run that hung the other. With ① off, ⑪ did not learn that a script had been slow.

### Fixes: ③, ④, ⑤ and ⑨

- ③ kept 3000 results: a prompt of 1000 messages and four scripts needs more, and then none was reused (0 hits; 31 ms per prompt, 10.5 ms with the 50,000 it keeps now). Its size counted a text once for every script that kept it, so twelve scripts over 1000 long messages came to 88 MB, over the limit; it is counted once now. And a prompt larger than the limits keeps what fits, instead of dropping each result right before it is asked for again: 6000 messages and five scripts that change each of them, 190 ms per prompt before, 60 ms now, 84 ms with ③ off. With ④ off it kept every state of a growing reply, 64 MB after one long reply. The last state stays, for each of several answers.
- ④'s paragraph cache did nothing for a reply in a tag HTML does not know, as some presets write (`<content>`), or with one stray backtick: 1.8 s of converting for a long reply, 0.7 s now. With a heading that repeats, any second one in Korean, Japanese or Chinese, it made each update 30 to 50% slower than SillyTavern alone, and a list under such a heading, or one with full-width blanks, could turn it off for the rest of the reply.
- ⑤ lost the results of a page that was reloaded right after they were made: 0 of 20 kept, 20 now (Chrome can still drop the first write in a while). And it did not store those of reasoning.
- ⑤: a chat of 6000 messages loaded whole was not served at all, and a long group chat opened again waited 0.3 s for rows that ⑨ had made needless. A database that does not answer held up every chat for 0.5 s; it is waited for once.
- ⑤ kept texts that other extensions format under a message's number, every state of them while they grew (703 rows, 9 MB, for one card). They are not stored any more, and ⑨ keeps the last state of each.
- Chats deleted while ⑤ is off left their results in the browser.
- A phone that opens the PC's SillyTavern in the home network got a PC's limits (64 MB for ③, 32 MB for ⑨): Chromium tells a page over plain HTTP nothing of the device's memory. A phone or a tablet that does not say counts as one of 4 GB now.
- ⑤ and ⑨ keep a result when a name, the persona or the group changes, unless a script or a match on that message holds one of their macros, or another extension has a hook between the regex scripts and markdown. Until now an edit of the persona's description made the stored results of every chat useless: of 60 messages printed again after one, 0 were served, 58 are now.

### Fixes: figures and advice

- The time ② saved was put at the average of all runs. The engine gives up most texts it skips just as fast, so it is put at the runs that found nothing: 34 to 70 times less in the chats measured. Where the engine is not as fast (a pattern that begins with "anything", `[\s\S]*?</think>`) and no such run was timed, the figure says "or more".
- With "Adaptive" a run that took seconds was in no figure, as only 1 in 64 is counted. A run over 50 ms always is, and the figures are full again when the share of regex grows.
- Shares and the "slowest" lines are over the scripts in use, not over those turned off, deleted or tripped by ⑧ since. Reading the scripts, once after each change, no longer counts as regex time.
- In a group chat the scripts of a member's card were said to be not in use between its turns, as SillyTavern lists them only while the character writes: their rows were dimmed, and the shares, the slowest script and the order conflicts left them out.
- SillyTavern's Regex extension turned off, scripts it does not allow yet, and patterns another extension runs are named as such instead of being taken for scripts that find nothing.
- SillyTavern 1.15 to 1.17: a chat printed right after a reply was said to have rendered as long as the reply streamed ("Rendering this chat took 8.0 s" for 0.2 s). Figures that need the hooks of 1.19 are not shown below it, and the fields that do nothing there are locked.
- Requests that are no replies (an impersonation, one of TavernHelper's) no longer replace "Last reply's prompt and save", and a request that another extension makes right before a reply (Guided Generations) no longer empties it.
- "Possible order conflict" was reported against a script that strips the thinking whenever a later script's tag stood in the thinking only, and nothing where a script takes `</think>` out before the one that strips everything up to it, which leaves the thinking in the chat.
- A script ⑧ or ⑪ keeps off stayed off when it was turned on with the power button or `/regexperf on`, which said that it was on. An order conflict was named no more once any other script was turned off or edited, though it was still there.
- A script whose name is a number broke the name filter, sorting by name and `/regexperf off`. "Reset stats" removed the `off` chip of a script ⑪ keeps off, and ⑪'s toast gave the message's number in whatever chat was open; it names the chat now. The advice named "# Msg. to Load" where it was as low as advised.
- The verdict said that regex is not the cost of a chat where it was 22 to 49% of the render; from 20% on it names the table's top scripts.

### Cleanup

- One function decides which warnings a script gets, for the table, the chips and the reports, which had drifted apart; one expands a replacement, for ⑥ and for the check of it. Removed: the option to key ③ by a hash of the input (it was to halve the memory; a text is counted once now, and the memory in use was the same with it), the second bookkeeping of the streamed message, the list of void tags and the backtick rule of the paragraph cache.
- Both READMEs are checked against the code again, sentence by sentence.

### Tests

- 88 new or rewritten cases, 80 of which fail on 0.13.0 (the others guard the new code), and 44 more hand-checked patterns for the analyzer and ⑩, whose third shape the fuzz test compares with the engine's own runs.
- Checked in SillyTavern 1.20.1 and 1.18.0 themselves: 50 steps of a session (streamed, stopped and broken replies, swipes, edits, renames, groups, scripts toggled and edited, the page loaded again), in 1.20.1 with three sets of settings, each step compared with SillyTavern without the extension: what is shown, saved and sent is the same.

## 0.13.0 — 2026-12-24

Why this release: two reviews of the whole code, checked in SillyTavern 1.20.1 itself, found that the figures were often better than what the extension does (time saved, the measurement in a long chat), that a script whose find pattern holds a changing macro could show another script's result or shut the extension down, and that the backtracking mark missed common status windows while it flagged harmless lists.

### New

- `↻` marks a script whose changing macro (`{{random}}`, `{{getvar}}`, ...) kept messages out of ⑤ and ⑨, with the macros and the count: such messages are formatted in full every time, and nothing said why the caches did not help.
- A script that is off can be turned back on where it was turned off: the power button in its dimmed row, and `/regexperf on <script name>`.
- "Measure on this chat" says how both times differ from the measurement before it, so an edit of a script can be judged at once.
- "Last reply on screen": how often a reply was formatted while it streamed, what each time cost, and its share of the time the reply took. From 25% on it suggests a lower "Streaming FPS". Lag while streaming could not be told from the other renders until now.
- Lint finds a repeated choice between characters, `(.|\s)*`, and saves the class ⑩ runs instead into the script, so that it is safe where this extension is not installed.
- ⑪ also watches runs of patterns without a mark that have several repeats to share a long text, such as `\s*(.*?)\s*`. A reply that ends in thousands of blanks is enough to freeze those.

### Fixes: what is shown

- A find pattern with a chat variable raised an internal error for every message after a switch between a chat that sets the variable and one that does not. At the 20th the extension stepped aside until the page was reloaded.
- A display script whose find pattern holds a changing macro could be taken for another one with `{{user}}` or `{{char}}` in it: ③ kept its result, ⑨ and ⑤ its old formatting. Nothing is kept of such runs now, and each such script has a row of its own. One that did not compile when the scripts were read was left out of the caches' keys and listed as invalid while it worked.
- Reading the scripts could freeze the page for 20 s on a pattern with five macros, and ran the macros of find patterns, also of a card's scripts that were not allowed.
- ④'s paragraph cache: a block that showdown converts inside another conversion (`<div markdown="1">`) lost the finished paragraphs in the live view, and a table right after a list item or a line of full-width blanks split differently until the reply was finished. A finished part is now taken out of a conversion of the whole text, which checks the split each time it grows.
- ④, compromise mode: a script that trims the end of the text glued the line being written to the paragraph before it. The scripts see that more text follows now.
- A reply whose stream broke off was rendered once more after SillyTavern had announced it, which wiped what other extensions had added to it.
- Another extension's slow GENERATION_ENDED listener (one that makes an image, say) ended the next reply's generation for this extension: ④ stopped resting the scripts, and ⑤ and ⑨ stored every streaming update.
- With "Auto-save Message Edits", ⑤ and ⑨ stored a result for every key typed into the editor of a message or of its reasoning.
- SillyTavern 1.15 to 1.18: ④ rested the display scripts for every message rendered during a stream, and left them raw after it, as it did a reply cut off by an error.

### Fixes: figures and advice

- The time saved counted a script's first runs, in which the browser compiles its pattern, and so claimed more than SillyTavern alone would have spent: 22 to 28 ms for a first print whose regex stage takes it 16 to 17 ms. They are left out now (1 to 2 ms there; the stage takes 12).
- "Measure on this chat" rendered the messages SillyTavern does not show: with 1000 messages of which 100 are loaded, it reported no saving and advised turning the features off. It renders those on screen, both ways in turns, three times, as SillyTavern prints them (the features-off pass took twice as long as SillyTavern alone does); it shows translated reasoning as SillyTavern does, puts chat variables back, no longer erases what the page ran meanwhile, and ends when a reply starts to stream.
- The measurement froze the page on a script that ② keeps from running, and ⑪ then turned that script off. ② stays in the features-off pass where a run could take long.
- The verdict blamed the features for a difference of 2%, and without the MessageFormatter hooks cleared regex when it was the whole cost.
- The bar and its advice counted the updates ④ rested as full renders, so the regex share came out several times too low, and called what was left after the savings "what ②③④⑥ can save".
- "Last reply's prompt and save" showed the figures of another extension's quiet request.
- A script whose replacement was edited kept the old one's figures, and the panel went on blaming it. Advice names scripts in use only.
- The stutter counters took the time a tab was hidden for a freeze, and counted only the last 512 renders of a long task.
- A row's stopwatch showed 0 ms for scripts that never format the display; it is not offered there. ⚡ jumped to the wrong message when an earlier one had been deleted since the table was drawn. A cost chip stood on a script that is off, and ⑨'s usage counted every message up to three times. The row of a script ⑪ keeps off disappeared when it was turned off there.
- On a Korean Windows the table drew the backslash of `\n` as `₩`. It uses SillyTavern's own monospace font now.
- The memory limits and the sampling that depend on the device were saved into SillyTavern's settings file, so the first device to open it decided for all. They are saved only once you change them (values that were such a default are dropped once).

### Fixes: backtracking, lint and conflicts

- The mark is no longer a set of rules about neighbours: a repeat is exponential when it can read one text in two ways, and both ways are now read side by side. It finds lists in lists (`(?:\w+(?:\s\w+)*\n)+`), rounds that end in an optional group (`(?:\s*\[[^\]]+\](?:\n|<br>)?)+`), patterns that repeat `Label:\s*(.*)\n` (24 fields take 1 to 2 s on a reply of 411 characters, twice as long with every field more), and the search for a repeated passage (`(.{20,})[\s\S]*?\1`). It leaves alone lists, quotes and tables read line by line (`(?:^>.*\n?)+`), and repeated tags, attributes and bracketed blocks. Of 539 realistic patterns 61 lose a wrong mark and 12 gain a right one; checked against a separate program on 849, none that is exponential goes without.
- The stress test passed patterns that freeze the page: its texts gave only one repeat something to share, took a backreference for nothing, and stopped after the first 60. It also named patterns for texts ② would not let through.
- Lint "missing g" flagged scripts that insert at one place, such as `(?=[^_])`; adding g there made them insert before every character.
- A block the earlier script took as a whole was called a possible conflict on long messages. Between a script that changes the saved text and one that changes what is shown or sent, the advice was to swap them, which changes nothing.
- The report advised replacing `(?:\*|_|~)+` by `[\s\S]`; it names the class of the branches now.
- The check of a character's or a preset's scripts warned only after SillyTavern had asked to allow them and printed the chat with them. It comes first now, and names each script once.
- ⑪ cannot work in Safari and on iOS, where the worker writes no note while the page hangs. The descriptions say so, and the toast promises nothing there.

### Speed

- ③, ⑥, ⑨ and ⑤ apply to replacements such as `<font color=$1>` and `{hp:$1}`; they were treated like `{{random}}`. Each match is checked instead. `{{newline}}` and `{{noop}}`, which never change, no longer keep a script out either.

### Cleanup

- Removed: the pairwise comparison of patterns with changing macros, the analyzer's rules about what follows what, code that could not run, and fallbacks for SillyTavern versions the extension does not support. Comments that contradicted the code are corrected.
- The Korean texts are in one style again, and both READMEs are checked against the code: installing by address first (a copied folder is never updated), what "Also clean up extension data" removes, SillyTavern's own option names.

### Tests

- 49 new cases, 47 of which fail on 0.12.0 (the other two guard the new code), and 48 more hand-checked patterns for the analyzer. Each test has a browser storage of its own, so a page of the one before no longer holds ⑤'s database. The staging branch is pinned to its newest commit.

## 0.12.0 — 2026-12-22

Why this release: a pattern that backtracks without end froze the page whenever its chat opened, and nothing here could help. ⑧ counts runs that have ended, the backtracking mark reads a pattern's shape only, and a preset's scripts were not looked at.

### New

- ⑪ Freeze guard (on by default): a worker watches the runs of scripts with a backtracking risk or an earlier run over 50 ms. When one has not come back after 3 s and the tab is closed, the script is off from the next load on, with a toast that names it and the message, until Undo or an edit of its pattern. The other scripts run as before.
- "Stress-test patterns" (and `/regexperf stress`): runs the pattern of every script that is on in a worker, on texts of 24 to 5000 characters made to make it backtrack, and names those that take over 500 ms. It finds patterns the static mark misses (`.*a.*b`), and the mark's explanation says when a test did not confirm it. The table and the cost chips show `stress`.
- The check of a character's scripts looks at a preset's too, when a chat opens and when another preset is selected.

### Fixes: what is shown

- Hidden messages with SillyTavern 1.20.1, which counts a depth for them: ⑨ and ⑤ took them to have none, so a hidden message kept its old display after it crossed a script's min or max depth.
- ⑤'s results outlived a SillyTavern update and a newly installed extension, and old messages kept the HTML made before. SillyTavern's version, the installed extensions, the hooks they put between the regex scripts and markdown and their showdown extensions are part of the key now (rows stored until now are made again once).
- ⑨ and ⑤ kept serving the HTML of the old value while "Non-markdown strings" held a macro such as `{{getglobalvar::x}}`. Nothing is kept then.
- A find pattern with a macro inside a macro (`{{getvar::{{char}}_tag}}`, `{{if}}` blocks) could get another script's replacement once its value made the two patterns equal, as could two scripts with changing macros, and one with an escaped brace.
- A script whose find pattern does not compile until a variable is set (`{{getvar::x}}`) did not apply to messages shown before, as ⑨ and ⑤ had kept them without it.
- Another extension that formats a text of its own from an AFTER_REGEX hook got it back unformatted while a stored result was shown. One that formats a whole message there turned the message on screen into "rpk".
- While a reply streamed that repeats a heading, ④'s paragraph cache gave the second one the first one's id (`one` for `one-1`), and one line break was lost where a script took out a block that had closed and a comment followed.
- ⑥ took a named group called `char`, `user`, `bot` or `group` for SillyTavern's name marker: the script lost its fast path, with a false "disagreed with SillyTavern" warning.

### Fixes: freezes and the backtracking mark

- Patterns with a full-width separator (`【(?:.*?。)+】`) or a counted repeat (`(\w+\s?){1,10}:`) got no backtracking mark, and the lint's search for a second match froze the page on them where SillyTavern alone did not. The analyzer reads the pattern's own characters (an emoji as the two it is without the `u` flag), counted repeats, optional items between two repeats, a choice inside a round (`<a(?:\s\w+=(?:"[^"]*"|\S+))*>`), backreferences, and lookarounds. A pattern too large to read to the end is no longer taken as safe.
- The searches SillyTavern does not make (the lint's, and the run that confirms an order conflict) no longer rely on that mark alone: they are left out for a pattern with too many ways through. In 50,000 random patterns none of them took long. An order conflict that could not be confirmed is called a possible one.
- Harmless loops at the end of a pattern, with nothing after them that can fail (`(\s*\n)+`), are no longer called exponential.

### Fixes: ⑤

- The first chat opened after a page load was usually not served, as the database was opened and counted too late, and with "Auto-load Last Chat" never: the hooks were not in place yet. The rows are now read when SillyTavern announces the chat it is about to print, which it waits for. In SillyTavern 1.20.1 with 60 messages auto-loaded: 0 of 60 served before, 60 now, and the print takes 70 to 123 ms instead of 182 to 228 ms.
- A chat of 500 messages or more opens with the rows of the messages it shows; the rest are read a second later. Reading takes about 0.1 ms a row. In SillyTavern 1.20.1 with 3000 messages the chat is on screen about 175 ms after it is fetched, 275 ms without the extension. A chat opened while old results are being dropped does not wait for that.
- A chat left and opened again within a moment had its new rows counted twice.
- After the database was closed while its rows were being counted (another tab deleting it), nothing was stored for the rest of the session.

### Fixes: figures and panel

- The time ② saved counted the replacement, which a run without a match never makes: with a slow macro in it the figure was hundreds of times too high.
- "Renders shown from stored HTML … saved" is the time those renders took when they were made, not the average of whichever renders were made since, and shows also when every render was served.
- ① Adaptive sampling reported 0 runs for a script's first 33 runs. It samples display runs only, after a script's first 64.
- "Last reply's prompt and save" left out nothing of a streamed reply: each update's runs on the growing text were counted. They are not now.
- An e-mail address in a message (`<a@b.c>`), whose letters showdown encodes at random, turned the reuse of markdown conversions off for the session with a false warning.
- Order conflicts are found past scripts in between that leave the text alone.
- A row's stopwatch charged tens of ms to scripts that cost nothing: it renders each message with and without the script in turns, up to three times, and takes the fastest.
- "Measure on this chat" held up timers, network answers and a chat being opened until its end.
- The table's badges (⚡, `off`) were cut off beside a long script name and could not be clicked. In a narrow panel they wrap below the name.
- ⚡ follows its message when an earlier one is deleted; it used to jump to another message.
- Lint finds `$<name>` with a misspelled group name.
- `/regexperf off "Name"` takes the quotes, and shows one toast instead of two. The report counted every result ⑤ stored twice. The cost chips no longer say "0 ms" for a script that was never timed. The pipeline bar shows the percentage first where its label is cut. The lint popup wraps long patterns, so the change is in view.
- Without the MessageFormatter hooks (SillyTavern 1.15 to 1.18) the name-macro options of ③ and ⑥ work; they were shown as locked.

### Speed

- ⑨'s limit of 2000 counts messages again. Since the sanitized HTML and the markdown conversions are kept with it, it held about 666, and a longer chat got no reuse at all with ⑤ off.
- SillyTavern's context is built once for a chat's print instead of once for every message, and a group's member names are looked up without a search through all characters.

### Cleanup

- Removed: the 16 ms polling for the next chat's id, the bypass branch for stored HTML in the profiler, three copies of ⑨'s store-and-trim code, unused exports of the fuzz test's stubs. Comments that described the behaviour before 0.9.0 are corrected.

### Tests

- 38 new cases (243); those for the fixes above fail on the code before them. The pinned release is SillyTavern 1.20.1. The backtracking analyzer has 75 more hand-checked patterns.

## 0.11.0 — 2026-12-20

Why this release: editing a display script, renaming or changing a markdown setting makes every message's ⑨ key new, and SillyTavern prints the whole chat again. With the sanitized HTML reused since 0.10.0, showdown converting every message again was most of what that reprint cost, though most messages come out of the regex scripts as before.

### Speed

- ⑨ "Also reuse the markdown conversion" (on by default): the conversion of a text is kept with ⑨'s HTML, within ⑨'s limits, under a key of the text, the converter and every change made to it through its API, and the markdown settings. Only the messages whose text changed are converted again. A chat of 100 messages printed again after an edit that changes 10 of them, with the real showdown and DOMPurify: 179 ms without the extension, 93 ms with 0.10.0, 35 ms now.
- Checked like the sanitized HTML: the first three conversions served in a session and 1 in 64 after are converted again and compared; one difference (a showdown extension reading state of its own) turns it off for the session, with a console warning. Nothing is kept while SillyTavern's "Non-markdown strings" hold a macro, which its exclusion extension evaluates on every call.

### Tests

- 1 new case (205). The converter stand-in of the harness takes extensions.

## 0.10.0 — 2026-12-20

Why this release: measured with the real showdown and DOMPurify instead of the harness's stand-ins, 87% of a chat reopened from ⑤ was DOMPurify, which this extension had left to run on every render.

### Speed

- ⑨ "Also reuse the sanitized HTML" (on by default): the sanitized HTML is kept with ⑨'s HTML, within ⑨'s limits, and saved in ⑤'s rows, then served instead of sanitizing again. A chat of 100 messages reopened on a fresh page: 242 ms without the extension, 126 ms with 0.9.0, 19 ms now. Rows of ⑤ hold the sanitized HTML too, so the same storage limit keeps about half as many messages.

### Safety of the kept result

- It is served only under a key of everything DOMPurify's output depends on: the input, the config, DOMPurify's version, every change to its hooks or config through its API, whether external media is allowed for the open character or group, and what the hooks make of a fixed probe (so a SillyTavern update that changes them makes everything anew). A kept result is the sanitizer's own output for that exact input.
- A hook of another extension whose output follows state of its own cannot be seen by any key: the first three results served in a session and 1 in 64 after are compared with DOMPurify's own; one difference turns the option off for the session, with a console warning. The panel's line on stored HTML says how often sanitizing was reused, and when it stopped.
- Until 0.9.0 the README said sanitizing was not skipped on purpose; the reason given (external media allowances) is part of the key now.

### Tests

- 1 new case (204). The DOMPurify stand-in of the harness takes hooks.

## 0.9.0 — 2026-12-20

Why this release: the regex stage was no longer where a long chat spent its time. Streaming converted and sanitized the whole reply on every update, opening a chat computed its first render even with every result stored, and a render served from a stored result still went through every script.

### Speed

- Streaming: the paragraph cache works in the default mode (④ resting the display scripts), without the compromise and with ④ off, for the reply and its reasoning. SillyTavern formats the whole reply on every update; markdown and the sanitizer now see the paragraph being written only, so an update late in a long reply no longer costs more than one early on. A 5300-character reply in 221 updates: 252 ms → 86 ms of formatting, the last 50 updates 1.60 ms → 0.46 ms each (harness converter; real showdown and DOMPurify cost more per character, so the saving grows). Its self-check (the first three split renders compared with whole ones) and its fallback are as before.
- Opening a chat: ⑤ starts reading the chat's stored results as soon as SillyTavern sets the next chat's id, while it fetches the chat file, instead of at the first render. Both of SillyTavern's paths set the id after `clearChat()`, so until now the first render after opening a chat was always computed and only the next one served. A chat of 120 messages opened on a fresh page: 104 ms → 28 ms for its first render (76 ms without the extension).
- A render served from ⑨ or ⑤ hands the regex stage an empty text, on which SillyTavern runs no script. A placeholder used to go through every display script: its find pattern's macros, the engine's cache, a replace. The skipped runs are counted in the hook, per script, by the placement and depth SillyTavern would have used. Warm re-render of the benchmark chat: 25.3 ms → 16.9 ms (0.67 of 0.8.1, 0.33 of no extension).

### Reports

- The JSON rows have `bypassed`: the runs a stored result stood in for, per script.

### Tests

- 3 new cases (203) and two new checks in the chat-switch case, all failing on 0.8.1. The test of a throw between the hooks throws where a served render can still throw.

## 0.8.1 — 2026-12-20

Why this release: with some scripts the extension froze the page, or slowed it down, where SillyTavern alone did not. Two of its own checks ran a script's pattern on text or at places SillyTavern never runs it on.

### Freezes

- Lint "missing g" searched the rest of a message after the first match of every script without `g`, on every matched run, until it had found three. SillyTavern stops at the first match. A nested quantifier such as `/(\w+\s?)+:/` matched at once in SillyTavern and backtracked without end in that search: the page froze (100 messages: 1.1 ms without the extension, no end with it). A pattern that begins with an unbounded repeat (`/[\s\S]*?<\/thinking>/`) ran over the rest once for every character after the match: the save path of 100 such messages took 25 ms instead of 0.4 ms.
- The order-conflict check ran the later script's pattern on the earlier script's input, which SillyTavern never does. With a nested quantifier the page froze (100 messages: 4.7 ms without the extension, no end with it).
- Both now run a pattern only when the analyzer finds no backtracking risk in the form it runs in (⑩'s, where that removes the risk) and it does not begin with an unbounded repeat. The search for a second match looks at a script's first 16 matched runs only. A conflict that is not verified says so: "match not verified: a long input, or a pattern too costly to run again".
- "Measure on this chat" ran its features-off pass without ⑩: a pattern ⑩ makes safe (`/<a>(.|\s)*<\/a>/`) froze the page the measurement was asked on. ⑩'s rewrite of such a pattern stays on in that pass; its early stop is still measured as a saving.

### Memory

- ②'s cache of literal answers kept every text a display pass made, one per script that changed it, up to twice the chat's length, outside every limit: 11 MB of heap in a 1000-message chat of 4000 characters each with ③, ⑤ and ⑨ off (with ③ on, its entries hold the same texts). It now holds at most 8 MB (2 / 4 MB on devices reporting 2 / 4 GB).

### Tests

- 2 new cases (200). Both fail on 0.8.0: the first in 0.8 s instead of freezing, the second in 5.4 s.

## 0.8.0 — 2026-12-18

Why this release: a third full review, by four reviewers reading the code fresh, found results that could differ from SillyTavern's in rarer setups; and the prompt SillyTavern builds for every reply still ran the name-macro scripts on every message.

### Speed

- ③ and ⑥ cover the scripts whose replacement uses `{{user}}`, `{{char}}`, `{{persona}}` or `{{group}}` outside display renders too: the prompt of every reply, world info, a saved message. In a long chat the "Alter Outgoing Prompt" scripts are not computed again from the second reply on: 400 messages, two such scripts, 13.2 ms → 1.0 ms per prompt. A trim string with one of these macros stays out (its `{{char}}` can be a `/sendas` name there).

### Measurements

- The summary, the text report and the JSON (`generation`) show the last reply's prompt and save: the regex time and runs, what ② and ③ avoided, and the slowest script.
- The estimated time saved valued every run ⑤, ⑨ or ④ stood in for at the script's average run, though ② would have skipped most of them: they count with the share that ran.
- Sampling timed every 8th (64th) run: a script that alternates between two kinds of input (a reply's reasoning and its body) was timed on one kind only. The timed runs are spread by the golden ratio.
- A text with escaped braces could mark a script that never matched as matched, which hid it from the "never matched" advice. ⑩'s search for the last start and ④'s check against a full run are counted where they belong (the first in the run, the second not).

### Results

- A find pattern with a macro (`{{persona}}`, `{{random}}`, `{{getvar}}`) that compiled to another script's pattern got that script's replacement from ③ or ⑥. A pattern with names only is read again when the persona or the group changes, not only after a rename; one whose value changes per run keeps nothing for the scripts it can collide with.
- A persona description that gained `{{random}}` or `{{time}}` while the page was open kept the first value for `{{persona}}` in replacements.
- ⑩ rewrote repeated choices inside a modifier group (`(?s:(.|\n)*?)`, `(?i:…)`) with the pattern's own flags: 77 of 12,000 random patterns of that kind gave another result.
- A brace quantifier longer than 24 characters was read as text, so ② could skip a script that matches. A pattern nested deeper than the analysers' stack stopped the extension after 20 errors; it runs unanalysed now.
- A legacy marker split around a group (`<us$1` with "er>") kept the old name in ③ after a rename while ⑥ was off. A trim string that is not text (an edited or imported script) gave another result on ⑥.
- Another extension's AFTER_REGEX hook ordered before 0 was applied twice to a ⑤ text served again. The extension's hooks sit at the stage boundaries now (BEFORE_REGEX the last, AFTER_REGEX and AFTER_MARKDOWN the first), and turning an extension on or off makes ⑤ and ⑨ results again. "Show names" is no longer part of their key (it applies after them), and a result format number is.

### Use

- A character's scripts are checked when its chat opens, also before they are allowed: a toast names a pattern with an exponential backtracking risk ⑩ does not remove and one that does not compile, once per character in a session (Limits, on by default).
- `/regexperf reset`, `measure` and `off` typed in the chat box showed nothing: SillyTavern drops a command's result there. The outcome is a toast too, and an unknown argument says so instead of opening the report. The argument help showed "off" without its `<script name>`.
- "Measure automatically when a chat opens" measured again whenever a script was toggled or edited (SillyTavern prints the chat again); now only when another chat opens.
- Lint "double escapes" offered to "fix" `/\\n/g`, a common script that turns a `\n` written as text into a line break. It is shown only for a pattern that never matched in 20 messages.
- A CSV cell starting with `=`, `+`, `-` or `@` (a script name from a card) is kept as text, not run as a spreadsheet formula.
- The table's sticky header let the rows show through, a sortable column showed the help cursor, keyboard focus could move to another script's button after a redraw, and a cost chip kept an edited pattern's old cost.

### Tests

- 20 new cases (198). 13 of the 15 for the fixes fail on 0.7.0; the other two cover a profile where 0.7.0 already gave the right result.

## 0.7.0 — 2026-12-17

Why this release: two common shapes of pattern still cost far more than they had to, up to a frozen page.

### Speed

- ⑩ Slow patterns: a pattern that begins with an unbounded repeat (`[\s\S]*<\/think>`) stops after the last place a match can begin at. On 8,000 characters after the last match it took 50.9 ms, and takes 0.01 ms; on 30,000, 565 ms and 0.03 ms.
- ⑩ A repeated choice between single characters (`(.|\s)*`, `([^<]|\n)*`) runs as one character class. Where the rest of the pattern did not match, its time doubled with every character two branches can take. ⑦ no longer skips such a pattern, and its badge says that the risk is gone.

### Fixes

- ⑤ kept the results stored under a chat's, a group chat's or a character's old name after a rename, until the size limit pushed them out.
- When the browser was out of storage, ⑤ counted results that were never written, and tried again at every render. The older half of the rows makes room now; with none left, results are kept in memory only and the panel says so.
- SillyTavern's extension manager can clean up after the extension: its settings and ⑤'s database stayed in the browser.

### Tests

- A fuzzer compares ⑩ with the engine itself, match by match with places and groups. 5 new cases (178). The tests find Chrome or Edge on Windows by themselves, and the pinned SillyTavern commits are today's release and staging.

## 0.6.2 — 2026-12-16

Why this release: a second full review, run against SillyTavern's own engine and its real markdown converter. It found a few more places where the result differed from SillyTavern's, costs that a long reply left behind, and advice in the panel that contradicted its own figures.

### Results

- `/regex` with a card's script that is not allowed, whose pattern a global script has too: each could get the other's replacement, in the chat as well. Scripts that are not allowed are part of the script info now.
- `{{persona}}` is the persona description with its own macros evaluated: with a `{{random}}` or `{{time}}` in it, ③, ⑤, ⑥ and ⑨ kept the first value.
- Switching SillyTavern's macro engine while the page is open left results of the other engine on screen (they differ on `\{`).
- ④ ran a display script that shares its pattern with a prompt script in every update, and with the compromise formatted the finished lines twice. A reply that ended in an error under the compromise kept its last lines raw.
- ④ paragraph cache: a plain line after a list item, a quote or a table belongs to it, a fence closes on its own marker only and not on the line after it opened, and a closing tag that is not the innermost one's ends all splitting. 36 of 2,500 random documents differed from showdown's whole conversion while streaming; none of 22,500 does now.
- ② could skip a run that would have matched where a pattern with the u flag makes an emoji written as two escapes optional (`\uD83D\uDE00?`). Octal, `\c` and `\k` escapes are read as the regex engine reads them.

### Speed

- While a reply streamed, the scripts that change the chat itself (neither "Alter Chat Display" nor "Alter Outgoing Prompt") left a result in ③ for every update. A long reply filled all 3,000 places, and the next prompt ran every script on every message again. Only the last state is kept.
- The Matched column ran the pattern a second time when nothing had changed.
- The scripts are compared with SillyTavern's lists once per burst of runs, and read again only when one differs, not at every saved setting and opened chat.
- ⑤ off reads and keeps nothing, and without the MessageFormatter hooks its database is not created. A text stored while ⑨ was off is replaced by its HTML once ⑨ is on.

### Panel

- Turning a script off, a lint fix and ⑧'s Undo print the chat again when the script shows in it, as SillyTavern's own switch does: the messages kept their old look until something else printed them.
- The advice (slowest, never matched, order conflicts) and the off button are for scripts in use; the row of one turned off, edited or removed is dimmed. A script whose matches all came from stored results was called "never matched", and swapping two scripts did not clear their conflict. A script that formats a block before another one cleans up its tags is no conflict.
- "Measure on this chat" counted as long runs for ⑧ and could turn a script off. It keeps nothing when the same chat is printed again or grows meanwhile. Its verdict said "the regex stage is not the cost" of a chat that was 97% regex, and "costs nothing" of a run that got slower.
- The time a chat took to open included what was rendered just before (2.7 s for 0.1 s after a streamed reply), and the hint about "# Msg. to Load" could follow from it.
- ⑤'s usage counted the rows of a chat twice when the open chat was deleted, and could delete other chats' rows for it.
- The time saved counts the runs that ⑨ and ⑤ saved, and ⑤'s renders no longer show as ⑨'s.
- "Reset stats" let a script ⑧ had turned off run again without saying so. It stays off, and has its row with ① off too. Undo and Open script in the toast look like controls and can be reached with Tab.
- ⚡ names its message in the chat the spike happened in only; in another chat it jumped to the message with the same number.
- The lint no longer offers one fix for scripts that write the same pattern differently, takes a pattern for a JSON copy only when every backslash in it is doubled, and does not write over an edit made after the list was drawn. Patterns such as `(?:.*\n)+` are no longer called exponential.
- `/regexperf off` with the name of a script that is off already says so, instead of turning off the next one whose name contains it.
- The keyboard's place in the table survives its redraws, the panel follows a script switched off elsewhere, the table's sticky title stays readable on see-through themes, and in a narrow list the cost chip is cut before the script's name (its tooltip has the whole text).
- The Korean texts are rewritten in one style, with SillyTavern's own Korean names for its settings.

### Code

- One pattern parser, walked by the literal extractor, the backtracking analyzer and the line-local check, in place of two parsers and a scan of the source. One flag for the hooks (all their stages came in 1.19.0). Gone: fallbacks for SillyTavern versions before 1.15.0, on which the extension only shows its warning, and the script info's own change events.

### Tests

- 26 cases (173): 25 that fail on 0.6.1, and one that loads the extension on a regex engine it cannot patch. More escapes and repeats in the pattern tables. The stand-in macro engine evaluates the macros in a persona description and can be the older one.

## 0.6.1 — 2026-12-15

Why this release: a full review of the code against SillyTavern's current sources. It found edits that did not show, results that differed from SillyTavern's own, and a few panel actions that did the wrong thing. The results ⑤ saved before are computed again once, as their key changed.

### Fixes

- A script with both "Alter Chat Display" and "Alter Outgoing Prompt" ticked was left out of the ⑨ and ⑤ keys: after editing it or turning it off, messages kept showing their old result.
- An edit that kept the lengths of the pattern and the replacement (a color, one tag for another), or changed only the placement, the depth, the trim strings or "Macros in Find Regex", showed one edit late: SillyTavern prints the chat again before any event says that a script changed, and the check in between compared lengths only. Every field is compared now, and the check takes less than half the time it did (400 scripts: 46 µs to 20 µs, at most once per frame).
- "Macros in Find Regex" switched between off, raw and escaped is part of the scripts' version, and an empty depth field counts the same before and after a page reload (the editor leaves NaN, the settings file null), so ⑤'s results survive the reload after an edit.
- The regex editor's Test Mode showed the saved replacement instead of the one being typed (the two share a pattern), and the result of a test could be kept and shown in the chat. While the editor is open, runs outside a display render are SillyTavern's own.
- A script with trim strings and a name macro in its replacement threw when the persona or a name held `$` and a digit ("Earns $2 a day"), which stopped the message from rendering.
- After a rename, a raw `{{user}}` or `{{char}}` pattern that had become another script's pattern got that script's replacement.
- ⑥ kept `\{` and `\}` from the matched text, where SillyTavern's macro engine (on by default) writes `{` and `}`. A text, a replacement or a trim string holding them goes through SillyTavern's callback.
- ③ kept a result although a lookaround had captured macro syntax from outside the match, and ⑨ and ⑤ kept a message whose matched text held a macro such as `{{random}}`: it no longer rolled again. The same for a reference past the last group (`$2` without groups), where SillyTavern inserts the whole message.
- ④ rests the display scripts of the streamed message only: a bias line shown meanwhile stayed raw, and `/regex` returned its input.
- ④ incremental: a pattern with an escaped bracket before `$` (`\[x$|b\]`) or a modifier group (`(?s:...)`, `(?-m:^)`) was taken for one that stays inside a line. Scripts with macros other than the name ones, scripts sharing a pattern with different replacements and texts with macro syntax run on the whole prefix.
- `/regexperf off`, the power button and the lint's fixes tell scripts apart by id: with scripts that have none (cards written by other tools), one click changed all of them. Such scripts get no buttons now, and `/regexperf off` says when it turned nothing off.
- The lint's "Add g" broke a pattern typed without delimiters that looks delimited (`/path/to` became `/path/tog`). The fix is offered only when the result compiles to the same pattern with g.
- "Clear saved results" empties ⑨ too: it served the same HTML on the next render, and ⑤ stored it again.
- ⑤'s usage went below zero where IndexedDB cannot be opened, and a connection the browser closed is opened again.
- "Reset stats" during a measurement was undone when the measurement ended.
- The lint's "missing g" no longer flags a pattern anchored at the start (`^`), and a script ⑦ skips every time has its row and mark in the table.
- "Reset stats" takes the cost chips off the Regex extension's list, and a double tap on the table holds its redraws for the second press too.
- The panel and the READMEs name the Regex extension's checkboxes as SillyTavern shows them ("Alter Chat Display", "Alter Outgoing Prompt"; they used the old names, "Only Format Display" and "Only Format Prompt").

### Code

- The pattern parser keeps what `^`, `$` and modifier groups are, instead of a second look at the source. Gone: the literal extractor's nested-quantifier flag (the backtracking analyzer replaced it in 0.3.0), the template's unused group count, the message counter kept beside SillyTavern's own chat, ③'s empty buckets; reading ⑤'s old entries from chat files (since 0.5.5 no such entry could match; "Clear saved results" still removes them) and the lint's v and d flag checks (SillyTavern reads a pattern with those flags as plain text).

### Tests

- 19 cases (147), each failing on 0.6.0, and more patterns in the line-local and backtracking tables. The stand-in macro engine unescapes braces as SillyTavern's does, and the fast path's fuzz has backslashes in its texts, replacements and trim strings. Two older cases render a message instead of calling the engine alone while a stream runs.

## 0.6.0 — 2026-12-06

Why this release: the third stage of the review, on what the panel tells and lets you do: the state of a feature's options, a measurement's progress, warnings seen with the drawer collapsed, the meaning of a mark on a touch screen, where ⚡ goes, a reset that cannot happen by accident, and rows past the table's limit. A minor version: the measure button and the marks act differently when clicked.

### Use

- The options of a feature that is off are dimmed, with the feature named after them ("(③ off)", or "(compromise off)" for the compromise's own options); an option keeps its setting for when the feature is on again.
- The measure button shows the measurement's progress ("Measuring 37% (click to cancel)") and a second click stops it: the stats and the last result stay as they were. Whatever started it (the button, a row's stopwatch, `/regexperf measure`, the automatic one), the button stops it; another start meanwhile is turned away as before.
- The drawer's title shows, with the panel collapsed, a measurement's progress and the first warning: internal errors (0.5.7's fail-safe), a SillyTavern the extension cannot patch, another extension wrapping the regex engine, ⑤'s storage unavailable.
- Clicking a mark ((a+)+, a*a*, ⇅, ∅, fuse) shows its explanation in a toast; it used to open the script in the editor, and a touch screen shows no tooltips. On a touch screen, tapping a column title shows its explanation too, as well as sorting.
- ⚡ scrolls to the spike's message, marks it for a moment and says where it went (the panel can cover the chat on a phone); a message that is not on screen (not loaded, or deleted) is said to be so instead of nothing happening.
- "Reset settings" asks for confirmation first.
- Past 60 rows, a line under the table says how many there are and that the name filter finds the others.

### Keyboard

- The marks, the row's buttons, the lint's pencil and the sortable column titles are SillyTavern interactables: Tab reaches them and Enter presses them, through SillyTavern's own keyboard handling. They are buttons to a screen reader, and a sorted column carries `aria-sort`.

### Code

- `SETTINGS` gains `under` (the feature a setting is an option of), from which the dimming is drawn.

### Tests

- 7 cases (128): the dimmed options, the measurement's progress and stop, a mark's explanation and the keyboard attributes, ⚡ to a message off screen and on it, the reset's confirmation, the table's limit line, and a column title on a touch screen. Each fails on 0.5.7. Changed: "Reset settings" scenarios wait for the confirmation; a second click on the measure button stops the measurement, so the 0.5.7 case starts one only; the power icon's attributes include role and tabindex.

## 0.5.7 — 2026-12-06

Why this release: the second stage of the review, on what happens when something goes wrong (an exception in the extension, damaged settings, a second click, a chat switch during a measurement, a page served over plain HTTP) and on touch screens.

### Fixes

- A fail-safe around every place this extension runs inside SillyTavern's work: the patched `RegexProvider.get()`, each regex run, the three MessageFormatter hooks, and the wrapped markdown converter and sanitizer. SillyTavern calls them without a try/catch, so an exception there stopped a message from rendering, a user's message from being sent or a reply from being saved (the regex engine runs on all three). Such an error now falls back to what SillyTavern does alone: its own RegExp, its own replace (SillyTavern's replacer is never called twice, so a `{{setvar}}` in a replacement does not run twice), the message as it came, the conversion or sanitizing done whole. ⑨ and ⑤ store nothing of a pass that hit an error. The first error goes to the console; the panel and the report count them, with the first; after 20 the extension steps aside until the page is reloaded (the engine gets its own RegExps, the hooks pass messages through), with one toast.
- Saved settings are repaired when the extension loads: a value of the wrong kind gets its default, a number is held to its range (the Limits fields already did this for typed values). A `null` cache limit emptied ③ at every store, and a ⑤ limit of 0 deleted every saved result. The repairs are listed once in the console.
- "Measure on this chat" belongs to its chat: another chat drops the figures (the panel kept saying "This chat (480 messages)" about the previous one), an empty chat says there is nothing to measure instead of showing the last result again, and a measurement during which another chat opened keeps nothing. One measurement runs at a time, whatever asked for it: a second click within the "Measuring..." toast's 20 ms started another one and showed the previous result as its own, and `/regexperf measure` and the automatic measurement now wait their turn too.
- A second click on "Clear saved results", a lint fix or a row's power button while the first is still working does nothing (it gave a second toast "Removed 0", a second confirmation popup). These controls and the measure buttons dim while they work.
- Copying works on a page served over plain HTTP (SillyTavern opened by its LAN address from a phone has no `navigator.clipboard`) and when the clipboard API refuses: a hidden text field and `execCommand('copy')`, as SillyTavern's own copy does.
- A pointer down on the table holds its redraws until it lets go: the 0.5 s refresh re-sorts the rows by time, so a tap that spanned a refresh could land on another script's row and turn that script off.
- ③ and ⑥ with name macros: a `substituteParams()` that threw once left the name values unset, and every later pass with the same names failed as well.

### Touch screens and narrow drawers

- On touch screens the row's buttons, the badges next to a name and the lint's pencil are 28 px targets (the icons were 16 by 17 px), and the row's buttons show without hovering; hover highlights apply only where a pointer can hover.
- The Limits rows fit a drawer narrower than their 300 px column (they ran up to 24 px past it at 290 px), and the table's title and name filter wrap on a narrow drawer.

### Code

- One table of settings (`SETTINGS`: default, kind and range, checkbox id, what it needs from SillyTavern) replaces the list of defaults, the checkbox map and the range map; the load-time repair, "Reset settings" and the panel's controls use it, and one function (`afterChange`) does what a changed setting does beyond its value, set by hand or by "Reset settings".

### Tests

- 8 cases (121): the fail-safe with `getContext()` throwing and with a run whose preparation throws (both compared with SillyTavern alone), the settings repair, measurements and their chat, busy controls, copying without the clipboard API, the table hold, and the touch sizes. Each fails on 0.5.6.

## 0.5.6 — 2026-12-06

Why this release: a performance review of 0.5.5 found the panel and the Regex list's cost chips working while nobody could see them, and "Measure on this chat" yielding by a count of messages instead of by time. The figures below are from headless Chrome in the test harness, before the change.

### Performance

- The cost chips no longer wake their own list observer. Each pass rewrote the chips' text, the observer took that for SillyTavern rebuilding the list and asked for another pass 50 ms later, so while the stats kept changing the chips were redrawn about every 50 ms instead of on the 0.5 s refresh beat with 40 scripts and the list on screen: 30 passes in 2 s, 4 now. The chips' own edits are now dropped from the observer's queue.
- The panel and the chips are refreshed only while they are on screen, as an IntersectionObserver reports it. A closed panel kept its "stats changed" flag, so every 0.5 s the chips were worked out again and `offsetParent` made the browser lay the page out, idle or not (11 chip passes and 11 layout reads in 5 idle seconds, none now). A hidden panel or list is drawn as soon as it shows; a background tab draws nothing.
- "Measure on this chat" gives the page a turn every 12 ms of rendering instead of every 10 messages: heavy messages no longer make one long task of every ten (with 20 ms messages, 200 ms without a turn), and light ones no longer pay a yield every ten (a timer turn of at least 4 ms where `scheduler.yield()` is missing).
- Lint keeps the findings that depend on a script alone with the script's info instead of working them out on every panel refresh. Order conflicts are indexed once per change instead of scanned once per table row and per chip.
- The name filter still redraws the table on every keystroke: with 60 rows that took 0.7 ms (1.9 ms at most), so a delay would only make it feel slower.

### Storage

- ⑤: deleting a chat, a group chat or a character in SillyTavern (CHAT_DELETED, GROUP_CHAT_DELETED, CHARACTER_DELETED) deletes its saved results at once, the open chat's copy in memory included; they used to stay until the size limit pushed them out. SillyTavern does not wait for it, and the database is not created for it where ⑤ never used it. The JSON's `memo.persist.pending` counts a deletion under way.

### Tests

- 3 cases (113): the chips' passes while the stats change and while off screen, the panel and the chips drawn as soon as they show, the measurement's turns with 20 ms messages, the three deletion events. The test of the measurement's turns on a light chat now checks the longest stretch without a turn (such a chat needs a yield or two at most). The chip tests pin the Regex lists on screen: in the harness they sit under the panel, which grows as its table fills.

## 0.5.5 — 2026-11-11

Why this release: an audit of 0.5.4 against the code, the READMEs and SillyTavern's pinned sources found thirteen defects and three small inconsistencies, and fixing them turned up one more defect. Each is fixed, with a test. The lean pass below ships with it.

### Fixes

- A slash command typed in the chat box no longer leaves the extension waiting for a reply. SillyTavern emits GENERATION_STARTED for it and returns without an end event, so until the next reply ended, every display script built `getContext()` (about 200 properties) to look for a stream, and the stutter sampler counted idle frames. A generation now starts at GENERATION_AFTER_COMMANDS. A start SillyTavern gives up on after that (no backend connection, the server unreachable) ends after 3 s; one that gets underway later is picked up when SillyTavern marks the page (`body[data-generating]`), and frames count only while that mark is there. The streaming processor is read from `script.js`, without `getContext()`, during real generations too.
- ① with adaptive sampling (1 run in 64 timed): a script that matches now and then no longer gets ∅ or a place under "Candidates to disable". Whether a script ever matched is recorded on every run; the Matched and Changed columns stay sampled estimates.
- `/regexperf off <name>` turns off that one script. When another script shared its find pattern, both were turned off (and "Alpha" found the shared row "Alpha, Beta").
- What the extension saves (a lint fix, a script turned off) changes the script objects in place, and the Regex drawer's switch follows. The drawer's rows keep the objects they were rendered with and save them back, so a later click there reverted the fix.
- ④'s paragraph cache no longer splits inside a multi-line HTML comment or inside a tag whose attributes run over several lines; with showdown, the hidden comment's text showed while the reply streamed.
- "Reset settings" does what unticking does: when ⑧ goes off, a script it turned off runs again; when the stutter option goes off, its figures are cleared. ⑧ skips scripts only while it is on, so the measurement's features-off pass runs a tripped script, as SillyTavern would.
- ⑤'s row id now includes the message's placement and speaker. A user's "OK" and a character's "OK" took turns overwriting one row on every render. Rows written by an earlier version are dropped when their chat opens.
- "Measure on this chat" stores nothing. It rendered every message of the chat, beyond the "# Messages to Load" SillyTavern shows, and saved ⑤ rows and ⑨ entries for all of them.
- A RAW/ESCAPED find pattern with macros: finding its script no longer evaluates the macros again on every run (they still run once each time the extension reads the script list). A pattern whose only macros are the name ones is still matched exactly; any other, by its shape.
- After a persona rename, a find pattern with `{{user}}` was skipped until the script list was read again: its literal prefilter still looked for the old name. A pattern compiled with other macro values than the script info gets a prefilter of its own; ⑥ and ④'s incremental runs, analysed on the other pattern, stay off for it meanwhile.
- ③ with ⑥ off: when a script's groups can assemble macro syntax (`$1$2`, `$1{…`, trim strings), each match is checked before the output is cached, as ⑥ checks it. The cached output kept SillyTavern's substitution, stale after a rename.
- A copy of a wrapped pattern made with its constructor (`new re.constructor(re.source, re.flags)`) threw on replace; it now replaces like a plain RegExp.
- A renamed script shows its new name in the table and the report. The name was read only when the script info's version changed, and a rename changes no version.
- The summary no longer counts ⑨'s hits as "saved results": the skipped runs list "HTML cache" and "saved results" apart, and so does the text report. In the JSON, `bypass` still counts both, and `htmlBypass` is ⑨'s part.

### Wording

- The name filter's text and the translated tooltips are escaped where they go into the panel's HTML.
- The comment on index.js's imports matches them.
- READMEs: when a generation counts as running, how ⑤ keys its rows, what the paragraph cache leaves whole, that the measurement stores nothing, and that `/regexperf off` leaves a script sharing the pattern on.

### Tests

- 16 cases for these findings (110 cases). The harness's generations follow SillyTavern's order: GENERATION_STARTED, GENERATION_AFTER_COMMANDS, the page marked, then the end event.

### Lean pass (no change in behavior)

- Shared helpers where two copies existed: one parse-or-bail wrapper for `analyzeRedos()` and `isLineLocal()` (`tryParse`), one builder for ⑥'s pattern-level and per-value-set fast paths (`fastOf`), and one counter helper for ⑤'s storage accounting. The converter wrapper lives in `ensureShowdownWrapped()` alone, and ⑤'s per-chat entry counter is gone (it always equalled the row map's size).
- The BEFORE_REGEX hook reads `getContext()` once per message instead of four or five times (SillyTavern builds an object of about 200 properties on each call); `saveSettingsDebounced` is read once at load.
- About a sixth fewer comment lines: repeated and obsolete ones out, and the pipeline note now says four timed parts instead of three.
- READMEs: the MessageFormatter requirement is stated once (Install), the two caveats about other extensions' hooks are one, the paragraph-cache notes sit together, and the pre-0.5.3 settings note lives in this changelog only.
- `docs/` screenshots recompressed losslessly (2.3 MB → 1.4 MB, pixel-identical); one redundant CSS declaration removed (`td.rpk-empty` already gets its opacity from `.rpk-dim`).
- One helper each for steps that were written out several times: `setCapped()` for the five maps that drop their oldest entry when full (the parse caches, ②'s literal answers, the static-macro values, ⑥'s per-name templates, the wrapped patterns), `storeOf()` for ⑤'s five IndexedDB transactions, `byMemory()` for the defaults that follow the device's memory class, `spikeMes()` for a spike's message number (report and ⚡ tooltip), `listBoxes()` for the Regex drawer's lists, and `dim()` / `editIcon()` for markup the panel repeated seven and two times; `MB` replaces nine `1048576` literals.
- The ReDoS branch-overlap check is one expression, `buildInfo()` names a script and tests for RAW/ESCAPED substitution once, the checkbox table spells out only its two irregular ids, and four comments that no longer matched the code (the pipeline line's example, two stutter descriptions, the load-time burst) are corrected or gone.
- style.css: the two `:empty` rules are one, `.rpk-measured` drops a `:not(:empty)` that its hidden empty state made redundant, and the summary's and the measurement's rules sit with their sections (computed styles unchanged for every rendered element of the panel at four widths).
- READMEs: the bench note no longer repeats the per-machine ratios given under 0.5.1.

## 0.5.4 — 2026-11-07

Why this release: an audit of 0.5.3 against the code, the READMEs and SillyTavern's pinned sources. One user-visible defect, one flaky test with a logic gap behind it, and small inconsistencies; each fixed, with a test where one fits.

### Fixes

- Turning "Show each script's cost in the Regex extension's list" off removes the chips at once. The refresh interval only called the chip code while the option was on, so the branch that removes them never ran from there; the chips stayed until SillyTavern rebuilt the list.
- The measurement's verdict reads the stage split, not only the saved time. With the regex stage at 1–2% of a render, the "saving" between two renders is noise and could exceed a frame, and then neither "nothing can be felt" nor the settings hint appeared. When the regex stage was under 2% with the features off and no message crossed a frame either way, the verdict says so and gives the hint (the "① adaptive" scenario failed one run in three on a fast machine because of this).
- ⑧'s breaker resets when the tripped script itself is edited, not when any script, preset or setting changes (every rebuild of the script info un-tripped every script).
- ⑤ without IndexedDB: rows that can never be written no longer count as storage in the usage line.
- "Clear saved results" while a chat's rows are still being read: the read no longer puts the deleted rows back into memory, and the estimate is re-measured when rows not yet read were deleted.
- The paragraph cache's fallback warning from the sanitizer stage named "message #null" (the pass id was already cleared); the message id is kept with the cache entry.
- `lastIndex` is left as a native replace leaves it (the match checks after the replace moved it; harmless with SillyTavern, which resets it).
- ③ does not memoize a result in which group text and the replacement assembled macro syntax that SillyTavern then substituted (noticed through ⑥'s verification run; before, only ⑥ fell back).

### Wording

- READMEs: the one-time migration of the stutter option applies to settings saved before 0.5.3 (0.5.2 wrote no schema); how a tripped script runs again. Two stale comments (the narrow layout scrolls rather than hides columns; where getContext() is read).

### Tests

- The list-chip scenario toggles the option off and on; the verdict case feeds a negligible regex stage with a noisy saving (94 cases).

## 0.5.3 — 2026-11-07

Why this release: the leftovers of the 0.5.2 audit, each small.

### Fixes

- Settings saved by a version before 0.5.2 get the stutter option (`frameStats`) turned off once, as the new default intends; the settings carry a `schema` (1) from now on, so a choice made afterwards is kept.
- ③'s memo drops a bucket once its last entry is evicted: a find pattern with a volatile macro compiles to a new bucket on every run, and the empty ones stayed.
- The display passes kept for the long-task split are bounded in entries (1024) as well as in time (10 s): a burst of thousands of passes in ten seconds no longer grows the list.
- ⑤ flushes its pending rows when the tab goes to the background (`visibilitychange`) as well as on `pagehide`.

### Wording

- READMEs: the MessageFormatter features need SillyTavern 1.19.0 (where the hooks arrived; `RegexProvider` is 1.15.0); the measurement drops the long tasks that overlap it, other causes included; the double-escape lint can flag a `\\n` meant literally; ⑤'s flush on close is best effort; the one-time migration of the stutter option.

### Tests

- A case loads settings saved without a schema (the option turns off once), with the schema (a choice stays) and none (the default). The measurement scenario renders a heavier chat, so every chunk is a long task on a fast runner too (94 cases).

## 0.5.2 — 2026-11-07

Why this release: an audit of 0.5.1 found that the stutter figures counted the extension's own measurement, and that the option behind them was named vaguely and on by default although its numbers change on their own.

### Fixes

- "Measure on this chat" no longer leaves its own long tasks in the stutter figures. The measurement renders the chat in chunks, each a long task; `PerformanceObserver` delivered them after `measureChat()` had restored the counters, so they were counted, and with the display passes restored too they were attributed entirely to "the rest" (SillyTavern, other extensions). Long tasks that overlap a measurement are left out now (`measureSpans`).
- The ④ incremental state is kept per stream, as the 0.5.1 changelog said: one slot per pattern made the reasoning and the body of one message overwrite each other's prefix, so neither ran incrementally while both were rendered. A `Map` keyed by the stream now.
- During a generation, messages other than the streamed one (scrolling up, an edit) are looked up in ⑨/⑤ and stored again; before, every display pass during a stream skipped the caches.
- Turning the stutter option off clears its figures instead of leaving the last ones in the summary.
- A `RegexProvider` without `clear()` no longer makes the module fail to load before the panel can warn.

### Wording

- The ① sub-option "Count what a user feels: late frames while streaming, long tasks" is "Measure stutter: late frames during a generation, tasks over 50 ms" (Korean: 끊김 측정), and is **off by default** (`frameStats: false`); its description says why. The summary line is "Stutter:" and names this extension's own storage and panel work among what "the rest" of a long task can be. "while streaming" is "during a generation" where the frame sampler counts (it runs during every generation, streamed or not). The JSON key stays `felt`.
- READMEs: the ⑨ key lists the message placement, the Regex extension's switch and the name-display setting (0.5.1 additions); ⑤'s head start is described as it happens in `openCharacterChat` (the chat id changes after the view is emptied, so the first render after a switch is usually computed); the AFTER_MARKDOWN hook is "order 0", not unconditionally first; the benchmark table's warm row matches `tests/bench-baseline.json`; the Limits grid keeps ③'s hash-key row with the other ③ rows.

### Tests

- A scenario measures a heavy chat and checks that the stutter counters are unchanged afterwards, that a long task after the measurement still counts, and that turning the option off clears the figures (93 cases). The felt scenarios turn the option on. The fuzz harness's `RegexProvider` stub keeps `get()` on a prototype, so it no longer prints the "another extension" warning.

## 0.5.1 — 2026-11-07

Why this release: an audit of 0.5.0 against SillyTavern's own source found that two of its features never ran in the real app (the showdown wrapper, and with it the paragraph cache; ⑤'s rows read after the first render) and that a measurement could stop a message from rendering. Every finding of that audit is fixed here, with a regression test for each.

### Fixes

- ⑨ and the ④ paragraph cache wrap the converter SillyTavern uses. showdown sets `makeHtml` as an own property of each `Converter` (nothing on the prototype), so the prototype wrapper of 0.4.0 and 0.5.0 never installed in SillyTavern: a ⑨ hit paid the whole showdown call and the paragraph cache never ran. The instance (`converter` of script.js) is wrapped, and wrapped again before a markdown stage when SillyTavern remade it (`reloadMarkdownProcessor`). The JSON `pipeline.converterWrapped` says so; the harness converter has showdown's shape now.
- ⑤ reads a chat's rows as soon as the chat is known. SillyTavern prints a chat before it emits CHAT_CHANGED, so 0.5.0 read the rows after the first render, which stored its results under the previous chat's key. The chat key is now read at every display pass (the rows go to the right chat, a chat not read yet starts loading), and the rows are read when SillyTavern empties the chat view for the next chat, while the chat file is fetched; the first render after a switch is served when that read finished first, else the next one.
- "Reset stats" followed by "Measure on this chat" no longer breaks the next slow run: the stats the measurement created came back with `spikes = 0`, and the next run over 50 ms threw inside the regex stage, so the message was not rendered.
- A pass in which ⑦ (fuse) or ⑧ (breaker) skipped a script is not stored by ⑨ or ⑤ any more; before, the skipped result was served after the fuse was turned off or the breaker undone, and ⑤ kept it across sessions. Turning ⑧ off lets tripped scripts run again at once.
- ④ rests the display scripts of the streamed message only; another message rendered during a stream (scrolling up, an edit) gets them. A stream that ends in an error (no final render) has its message rendered once more.
- The ⑨/⑤ key includes the Regex extension's own switch (its scripts do nothing while it is off) and the message's placement (user, narrator, character), and the static-macro values follow a renamed group member (`{{group}}` is the members' names, the fingerprint compared their avatars).
- "Opening this chat rendered for" and the "# Messages to Load" hint come from the display passes, ⑨/⑤ hits included; before they came from the profiled regex calls alone (0 with the profiler off or a cached chat, sampled under adaptive mode).
- The measurement restores the felt figures and the long-task window, and renders what SillyTavern shows (`extra.display_text` when present).
- The Limits rows' tooltips are escaped (the "Measure automatically" tooltip broke on its double quotes). A closed IndexedDB connection (`versionchange`) is opened again on the next use instead of failing every later write. Lowering `⑤ Saved results, all chats (MB)` evicts at once. ⑤'s size estimate no longer counts a row twice when it is stored while the chat's rows are being read, counts the rows still waiting for the first write when the database is measured (they made the estimate 0 when a render came before the database had opened, so the size limit was not kept), and the pending rows of another chat survive "Clear saved results". The ④ incremental state is kept per stream (reasoning and body apart). ⑥ counts a match for a `{{match}}`-only replacement. The Regex list's chip shows every mark of the table.

### Wording

- ⑨: "with ⑤ on, the HTML is saved in IndexedDB too" (it said "in the chat"). The hooks-missing note names ⑥'s name-macro option too and no longer says "staging". The incremental option lists its anchor and `g` conditions. The stopwatch tooltip says ⑨ is off as well. The READMEs name the harness's stand-ins, the 60-row table cap and the first render after a chat switch.

### Tests

- Scenarios for each fix: a chat printed before its CHAT_CHANGED (rows, first and next render, the head start), fused and tripped passes against ⑨ and ⑤, reset then measure then a spike, the streaming skip's scope and an error-ended stream, the converter instance (and a remade one), a renamed group member, the Limits tooltips (92 cases). The stand-in converter has showdown's shape, `script.js` exports `converter`, `reloadMarkdownProcessor()` and `updateMessageBlock()`, the macro engine knows `{{persona}}` and `{{group}}`, the page has a `#chat`.
- Two assertions that compared an array with itself are gone; the long-task split test says when the browser gave it nothing to check; the allowed-keys list no longer names `persistMaxMB`. A test filter that matches nothing fails the run. The benchmark gate compares the working tree with the previous commit (the commit before the push, a pull request's base, `HEAD~1` locally) measured in the same run on the same machine, interleaved, within 10%, and with no extension within 2%; the ratio stored in `tests/bench-baseline.json` is printed for comparison only, since the same code measures 0.48 of no extension on a desktop and 0.53 on the GitHub runner (the stored 0.478 made the first CI run of these fixes fail at 0.51). The baseline file marks a dirty tree. CI jobs time out after 30 minutes.

### Code

- A lean pass with no change in behavior: ⑤'s three IndexedDB cursor loops share one helper (`eachKey`), the pipeline and felt counters are reset from their own keys instead of a second copy, the ④ per-generation caches are cleared through one function, `[Symbol.replace]` reads its meta once, the unused `builtAt` field and the never-styled `rpk-heavy`, `rpk-primary` and `rpk-legend` class names are gone, and the comments no longer point at the 0.3.0 planning document ("feature list N"). `text-overflow: clip` (the default) left the stylesheet.

## 0.5.0 — 2026-11-07

Why this release: 0.4.0 measured the whole render; this one acts on what the measurement showed. While a reply streams, markdown and sanitizing run on the paragraph being written only (④'s paragraph cache), ⑤ moves out of the chat file into IndexedDB and is on by default, and each long task says how much of it was display rendering, so the effect of the paragraph cache can be read off the same number before and after.

### Measurements

- Each long task (over 50 ms) is split into the display passes it held and the rest. The summary, the text report and the JSON (`felt.longTaskPipeMs`, `felt.lastLongTask`) give "display renders inside those tasks: X ms of Y ms" and the latest task's split, so a stutter can be blamed on the render pipeline (what this extension sees and partly saves) or on SillyTavern's DOM work, layout and other extensions. The passes of the last 10 s are kept as timestamps for this.

### Speed

- ④ paragraph cache (sub-option of the compromise mode, on): while a reply streams, the HTML of its finished paragraphs is kept, so showdown and DOMPurify run on the paragraph being written.
  - The split point is the last blank line after a plain paragraph, a heading or a closed code fence, outside fences, lists, quotes, tables and open raw HTML, with an even number of backticks before it; a message holding a reference-style link definition is never split. showdown converts the two parts as it would the whole, joined by one line break (checked against showdown 2 with SillyTavern's converter options on 20 samples, DOMPurify included).
  - Lives in the existing `makeHtml` and `DOMPurify.sanitize` wrappers. A marker between the two HTML parts is taken out again by this extension's own AFTER_MARKDOWN hook (the first one) and tells the sanitizer where to split; when another hook changed the finished part, the whole HTML is sanitized.
  - A message's first three split renders are compared with a whole conversion and a whole sanitizing; a difference sends that message back to whole renders, with a console warning (the self-check ⑥ and ④ incremental use). The cache is dropped when the generation ends; the final render goes through the whole pipeline.
  - The summary, the text report and the JSON (`pipeline.paragraph`: `passes`, `hits`, `fallbacks`) count the split renders.

### Storage

- ⑤ stores in the browser's IndexedDB instead of the chat file, and is on by default.
  - One row per displayed message, keyed by the chat (character avatar or group id + chat id) and the message's 64-bit hash and length; the row holds the whole ⑤/⑨ key, so the invalidation rules are unchanged (display scripts' version, names, depth rules, markdown settings). A changed message leaves its old row until it ages out.
  - The hooks stay synchronous: a chat's rows are read into memory when the chat opens (CHAT_CHANGED, and once at start) and the hooks look there only; stores go to the memory copy at once and to IndexedDB in one transaction 200 ms later (and on `pagehide`).
  - Limits: `⑤ Saved results, all chats (MB)` (`persistDbMaxMB`, 64 MB by default) replaces the per-chat cap; beyond it the rows stored longest ago are dropped first, whichever chat they belong to (a key cursor over an `[at, n]` index, so sizes are read without the rows). `persistMaxMB` is no longer read.
  - "Clear saved results (this chat)" deletes this chat's rows and, as before, what older versions wrote into the chat file; the chat is saved only when such entries were there.
  - Entries older versions wrote into chat files (`extra.regex_perf_cache`) are still served when their key matches, never written or trimmed again.
  - Where IndexedDB cannot be opened, the panel's ⑤ note says so and only the chat-file entries are read.
  - The usage line reads `⑤ saved results: N messages in this chat, X of 64 MB in all chats`; the JSON `memo.persist` gains `dbRows`, `dbBytes`, `maxMB`, `loaded`, `pending`, `available`.

### Fixes

- The settings panel and Limits list the features in order, ① to ⑨ (⑨ sat between ⑥ and ⑦).
- The measurement verdict: when the saving cannot be felt, the hint about SillyTavern's two settings is always shown, as 0.4.0 said. On a fast machine the saving's share of a tiny render could pass 10% from noise alone and hide it.
- Lint fix buttons ("Add g", "Unescape") stay on one line inside their row; SillyTavern's `.menu_button` (`width: min-content`, a 5px vertical margin) wrapped them.

### Wording

- Korean: the descriptions added in 0.4.0 (features, Limits hints, the verdict lines) use the panel's note style again instead of full sentences.
- READMEs: the screenshots come first again; the "when it makes a difference" part is a short list; ①, ③ and ⑥'s sub-options have rows of their own in the feature table; the Use section is split into Summary / Measuring / Table / Badges / Lint / Reports / Limits; the long paragraphs under How it works and Development are bullets.

### Tests

- The lint scenario measures each fix button's box against its row (81 cases).
- `measureVerdict` is exported; a case feeds it hand-made results.
- ④ paragraph cache: a streamed reply with paragraphs, a heading, a list, a code fence and a quote block renders like plain SillyTavern tick by tick while the converter and the sanitizer see the last paragraph only; a converter whose output depends on the whole text fails the first self-check and the message goes back to whole renders (84 cases). The stand-in converter's trailing-space pass is per line now (`\s+$` ate the blank line between paragraphs).
- ⑤ in IndexedDB: rows come back when a chat opens again (another chat in between drops the memory copy), two chats with the same messages keep rows of their own, clearing is per chat, the size limit drops the oldest rows first, the usage matches a scan of the database, and a chat-file entry of an older version is served when its key matches and left alone otherwise (85 cases). The harness page gets a chat id of its own (`chatId` / `groupId` in its `getContext()`), so rows never cross between tests; scenarios that need every re-render to do work turn ⑤ off as they turn ⑨ off.

## 0.4.0 — 2026-11-07

Why this release: in a small setup (few scripts, short messages) the regex stage is a few percent of a render, so shaving it cannot be felt. This release measures the whole render, says so when that is the case, and skips what lies beyond regex when it can.

### Measurements

- The whole display pipeline is timed per render: this extension's cache lookups / the regex scripts / markdown (SillyTavern's fix-ups, quotes, showdown) / DOMPurify.
  - From hooks at the stage boundaries and a wrapper around `DOMPurify.sanitize()` that recognizes the `MESSAGE_SANITIZE` config.
  - The summary and the text/JSON reports give the shares; a stacked bar under the summary draws them (`#rpk_pipe`, segments with `data-k="pipe-*"`).
- What a user feels, in the summary, the reports and the JSON (`felt`):
  - frames late (over two frame budgets) and freezes (over 100 ms) while a reply streams, from a frame sampler that runs only during a generation;
  - long tasks (over 50 ms, over 100 ms, total blocked, while streaming) from `PerformanceObserver` where the browser offers it;
  - how long opening the chat rendered.
- "Measure on this chat" gives a verdict: the stage shares with the features off; how many messages took more than a frame on their own, before and after; when the whole chat saves less than one frame, that nothing can be felt, with the two SillyTavern settings that help more. The JSON `measured` gains `over16` and `stages`.
- ① adaptive (sub-option, on): once regex is under 2% of the renders (checked every 64 full renders), 1 run in 64 is timed and the summary says the regex stage is not the cost here.

### Speed

- ⑨ HTML cache (on): an unchanged message rendered again is served the HTML made last time. Regex scripts and markdown are skipped, DOMPurify still runs.
  - Keyed by a 64-bit hash of the text, the display scripts' version, the name/persona/group values, the depth rules and the markdown-related settings.
  - A message a volatile script matched (`{{random}}`, `{{getvar}}`, a non-static macro in the find pattern) is not stored.
  - Memory only, LRU by count and size (Limits); with ⑤ on the HTML is stored in the chat too (`extra.regex_perf_cache.h`).
  - A wrapper around `showdown.Converter.prototype.makeHtml` passes the hit's placeholder through, since showdown's cost is mostly per call.
- ⑤ stores the finished HTML when ⑨ is on (older `v`/`same` entries are still served when ⑨ is off). It no longer stores a message a volatile script matched, so `{{random}}` display scripts re-roll as in plain SillyTavern.
- ④ incremental (sub-option of the compromise mode, on): a script whose matches cannot cross a line break runs on the lines added since its last run and reuses the rest. Line-local means no `\n`, `\s`, `[^…]`, dotAll, no `^$` without `m`, `g` required, no group reference the pattern cannot fill, no empty match (`isLineLocal`). The first three incremental runs are checked against a full run.
- ⑥ for static macros (sub-option, on): replacements and trim strings whose only macros are `{{user}}` `{{char}}` `{{persona}}` `{{group}}` get a template per name set in display renders, verified against the callback like any fast path. A `$` in a value stays text.
- The static-macro values (③'s keys, ⑥'s templates, ⑨'s key) are kept per fingerprint, so alternating authors do not resolve them again on every message.

### Not done, and why

- A single multi-pattern scan for ②'s literals (Aho-Corasick or one alternation) was benchmarked and dropped: on an 8 KB message with 50 literals, `includes` × 50 took 65 µs, one alternation 59 µs, Aho-Corasick 137 µs, and the answers are already cached per input.
- Pre-filtering the script list per message kind is SillyTavern's loop (`getRegexedString`), not reachable from the provider.
- Skipping DOMPurify on a ⑨ hit was designed and rejected: its output depends on state (external media allowances) as well as settings, so a stale result could change what it means for safety.

### Also

- The settings panel lists the features in order, ① to ⑧ (⑥ sat between ③ and ④).
- Narrow panels (phones) no longer hide the Avg, Replacer, Max, Matched and Changed columns: the table scrolls sideways and the Script column sticks to the left.
- ③'s name-macro option says that it needs the MessageFormatter hooks (its key is only resolved in a display render), and its checkbox is disabled with ⑤'s where they are missing.
- Wording:
  - the ∅ mark and the "never matched" line say 20 runs or more (the code counts `>=`);
  - the ⑧ count limit no longer reads as runs that are tolerated;
  - the Skips tooltip mentions the minimum-length skip;
  - the sampling default says "devices reporting 4 GB or less";
  - the browser-support lint names the version per feature (lookbehind 16.4, v flag and duplicate group names 17, d flag 15, on Safari and iOS);
  - the READMEs say "the browser's" template replace instead of V8's;
  - Korean particles after script names are 이(가) and are attached.
- `npm run screenshots` works on Windows (the output path is built with `fileURLToPath`).

### Tests and tooling

- The harness runs SillyTavern's whole `messageFormatting()`. The converter (identity, or showdown-like per-call cost with `setConverter('para')`) and DOMPurify are counted stand-ins. The server sends cross-origin isolation headers for 5 µs timers and exposes `SillyTavern.libs`, `powerUserSettings` and `window.__h` for ad-hoc debugging.
- New cases: ⑨ (hits, volatile misses, setting misses, reasoning, ⑤ `h` entries serving a fresh page, limits), the `isLineLocal` table, incremental streaming equivalence and run counts, the static fast path (names with `$`, `{{char}}` trim strings), adaptive mode, felt figures. 80 cases.
- The bench warms the JIT for four passes and uses the showdown-like converter. The gate allows 5% over the stored ratio and never more than 2% slower than no extension, re-measured up to twice. Stored baseline: warm ratio 0.668.

## 0.3.0 — 2026-11-06

### Measurements
- "Measure on this chat" runs in chunks of 10 messages and yields to the page in between, so it is usable on phones and long chats; the features are turned off only while a message is being formatted, so nothing temporary can ever be saved (feature list 1.4).
- The panel re-renders only when the stats changed, on an animation frame, at most twice a second; the 2 s timer is gone (1.3).
- Sampled profiling: past 1000 runs of a script, 1 run in 8 is timed and the totals are scaled; "time the replacer" is a toggle of its own. Sampling is on by default on devices reporting 4 GB or less (1.3).
- Spikes keep the 20 newest runs over 50 ms with the message they happened on; the ⚡ badge scrolls to that message, and a copy button puts a repro (pattern, input length and head) on the clipboard (2.2).
- Scripts whose pattern does not compile are listed with the engine's error in the summary, the report and the JSON, instead of silently doing nothing (2.2).
- A cost chip after each script's name in the Regex extension's own list, restored whenever SillyTavern re-renders the list (2.1).
- The JSON report gains `fastRuns`, `sampled`, `redos`, `fused`, `broken`, `tripped` and `spikes` per row, plus `invalidPatterns`, `lint`, `memo.persist` and `scripts.infoBuilds`.

### Speed
- ⑥ Replacer fast path: a script whose replacement has no macros runs as a native string template instead of SillyTavern's per-match callback. A script's first matching runs are compared, match by match, with the callback; one difference turns the fast path off for that script with a console warning (1.1).
- ③ also caches scripts whose only macros are `{{user}}`, `{{char}}`, `{{persona}}` or `{{group}}` (keyed by their values, in display passes), and messages that show macro syntax outside the matched text; an unchanged output is stored as a marker, not a copy (1.2).
- Parsed patterns, needles and templates survive a rebuild; the script info is rebuilt on events or when a cheap fingerprint of the script lists changes, not every 5 s (1.3, 3 row 5).
- ⑤ usage is a running total instead of a scan of the chat on every store, and the message depth for its key comes from one table per render burst (1.3).
- The memo's default size follows `navigator.deviceMemory` (16 / 32 / 64 MB) and the literal cache grows with the chat (1.2).

### Use
- Lint under the panel: missing `g`, group references the pattern cannot fill, JSON double escapes, browser support (lookbehind, the `v` and `d` flags, duplicate group names), duplicate patterns. "Add g" and "Unescape" show the change and save it through the regex engine once confirmed (2.3).
- Turning a script off (the row button, `/regexperf off`) saves through `engine.saveScriptsByType()` instead of clicking the Regex drawer; the drawer is only used to open the editor (3 row 9).
- Scripts whose find pattern holds a macro (`{{random}}`, `{{getvar}}`, ...) keep their name, ③ and ④: their runs are matched to the raw pattern (3 row 2).

### Safety
- A static ReDoS analyzer flags nested unbounded quantifiers, alternations whose branches overlap and adjacent overlapping quantifiers as exponential or polynomial, with the reason and a rewrite suggestion in the tooltip and the report; it replaces the `.*` heuristic and its false positives (1.5).
- ⑦ Input-length fuse (off by default): a flagged pattern is not run on inputs longer than 20,000 characters (1.5).
- ⑧ Circuit breaker (off by default): after 3 runs over 500 ms a script is skipped for the rest of the session, with Undo and Open script in the toast and in the table; the script itself is never changed (1.5).
- A ⑤ hit no longer leaves `bypass` set when something throws between the two hooks (3 row 3); editing a prompt-only script no longer invalidates every stored display result (3 row 4).
- Tests pin Chrome to en-US and `navigator.deviceMemory` to 8; `BASELINE_COMMIT` lets the bench compare the working tree with any commit; `node tests/run-one.mjs <scenario>` runs one scenario.

## 0.2.0 — 2026-11-06

### Measurements
- Per-row stopwatch: re-renders the chat without one script and shows the time it costs inline (#21).
- "Measure on this chat" lists the 5 slowest messages (index, length, ms) under the result and in the report (#20).
- ⚡ spikes keep the newest sample (input length, first 80 characters) in the tooltip and the report (#19).
- Matched is counted apart from Changed; ∅ and "candidates to disable" fire only for scripts that never matched (#18).
- The Literal column explains why a pattern has no literal (class-only, every literal optional, a branch without one, ...) (#16).
- Order conflicts: an earlier script removing what a later one would have matched is flagged (⇅, summary, report) (#22).

### Speed
- ② requires every mandatory literal and skips inputs shorter than the pattern's least possible match; the fuzzer covers both (#15).
- ② scans each literal once per input; displayed messages keep their answers for re-renders (#17).
- ⑤ has a per-chat budget (MB, under Limits); the oldest messages' results are dropped first; usage is shown against the cap (#23).
- ③ can be keyed by a 64-bit hash of the input instead of the input (Limits, off by default): about half the memory (#25).
- ⑤ keys use two independent 32-bit hashes of the text; old entries are recomputed (#24).

### Use
- Sortable table (click a header, again to flip) and a name filter; per session (#26).
- JSON and CSV copies of the report; `/regexperf json`, `/regexperf csv`, `/regexperf measure`, `/regexperf off <script name>` (#27).
- Optional automatic measurement when a chat opens; a one-time hint about "# Messages to Load" when the first render was slow (#28).
- "Reset settings"; the open sections are remembered (#29).
- Translations live in `locales/<locale>.json` (#14).

### Safety
- A warning when another extension replaced `RegexProvider.instance.get()` before or after this one (#30).
- CI runs against two pinned SillyTavern commits (release and staging) (#31) and gates the warm display render against a stored baseline (#32).
- `auto_update` is on and the manifest points at this repository.

## 0.1.0

First release: ① profiler, ② literal prefilter, ③ memory cache, ④ streaming skip with a compromise mode, ⑤ persistent cache, the panel, the report and `/regexperf`.

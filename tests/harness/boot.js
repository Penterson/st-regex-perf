// Boots a SillyTavern-like page: real i18n, events, regex engine and message formatter, a getContext() built from
// the stand-ins, then the extension variant named in ?variant= (none | baseline | st-regex-perf).
// Options: ?locale=ko-kr (UI language), ?hooks=0 (no MessageFormatter, like older SillyTavern), ?settings=<json>,
// ?prewrap=1 (another extension has already wrapped RegexProvider.instance.get), ?old=1 (a regex engine without a
// provider to patch, as before 1.15.0), ?ready=0 (the scenario emits APP_READY itself), ?theme=1 (SillyTavern-like styling and
// the extension's stylesheet, for screenshots), ?seenhook=1 (another extension's AFTER_REGEX hook, added before this one starts),
// ?early=slowEnd,regexUi (event listeners registered before this extension's: another extension busy, until __endSlow() is called, at
// GENERATION_ENDED; the Regex extension, which asks to allow a card's or a preset's scripts), ?memory=2 (the device's memory in GB).
const params = new URLSearchParams(location.search);
const variant = params.get('variant') ?? 'none';
localStorage.setItem('language', params.get('locale') ?? 'en');

if (params.get('theme') === '1') {
    for (const href of ['/harness/theme.css', `/scripts/extensions/third-party/${variant}/style.css`]) {
        document.head.insertAdjacentHTML('beforeend', `<link rel="stylesheet" href="${href}">`);
    }
}
const st = await import('/script.js');
const { extension_settings } = await import('/scripts/extensions.js');
const { preset } = await import('/scripts/preset-manager.js');
const { eventSource, event_types } = await import('/scripts/events.js');
const { MessageFormatter } = await import('/scripts/message-formatter.js');
const engine = await import('/scripts/extensions/regex/engine.js');
const i18n = await import('/scripts/i18n.js');
await i18n.initLocales();

const toasts = [];
globalThis.toastr = Object.fromEntries(['info', 'success', 'warning', 'error'].map(k => [k, (msg) => { toasts.push([k, String(msg)]); }]));
const commands = {};
const popups = [];
const calls = { getContext: 0 };
const hooks = params.get('hooks') !== '0';

globalThis.SillyTavern = {
    libs: { DOMPurify: st.DOMPurify, showdown: st.showdown },
    getContext() {
        calls.getContext++;
        return {
            chat: st.chat,
            chatMetadata: st.chat_metadata,
            characters: st.characters,
            characterId: st.this_chid,
            groupId: st.groupId,
            groups: st.groups,
            chatId: st.chatId,
            name1: st.name1,
            name2: st.name2,
            streamingProcessor: st.streamingProcessor,
            eventSource,
            eventTypes: event_types,
            event_types,
            extensionSettings: extension_settings,
            saveSettingsDebounced: st.saveSettingsDebounced,
            saveChat: st.saveChatConditional,
            reloadCurrentChat: st.reloadCurrentChat,
            substituteParams: st.substituteParams,
            substituteParamsExtended: st.substituteParamsExtended,
            messageFormatting: st.messageFormatting,
            messageFormatter: hooks ? MessageFormatter : undefined,
            powerUserSettings: st.power_user,
            SlashCommandParser: { addCommandObject: (cmd) => { commands[cmd.name] = cmd; } },
            SlashCommand: { fromProps: (props) => props },
            SlashCommandArgument: { fromProps: (props) => props },
            ARGUMENT_TYPE: { STRING: 'string' },
            callGenericPopup: async (content, type) => { popups.push({ content, type }); return 1; },
            POPUP_TYPE: { TEXT: 1, CONFIRM: 2 },
            t: i18n.t,
            translate: i18n.translate,
            getCurrentLocale: i18n.getCurrentLocale,
            addLocaleData: i18n.addLocaleData,
        };
    },
};

// ?settings=<json>: what the user had saved before the extension loads
if (params.get('settings')) extension_settings.regex_perf_kit = JSON.parse(params.get('settings'));
const warnings = [];
const origWarn = console.warn;
console.warn = (...args) => { warnings.push(args.map(String).join(' ')); origWarn(...args); };
if (params.get('old') === '1') engine.RegexProvider.instance = undefined;
if (params.get('prewrap') === '1') { // another extension's wrapper, loaded first
    const inst = engine.RegexProvider.instance;
    const prev = inst.get.bind(inst);
    inst.get = (regexString) => prev(regexString);
}
// The extension sizes some defaults by navigator.deviceMemory: pin it, so the defaults the tests expect do not depend on the machine.
Object.defineProperty(navigator, 'deviceMemory', { value: Number(params.get('memory') ?? 8), configurable: true });
if (params.get('ua')) Object.defineProperty(navigator, 'userAgent', { value: params.get('ua'), configurable: true });
const seenHook = (mes) => mes + ' (seen)';
const addSeenHook = (order) => MessageFormatter.addHook(seenHook, { stage: MessageFormatter.stage.AFTER_REGEX, order });
if (params.get('seenhook') === '1') addSeenHook();
const early = (params.get('early') ?? '').split(',');
if (early.includes('slowEnd')) eventSource.on(event_types.GENERATION_ENDED, () => new Promise((ok) => { window.__endSlow = ok; }));
if (early.includes('regexUi')) {
    eventSource.on(event_types.CHAT_CHANGED, () => { toasts.push(['popup', 'allow the scripts of the card?']); });
    eventSource.on(event_types.PRESET_CHANGED, () => { toasts.push(['popup', 'allow the scripts of the preset?']); });
}
if (variant !== 'none') await import(`/scripts/extensions/third-party/${variant}/index.js`);
if (params.get('ready') !== '0') await eventSource.emit(event_types.APP_READY);

const h = { variant, st, engine, extension_settings, preset, eventSource, event_types, MessageFormatter, addSeenHook, i18n, toasts, commands, popups, calls, warnings };
window.__h = h; // for ad-hoc debugging from the test runner
window.__run = async (name, arg) => (await import('/harness/scenarios.js'))[name](h, arg);
window.__ready = true;

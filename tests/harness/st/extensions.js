// Stand-in for SillyTavern's public/scripts/extensions.js.
export const extension_settings = {
    regex: [],
    disabledExtensions: [],
    character_allowed_regex: [],
    preset_allowed_regex: {},
};

/** The installed extensions, as SillyTavern lists them at start. */
export let extensionNames = ['regex', 'third-party/st-regex-perf'];
export function setExtensionNames(names) { extensionNames = names; }

export async function writeExtensionField() { }

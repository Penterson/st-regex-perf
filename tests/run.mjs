// Browser tests: boots the harness in headless Chrome once per variant and compares what SillyTavern's real
// regex engine produces with no extension ("none"), with the BASELINE commit ("baseline") and with the working
// tree ("current").
// Usage: node tests/run.mjs [name regex]   Chrome: $CHROME_PATH, else google-chrome / chromium on PATH.
import { launch } from './server.mjs';
import { tests } from './cases.mjs';

const { server, browser, close } = await launch();
let context; // the running test's own storage: a page of the one before can hold ⑤'s database for many seconds
const VARIANTS = { none: 'none', baseline: 'baseline', current: 'st-regex-perf' };

/**
 * Opens a fresh harness page.
 * @param {'none'|'baseline'|'current'} variant
 * @param {{locale?: string, hooks?: boolean, settings?: object, prewrap?: boolean, old?: boolean, theme?: boolean, ready?: boolean, seenHook?: boolean, early?: string, memory?: number, ua?: string}} [options]
 */
async function open(variant, { locale = 'en', hooks = true, settings, prewrap = false, old = false, theme = false, ready = true, seenHook = false, early = '', memory, ua } = {}) {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    const extra = (hooks ? '' : '&hooks=0') + (settings ? '&settings=' + encodeURIComponent(JSON.stringify(settings)) : '') + (prewrap ? '&prewrap=1' : '') + (old ? '&old=1' : '') + (theme ? '&theme=1' : '') + (ready ? '' : '&ready=0') + (seenHook ? '&seenhook=1' : '') + (early ? `&early=${early}` : '') + (memory !== undefined ? `&memory=${memory}` : '') + (ua ? '&ua=' + encodeURIComponent(ua) : '');
    await page.goto(`${server.url}/?variant=${VARIANTS[variant]}&locale=${locale}${extra}`);
    await page.waitForFunction('window.__ready === true', { timeout: 20000 }).catch((e) => {
        throw new Error(`harness did not boot (${variant}): ${errors.join(' | ') || e.message}`);
    });
    return {
        page,
        errors,
        run: (name, arg) => page.evaluate((n, a) => window.__run(n, a), name, arg),
        close: () => page.close(),
    };
}

/** Runs one scenario on a fresh page per variant: {none, baseline, current}. */
async function each(name, arg, { variants = Object.keys(VARIANTS), ...options } = {}) {
    const out = {};
    for (const v of variants) {
        const p = await open(v, options);
        try {
            out[v] = await p.run(name, arg);
        } finally {
            await p.close();
        }
        if (p.errors.length) throw new Error(`${v}: page errors: ${p.errors.join(' | ')}`);
    }
    return out;
}

const filter = new RegExp(process.argv[2] ?? '');
let failed = 0;
let passed = 0;
for (const [name, fn] of tests) {
    if (!filter.test(name)) continue;
    const t0 = Date.now();
    context = await browser.createBrowserContext();
    try {
        await fn({ open, each });
        passed++;
        console.log(`  ok  ${name} (${Date.now() - t0} ms)`);
    } catch (e) {
        failed++;
        console.log(`FAIL  ${name}\n      ${String(e?.stack ?? e).split('\n').slice(0, 12).join('\n      ')}`);
    } finally {
        await context.close().catch((e) => console.log(`      (its pages did not close: ${e.message})`)); // a busy computer: the other tests still run
    }
}
await close();
console.log(`\n${passed} passed, ${failed} failed`);
if (!passed && !failed) console.log(`FAIL  no test matches ${filter}`);
process.exit(failed || !passed ? 1 : 0);

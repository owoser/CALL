/**
 * Paste wand anti-misclick guard ("无预览粘贴", default OFF) + HologramLib hard prerequisite.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const mod = (rel) => {
    const p = join(ROOT, 'dist', 'call', 'core', 'src', rel);
    assert.ok(existsSync(p), 'build first: npm run build:fast (missing ' + p + ')');
    return require(p);
};

test('paste wand requires preview by default and allows direct paste only when opted in', () => {
    const { decidePasteWandAction } = mod('user/PasteGuard.js');
    // No preview open
    assert.equal(decidePasteWandAction(false, false), 'block');
    assert.equal(decidePasteWandAction(false, undefined), 'block');
    assert.equal(decidePasteWandAction(false, null), 'block');
    assert.equal(decidePasteWandAction(false, true), 'direct-paste');
    // Preview open -> always confirm preview regardless of setting
    assert.equal(decidePasteWandAction(true, false), 'confirm-preview');
    assert.equal(decidePasteWandAction(true, true), 'confirm-preview');
    assert.equal(decidePasteWandAction(true, undefined), 'confirm-preview');
});

test('HologramLib hard prerequisite throws with GitHub URL when missing', () => {
    const HoloCompat = mod('holo/HoloCompat.js');
    const msgMissing = HoloCompat.missingDependencyMessage({
        installed: false,
        version: 'unknown',
        caps: { bridge: false },
    });
    assert.ok(msgMissing.includes('https://github.com/Ieckseyr/HologramLib'), 'must include GitHub repo URL');
    assert.ok(msgMissing.includes('https://github.com/Ieckseyr/HologramLib/releases'), 'must include releases URL');
    assert.ok(msgMissing.includes('无法启动'), 'must state plugin cannot start');

    const msgUnloaded = HoloCompat.missingDependencyMessage({
        installed: true,
        version: '26.51.11',
        caps: { bridge: false },
    });
    assert.ok(msgUnloaded.includes('26.51.11'), 'must mention detected version');
    assert.ok(msgUnloaded.includes('https://github.com/Ieckseyr/HologramLib'), 'must include GitHub URL');

    // Offline environment has no ll / HologramLib -> requireInstalled must throw
    HoloCompat.reset();
    assert.throws(
        () => HoloCompat.requireInstalled(true),
        (err) => err instanceof Error && err.message.includes('https://github.com/Ieckseyr/HologramLib')
    );
});

test('Holo.ts checks ll.hasExported and app.ts enforces requireInstalled before init()', () => {
    const holoSrc = readFileSync(join(ROOT, 'core/src/holo/Holo.ts'), 'utf8');
    assert.ok(holoSrc.includes('g.hasExported("HologramLib", name)'),
        'Holo.ts must guard ll.import with ll.hasExported so missing HologramLib is never misdetected');

    const appSrc = readFileSync(join(ROOT, 'core/src/app.ts'), 'utf8');
    const mainBody = appSrc.slice(appSrc.indexOf('export default function main()'));
    const reqIdx = mainBody.indexOf('HoloCompat.requireInstalled(true)');
    const initIdx = mainBody.indexOf('if (!init()) return;');
    assert.ok(reqIdx > 0, 'main() must call HoloCompat.requireInstalled(true)');
    assert.ok(reqIdx < initIdx, 'HologramLib check must run before init() registers listeners/commands');
    assert.ok(mainBody.includes('throw e;'), 'missing HologramLib error must be rethrown');
});

test('paste wand guard wiring, chat delivery, settings form, and i18n keys are complete', () => {
    const toolSrc = readFileSync(join(ROOT, 'core/src/user/ToolOperation.ts'), 'utf8');
    assert.ok(toolSrc.includes('decidePasteWandAction('), 'ToolOperation must use decidePasteWandAction');
    assert.ok(toolSrc.includes('dynamic.ToolOperation.paste.needPreview'), 'must use localized warning key');
    assert.ok(toolSrc.includes('MsgType.RAW'), 'blocked paste warning must be sent to chat (MsgType.RAW)');

    const formSrc = readFileSync(join(ROOT, 'core/src/view/SettingForm.ts'), 'utf8');
    assert.ok(formSrc.includes('"pasteWithoutPreview"'), 'otherSettingForm must expose pasteWithoutPreview');
    assert.ok(formSrc.includes('dynamic.SettingForm.otherSettingForm.pasteWithoutPreview'), 'must use localized label');

    const setOpSrc = readFileSync(join(ROOT, 'core/src/user/SettingsOperation.ts'), 'utf8');
    assert.ok(setOpSrc.includes('caPlayer.persistSettings()'), 'SettingsOperation.set must persist changes');

    for (const lang of ['zh_CN', 'zh_TW', 'en_US', 'ru_RU']) {
        const text = readFileSync(join(ROOT, 'assets', 'lang', lang + '.lang'), 'utf8');
        assert.ok(text.includes('dynamic.SettingForm.otherSettingForm.pasteWithoutPreview='), lang + ' missing toggle key');
        assert.ok(text.includes('dynamic.ToolOperation.paste.needPreview='), lang + ' missing warning key');
    }
});

test('config template includes default.pasteWithoutPreview=false and migrates from v13', () => {
    const J = mod('common/JsoncDoc.js');
    const C = mod('common/JsoncConfig.js');
    const tpl = readFileSync(join(ROOT, 'assets/configs.default.jsonc'), 'utf8');
    const parsed = J.parseJsonc(tpl);
    assert.ok(parsed.version >= 14);
    assert.equal(parsed.default.pasteWithoutPreview, false);

    const oldV13 = tpl
        .replace(/"version": \d+,/, '"version": 13,')
        .replace(/\s*\/\/ 允许未开启预览.*\n\s*"pasteWithoutPreview": false,/, '');
    assert.equal(J.parseJsonc(oldV13).default.pasteWithoutPreview, undefined);
    const migrated = C.migrateToTemplate(tpl, oldV13);
    assert.ok(migrated.text != null, 'v13 config must migrate to v14');
    const next = J.parseJsonc(migrated.text);
    assert.equal(next.version, parsed.version);
    assert.equal(next.default.pasteWithoutPreview, false);
});

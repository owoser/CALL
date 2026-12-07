/**
 * Saved/public structure preview (`/ca preview load` + StructureForm "先预览再粘贴").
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

test('PreviewSource keys and complex resolution keep saved structures separate from clipboard', () => {
    const S = mod('structure/PreviewSource.js');
    const clip = { copy1: { name: 'clip' } };
    const saved = {
        kind: 'saved',
        structid: 'MyHouse',
        sliceSid: 'abc12345',
        structure: { name: 'MyHouse', format: 'sgpk' },
        label: 'MyHouse',
    };

    assert.equal(S.sourceKeyOf(undefined), 'clipboard');
    assert.equal(S.sourceKeyOf({ kind: 'clipboard' }), 'clipboard');
    assert.equal(S.sourceKeyOf(saved), 'saved:MyHouse:abc12345');

    // Clipboard source uses clipboard; saved source ignores clipboard (works even when clipboard is empty)
    assert.deepEqual(S.complexOfSource({ kind: 'clipboard' }, clip), clip);
    assert.deepEqual(S.complexOfSource(saved, {}), { abc12345: saved.structure });
    assert.deepEqual(S.complexOfSource(saved, clip), { abc12345: saved.structure });
});

test('resolveNextSource keeps active saved preview when moving with preview wand', () => {
    const S = mod('structure/PreviewSource.js');
    const savedA = { kind: 'saved', structid: 'a', sliceSid: 'a', structure: {}, label: 'A' };
    const savedB = { kind: 'saved', structid: 'b', sliceSid: 'b', structure: {}, label: 'B' };

    assert.deepEqual(S.resolveNextSource(undefined, undefined), { kind: 'clipboard' });
    assert.deepEqual(S.resolveNextSource(undefined, { kind: 'clipboard' }), { kind: 'clipboard' });
    // Moving an active saved preview keeps the saved structure
    assert.equal(S.resolveNextSource(undefined, savedA), savedA);
    // Explicit source always wins
    assert.equal(S.resolveNextSource(savedB, savedA), savedB);
    assert.deepEqual(S.resolveNextSource({ kind: 'clipboard' }, savedA), { kind: 'clipboard' });
});

test('parsePreviewDegrees / parsePreviewMirror / sourceTitleOf normalise command inputs', () => {
    const S = mod('structure/PreviewSource.js');
    assert.equal(S.parsePreviewDegrees(undefined), 0);
    assert.equal(S.parsePreviewDegrees('0_degrees'), 0);
    assert.equal(S.parsePreviewDegrees('90_degrees'), 90);
    assert.equal(S.parsePreviewDegrees('180_degrees'), 180);
    assert.equal(S.parsePreviewDegrees('270_degrees'), 270);
    assert.equal(S.parsePreviewDegrees('-90'), 270);

    assert.equal(S.parsePreviewMirror(undefined), 'none');
    assert.equal(S.parsePreviewMirror('X'), 'x');
    assert.equal(S.parsePreviewMirror('z'), 'z');
    assert.equal(S.parsePreviewMirror('xz'), 'xz');
    assert.equal(S.parsePreviewMirror('invalid'), 'none');

    assert.equal(S.sourceTitleOf({ kind: 'clipboard' }), '§b预览');
    assert.equal(S.sourceTitleOf({ kind: 'saved', structid: '1', sliceSid: '1', structure: {}, label: '城堡' }), '§b预览[城堡]');
});

test('wiring: StructureForm, CACommand, PreviewOperation, PreviewScene, StructureOperation, and lang files', () => {
    const form = readFileSync(join(ROOT, 'core/src/view/StructureForm.ts'), 'utf8');
    assert.ok(form.includes('dynamic.StructureForm.loadOpertionForm.previewFirst'), 'form must include previewFirst toggle');
    assert.ok(form.includes('call preview load ${quoteArg(stData.id)}'), 'previewFirst must quote structure id');
    assert.ok(form.includes('call load ${quoteArg(stData.id)}'), 'direct load fallback must remain quoted');

    const cmd = readFileSync(join(ROOT, 'core/src/CACommand.ts'), 'utf8');
    assert.ok(cmd.includes('cmd.setEnum("pv_load", ["load", "ld"])'), 'CACommand must register pv_load enum');
    assert.ok(cmd.includes('PreviewOperation.load(output, caPlayer, res)'), 'CACommand must route preview load');

    const pvOp = readFileSync(join(ROOT, 'core/src/structure/PreviewOperation.ts'), 'utf8');
    assert.ok(pvOp.includes('public static load('), 'PreviewOperation must expose load()');
    assert.ok(pvOp.includes('StructureOperation.loadTransformed('), 'confirm() must dispatch saved previews to loadTransformed()');

    const pvScene = readFileSync(join(ROOT, 'core/src/structure/PreviewScene.ts'), 'utf8');
    assert.ok(pvScene.includes('scene.sourceKey !== sourceKey'), 'canMove() must force rebuild when source changes');
    assert.ok(pvScene.includes('StructureStore.sliceSidOf(structid)'), 'gatherInfo() must resolve public folder slice aliases');

    const stOp = readFileSync(join(ROOT, 'core/src/structure/StructureOperation.ts'), 'utf8');
    assert.ok(stOp.includes('public static loadTransformed('), 'StructureOperation must expose loadTransformed()');
    assert.ok(stOp.includes('rotatedTargetAreas({ st: resolved }, pos, degrees, mirror, pivot)'), 'undo snapshot must respect pivot');

    for (const lang of ['zh_CN', 'zh_TW', 'en_US', 'ru_RU']) {
        const text = readFileSync(join(ROOT, 'assets', 'lang', lang + '.lang'), 'utf8');
        assert.ok(text.includes('dynamic.StructureForm.loadOpertionForm.previewFirst='), lang + ' missing previewFirst key');
    }
});

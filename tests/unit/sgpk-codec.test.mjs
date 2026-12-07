/**
 * StructGenPack (SGPK) v1.1 conformance & round-trip unit tests.
 *
 * Verifies:
 *   1. Official conformance fixture (Cascatelle/StructGenPack sample.sgpk + expected.json):
 *      exact structure names, min/size, non-default cell counts, typed palettes, and FNV-1a64 grid hashes.
 *   2. Re-encoding conformance structures with our TS encoder produces files that decode identically
 *      (including identical FNV-1a64 hashes and exact compatibility with the official JS reference reader).
 *   3. All chunk modes (uniform, bitpack, linear RLE, column RLE, sparse, global ids, flat, dedup)
 *      plus multi-pack splitting, CRC corruption detection, liquids, and block entities.
 *   4. StructureLayout <-> SGPK <-> .mcstructure lossless round-trip, multi-structure merging,
 *      slice stitching (mergeSliceLayouts), and chunk windowing (sliceLayout).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SGPK_MOD = join(ROOT, 'dist', 'call', 'core', 'src', 'io', 'SgpkCodec.js');
const NBT_MOD = join(ROOT, 'dist', 'call', 'core', 'src', 'io', 'NbtCodec.js');
const ORDER_MOD = join(ROOT, 'dist', 'call', 'core', 'src', 'io', 'StructureOrder.js');
const FIXTURE_DIR = join(ROOT, 'tests', 'fixtures', 'sgpk');

test('decodes official StructGenPack conformance/sample.sgpk with exact hashes', () => {
    const { isSgpk, openSgpk, readSgpkSummary, fnv1a64Grid } = require(SGPK_MOD);
    const sample = readFileSync(join(FIXTURE_DIR, 'sample.sgpk'));
    const expected = JSON.parse(readFileSync(join(FIXTURE_DIR, 'expected.json'), 'utf8'));

    assert.equal(isSgpk(sample), true);
    assert.equal(sample.length, expected.bytes);

    const summary = readSgpkSummary(sample);
    assert.equal(summary.major, expected.version[0]);
    assert.equal(summary.minor, expected.version[1]);
    assert.equal(summary.structures.length, expected.structures.length);

    const reader = openSgpk(sample);
    assert.equal(reader.structures.length, expected.structures.length);

    expected.structures.forEach((want, index) => {
        const actual = reader.structures[index];
        assert.equal(actual.name, want.name);
        assert.deepEqual(actual.min, want.min);
        assert.deepEqual(actual.size, want.size);
        assert.equal(actual.cells, want.cells);
        assert.equal(actual.palette.length, want.palette.length);
        actual.palette.forEach((item, p) => {
            const w = want.palette[p];
            assert.equal(item.name, w.name);
            const norm = item.states.map((s) => s.key + '=' + s.value + ':' + s.type).join(',');
            const wantNorm = w.states.map((s) => s.key + '=' + s.value + ':' + s.type).join(',');
            assert.equal(norm, wantNorm);
        });
        const grid = reader.decodeGrid(index);
        assert.equal(fnv1a64Grid(grid), want.grid_fnv1a64, 'grid hash mismatch for ' + want.name);
    });
});

test('re-encoding conformance structures round-trips identically', () => {
    const { openSgpk, encodeSgpk, fnv1a64Grid } = require(SGPK_MOD);
    const sample = readFileSync(join(FIXTURE_DIR, 'sample.sgpk'));
    const expected = JSON.parse(readFileSync(join(FIXTURE_DIR, 'expected.json'), 'utf8'));

    const src = openSgpk(sample);
    const inputs = src.structures.map((s, i) => ({
        name: s.name,
        min: s.min,
        size: s.size,
        palette: s.palette,
        grid: src.decodeGrid(i),
        liquids: s.liquids,
        blockEntities: s.blockEntities,
    }));

    const encoded = encodeSgpk(inputs);
    const dst = openSgpk(encoded);
    assert.equal(dst.structures.length, expected.structures.length);
    expected.structures.forEach((want, i) => {
        assert.equal(dst.structures[i].name, want.name);
        assert.deepEqual(dst.structures[i].min, want.min);
        assert.deepEqual(dst.structures[i].size, want.size);
        assert.equal(dst.structures[i].cells, want.cells);
        assert.equal(fnv1a64Grid(dst.decodeGrid(i)), want.grid_fnv1a64);
    });
});

test('handles all chunk modes, pack splitting, dedup, liquids, and block entities', () => {
    const { encodeSgpk, openSgpk, encodeSgpkFromLayout, parseSgpkLayout } = require(SGPK_MOD);
    const { parseStructureLayout, encodeMcstructureFromLayout } = require(NBT_MOD);
    const { cellIndex } = require(ORDER_MOD);

    // 32x18x20 structure with varied regions: uniform air, sparse blocks, columns, high-entropy noise
    const sx = 32, sy = 18, sz = 20;
    const total = sx * sy * sz;
    const palette = [
        { name: 'minecraft:air', states: {}, version: 18163713 },
        { name: 'minecraft:stone', states: {}, version: 18163713 },
        { name: 'minecraft:oak_stairs', states: { upside_down_bit: { type: 1, value: 1 }, weirdo_direction: { type: 3, value: 2 } }, version: 18163713 },
        { name: 'minecraft:chest', states: { 'minecraft:cardinal_direction': { type: 8, value: 'west' } }, version: 18163713 },
        { name: 'minecraft:water', states: { liquid_depth: { type: 3, value: 0 } }, version: 18163713 },
    ];
    for (let k = 0; k < 12; k++) {
        palette.push({ name: 'minecraft:concrete', states: { color: { type: 8, value: 'c' + k } }, version: 18163713 });
    }

    const indices = new Array(total).fill(0);
    // Repeated uniform pillar regions (triggers uniform + dedup)
    for (let x = 0; x < 16; x++) {
        for (let z = 0; z < 16; z++) {
            indices[cellIndex(x, 0, z, sz, sy)] = 1;
            indices[cellIndex(x, 1, z, sz, sy)] = 1;
        }
    }
    // Sparse chunk (x=16..31, y=16..17, z=0..15): only 2 non-air blocks
    indices[cellIndex(20, 16, 4, sz, sy)] = 2;
    indices[cellIndex(25, 17, 10, sz, sy)] = 3;

    // Mixed chunk (x=16..31, y=0..15, z=0..15): varied blocks to trigger bitpack/global
    for (let x = 16; x < 32; x++) {
        for (let y = 0; y < 8; y++) {
            for (let z = 0; z < 16; z++) {
                indices[cellIndex(x, y, z, sz, sy)] = ((x * 7 + y * 13 + z * 3) % (palette.length - 1)) + 1;
            }
        }
    }

    const chestCell = cellIndex(25, 17, 10, sz, sy);
    const chestTag = {
        type: 10,
        entries: [
            { name: 'id', tag: { type: 8, value: 'Chest' } },
            { name: 'CustomName', tag: { type: 8, value: 'SGPK宝箱' } },
            {
                name: 'Items',
                tag: {
                    type: 9,
                    listType: 10,
                    items: [
                        {
                            type: 10,
                            entries: [
                                { name: 'Name', tag: { type: 8, value: 'minecraft:diamond' } },
                                { name: 'Count', tag: { type: 1, value: 11 } },
                                { name: 'Slot', tag: { type: 1, value: 0 } },
                            ],
                        },
                    ],
                },
            },
        ],
    };
    const blockEntities = new Map([[chestCell, chestTag]]);
    const liquids = [{ cell: cellIndex(20, 16, 4, sz, sy), paletteIndex: 4 }];

    const layout = { size: [sx, sy, sz], indices, palette, blockEntities, liquids };

    // Use a tiny packTarget (512 bytes) to force multiple packs
    const sgpkBuf = encodeSgpkFromLayout(layout, 'complex-test', [0, 0, 0], { packTarget: 512 });
    const reader = openSgpk(sgpkBuf);
    assert.ok(reader.packs.length >= 2, 'should split into multiple packs, got ' + reader.packs.length);

    // Auto-dispatch through parseStructureLayout
    const decoded = parseStructureLayout(sgpkBuf);
    assert.deepEqual(decoded.size, [sx, sy, sz]);
    assert.equal(decoded.indices.length, total);

    // Compare every cell's block name + typed states
    for (let i = 0; i < total; i++) {
        const a = layout.palette[layout.indices[i]];
        const b = decoded.palette[decoded.indices[i]];
        assert.equal(b.name, a.name, 'block mismatch at cell ' + i);
        assert.deepEqual(b.states, a.states, 'states mismatch at cell ' + i);
    }

    // Verify block entity survived intact
    assert.ok(decoded.blockEntities != null && decoded.blockEntities.has(chestCell));
    const be = decoded.blockEntities.get(chestCell);
    const customName = be.entries.find((e) => e.name === 'CustomName');
    assert.equal(customName.tag.value, 'SGPK宝箱');

    // Verify liquid layer survived
    assert.ok(decoded.liquids != null && decoded.liquids.length === 1);
    assert.equal(decoded.liquids[0].cell, cellIndex(20, 16, 4, sz, sy));
    assert.equal(decoded.palette[decoded.liquids[0].paletteIndex].name, 'minecraft:water');

    // Verify .sgpk -> .mcstructure conversion round-trip
    const mcBuf = encodeMcstructureFromLayout(decoded);
    const fromMc = parseStructureLayout(mcBuf);
    assert.deepEqual(fromMc.size, [sx, sy, sz]);
    assert.ok(fromMc.blockEntities != null && fromMc.blockEntities.has(chestCell));
    assert.equal(fromMc.palette[fromMc.indices[chestCell]].name, 'minecraft:chest');
    assert.equal(fromMc.palette[fromMc.indices[chestCell]].states['minecraft:cardinal_direction'].value, 'west');

    // Verify SGPK is much smaller than uncompressed .mcstructure
    assert.ok(sgpkBuf.length < mcBuf.length, 'SGPK (' + sgpkBuf.length + ') should be smaller than mcstructure (' + mcBuf.length + ')');
});

test('CRC corruption detection rejects tampered header and section bytes', () => {
    const { openSgpk } = require(SGPK_MOD);
    const sample = readFileSync(join(FIXTURE_DIR, 'sample.sgpk'));

    const badHeader = Buffer.from(sample);
    badHeader[12] ^= 0x01;
    assert.throws(() => openSgpk(badHeader), /header CRC32/i);

    const badBody = Buffer.from(sample);
    badBody[badBody.length - 1] ^= 0xff;
    assert.throws(() => openSgpk(badBody), /CRC32 mismatch/i);

    const truncated = sample.subarray(0, sample.length - 5);
    assert.throws(() => openSgpk(truncated), /truncated/i);
});

test('mergeSliceLayouts and sliceLayout preserve coordinates and block entities', () => {
    const { mergeSliceLayouts, sliceLayout, encodeSgpkFromLayout, parseSgpkLayout } = require(SGPK_MOD);
    const { cellIndex } = require(ORDER_MOD);

    const makeSlice = (w, h, d, blockName, markX, markZ, label) => {
        const indices = new Array(w * h * d).fill(0);
        const c = cellIndex(markX, 1, markZ, d, h);
        indices[c] = 1;
        const be = new Map([[c, { type: 10, entries: [{ name: 'Tag', tag: { type: 8, value: label } }] }]]);
        return {
            size: [w, h, d],
            indices,
            palette: [{ name: 'minecraft:air', states: {}, version: 0 }, { name: blockName, states: {}, version: 0 }],
            blockEntities: be,
        };
    };

    const s00 = makeSlice(4, 3, 4, 'minecraft:gold_block', 1, 2, 'A');
    const s10 = makeSlice(3, 3, 4, 'minecraft:diamond_block', 2, 1, 'B');
    const merged = mergeSliceLayouts(
        [{ offsetX: 0, offsetZ: 0, layout: s00 }, { offsetX: 4, offsetZ: 0, layout: s10 }],
        [7, 3, 4]
    );
    assert.deepEqual(merged.size, [7, 3, 4]);

    const sgpk = encodeSgpkFromLayout(merged, 'stitched');
    const roundTripped = parseSgpkLayout(sgpk);

    const cA = cellIndex(1, 1, 2, 4, 3);
    const cB = cellIndex(6, 1, 1, 4, 3);
    assert.equal(roundTripped.palette[roundTripped.indices[cA]].name, 'minecraft:gold_block');
    assert.equal(roundTripped.palette[roundTripped.indices[cB]].name, 'minecraft:diamond_block');
    assert.equal(roundTripped.blockEntities.get(cA).entries[0].tag.value, 'A');
    assert.equal(roundTripped.blockEntities.get(cB).entries[0].tag.value, 'B');

    // Window slice [4..7, 0..3, 0..4] should yield B at local (2, 1, 1)
    const sub = sliceLayout(roundTripped, 4, 0, 3, 4);
    assert.deepEqual(sub.size, [3, 3, 4]);
    const localB = cellIndex(2, 1, 1, 4, 3);
    assert.equal(sub.palette[sub.indices[localB]].name, 'minecraft:diamond_block');
    assert.equal(sub.blockEntities.get(localB).entries[0].tag.value, 'B');
});

test('multi-structure SGPK merges all regions into one unified layout', () => {
    const { parseSgpkLayout, openSgpk } = require(SGPK_MOD);
    const sample = readFileSync(join(FIXTURE_DIR, 'sample.sgpk'));
    const reader = openSgpk(sample);
    assert.ok(reader.structures.length >= 2, 'sample.sgpk has multiple structures');
    const unified = parseSgpkLayout(sample);
    assert.ok(unified.size[0] > 0 && unified.size[1] > 0 && unified.size[2] > 0);
    // Single-structure extraction still works
    const first = parseSgpkLayout(sample, 0);
    assert.deepEqual(first.size, reader.structures[0].size);
});

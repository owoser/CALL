/**
 * ExtraBlock (waterlogged / liquid layer 1) pipeline unit tests.
 *
 * Verifies:
 *   1. SGPK round-trip + transformLayout(90 deg) + sliceLayout preserve liquid layer cells.
 *   2. ExtraBlock writes liquids when a C++ bridge is present and clears residual liquid
 *      on writeAir cells without liquids.
 *   3. Graceful degradation + counters when no bridge is installed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SGPK_MOD = join(ROOT, 'dist', 'call', 'core', 'src', 'io', 'SgpkCodec.js');
const NBT_MOD = join(ROOT, 'dist', 'call', 'core', 'src', 'io', 'NbtCodec.js');
const ORDER_MOD = join(ROOT, 'dist', 'call', 'core', 'src', 'io', 'StructureOrder.js');
const EXTRA_MOD = join(ROOT, 'dist', 'call', 'core', 'src', 'holo', 'ExtraBlock.js');


test('liquids survive SGPK encode -> decode -> 90 deg rotation -> sliceLayout windowing', () => {
    const { encodeSgpkFromLayout, parseSgpkLayout, sliceLayout } = require(SGPK_MOD);
    const { transformLayout } = require(NBT_MOD);
    const { cellIndex } = require(ORDER_MOD);

    // 4x2x3 box; waterlogged oak_stairs at (1, 0, 2)
    const sx = 4, sy = 2, sz = 3;
    const indices = new Array(sx * sy * sz).fill(0);
    const stairsCell = cellIndex(1, 0, 2, sz, sy);
    indices[stairsCell] = 1;

    const palette = [
        { name: 'minecraft:air', states: {}, version: 0 },
        { name: 'minecraft:oak_stairs', states: { weirdo_direction: { type: 3, value: 0 } }, version: 0 },
        { name: 'minecraft:water', states: { liquid_depth: { type: 3, value: 0 } }, version: 0 },
    ];
    const layout = {
        size: [sx, sy, sz],
        indices,
        palette,
        liquids: [{ cell: stairsCell, paletteIndex: 2 }],
    };

    const buf = encodeSgpkFromLayout(layout, 'waterlogged-test');
    const decoded = parseSgpkLayout(buf);
    assert.equal(decoded.liquids?.length, 1);
    assert.equal(decoded.liquids[0].cell, stairsCell);
    assert.equal(decoded.palette[decoded.liquids[0].paletteIndex].name, 'minecraft:water');

    // Rotate 90 deg clockwise: 4x2x3 -> 3x2x4, (x=1, z=2) -> (rx = sz-1-z = 0, rz = x = 1)
    const rotated = transformLayout(decoded, { rotation: 90, mirror: 'none' });
    assert.deepEqual(rotated.size, [3, 2, 4]);
    assert.equal(rotated.liquids?.length, 1);
    const wantRotCell = cellIndex(0, 0, 1, 4, 2);
    assert.equal(rotated.liquids[0].cell, wantRotCell);
    assert.equal(rotated.palette[rotated.indices[wantRotCell]].name, 'minecraft:oak_stairs');

    // Slice window [0..2, 0..2, 1..3] should map (0, 0, 1) -> local (0, 0, 0)
    const sub = sliceLayout(rotated, 0, 1, 2, 2);
    assert.deepEqual(sub.size, [2, 2, 2]);
    assert.equal(sub.liquids?.length, 1);
    assert.equal(sub.liquids[0].cell, cellIndex(0, 0, 0, 2, 2));
});

test('ExtraBlock bridge writes waterlogged cells, clears dry cells, and degrades cleanly without bridge', () => {
    const { ExtraBlock, statesSnbtOf } = require(EXTRA_MOD);

    // 1. No bridge installed -> degrades silently
    ExtraBlock._setTestWriter(null);
    assert.equal(ExtraBlock.available(), false);
    assert.equal(ExtraBlock.set(1, 2, 3, 0, 'minecraft:water', '{liquid_depth:0}'), false);
    ExtraBlock.noteSkipped(5);
    assert.equal(ExtraBlock.stats().skippedNoBridge, 6);

    // 2. Mock native bridge installed -> records writes and clears
    const calls = [];
    ExtraBlock._setTestWriter((x, y, z, dim, name, snbt) => {
        calls.push({ x, y, z, dim, name, snbt });
        return true;
    }, 'MockBridge.setExtraBlock');

    assert.equal(ExtraBlock.available(), true);
    assert.equal(ExtraBlock.provider(), 'MockBridge.setExtraBlock');
    const snbt = statesSnbtOf({ liquid_depth: { type: 3, value: 0 }, falling: { type: 1, value: 0 } });
    assert.equal(snbt, '{liquid_depth:0,falling:0b}');

    assert.equal(ExtraBlock.set(10, 64, -5, 0, 'minecraft:water', snbt), true);
    assert.equal(ExtraBlock.clear(11, 64, -5, 0), true);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], { x: 10, y: 64, z: -5, dim: 0, name: 'minecraft:water', snbt });
    assert.deepEqual(calls[1], { x: 11, y: 64, z: -5, dim: 0, name: 'minecraft:air', snbt: '{}' });
    assert.equal(ExtraBlock.stats().written, 1);
    assert.equal(ExtraBlock.stats().cleared, 1);

    ExtraBlock.reset();
});

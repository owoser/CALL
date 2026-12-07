/**
 * SGPK streaming, empty-chunk omission, fast encode profile, 3D greedy /fill merging,
 * TargetHint, placeTickBudgetMs, and skipAirOnPaste.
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

test('SGPK omits all-air chunks from bitmap and streams Pack-by-Pack with uniform fast path', async () => {
    const Sgpk = mod('io/SgpkCodec.js');
    const { cellIndex } = mod('io/StructureOrder.js');
    const sx = 64, sy = 32, sz = 64;
    const total = sx * sy * sz; // 131,072 cells (32 chunks of 16x16x16)
    const indices = new Array(total).fill(0);
    const palette = [
        { name: 'minecraft:air', states: {}, version: 0 },
        { name: 'minecraft:stone', states: {}, version: 0 },
        { name: 'minecraft:oak_stairs', states: { weirdo_direction: { type: 3, value: 2 } }, version: 0 },
    ];
    // Chunk (0,0,0): uniform stone (4096 cells)
    for (let x = 0; x < 16; x++)
        for (let y = 0; y < 16; y++)
            for (let z = 0; z < 16; z++)
                indices[cellIndex(x, y, z, sz, sy)] = 1;
    // Chunk (3,1,3): 2 oak stairs (sparse)
    indices[cellIndex(50, 20, 50, sz, sy)] = 2;
    indices[cellIndex(51, 20, 50, sz, sy)] = 2;

    const layout = { size: [sx, sy, sz], indices, palette };
    for (const profile of ['fast', 'balanced']) {
        const buf = Sgpk.encodeSgpkFromLayout(layout, 'sparse_test', [0, 0, 0], { profile });
        const reader = Sgpk.openSgpkStreaming(buf);
        assert.equal(reader.structures.length, 1);
        assert.equal(reader.structures[0].chunkCount, 2, profile + ': only 2 non-empty chunks should be stored out of 32');

        let uniformCount = 0;
        let mixedCount = 0;
        let emptyCount = 0;
        let coveredCells = 0;
        await reader.streamStructure(0, {
            onChunk(ch) {
                coveredCells += ch.dx * ch.dy * ch.dz;
                if (ch.uniform) {
                    uniformCount++;
                    assert.equal(ch.uniformId, 1);
                } else {
                    mixedCount++;
                }
            },
            onEmptyChunk(em) {
                emptyCount++;
                coveredCells += em.dx * em.dy * em.dz;
            },
        });
        assert.equal(uniformCount, 1, profile + ': 1 uniform stone chunk');
        assert.equal(mixedCount, 1, profile + ': 1 mixed stairs chunk');
        assert.equal(emptyCount, 30, profile + ': 30 omitted all-air chunks');
        assert.equal(coveredCells, total, profile + ': streaming covers 100% of volume');

        // Standard parseSgpkLayout round-trips identically
        const decoded = Sgpk.parseSgpkLayout(buf);
        assert.deepEqual(decoded.size, [sx, sy, sz]);
        assert.equal(decoded.indices[cellIndex(5, 5, 5, sz, sy)], 1);
        assert.equal(decoded.indices[cellIndex(50, 20, 50, sz, sy)], 2);
        assert.equal(decoded.indices[cellIndex(20, 10, 20, sz, sy)], 0);
    }
});

test('mergeGreedyBoxes collapses solid regions and respects minVolume / maxVolume', () => {
    const F = mod('structure/FastFillPlan.js');
    const sx = 8, sy = 4, sz = 6;
    const grid = new Int32Array(sx * sy * sz).fill(1);
    // Punch one isolated special cell in the middle
    const specialIdx = 3 * (sy * sz) + 1 * sz + 2;
    grid[specialIdx] = 9;

    const { boxes, covered } = F.mergeGreedyBoxes(
        sx, sy, sz,
        (i) => grid[i],
        (p) => p === 1,
        4
    );
    assert.ok(boxes.length <= 8, 'should collapse into a handful of boxes, got ' + boxes.length);
    assert.equal(covered[specialIdx], 0, 'ineligible cell must stay uncovered');
    let boxSum = 0;
    for (const b of boxes) boxSum += b.volume;
    assert.ok(boxSum >= sx * sy * sz - 4, 'almost all stone cells covered by /fill boxes: ' + boxSum);
});

test('TargetHint tracks all-air sub-chunks, stateless names, and exact containers', () => {
    const F = mod('structure/FastFillPlan.js');
    const { cellIndex } = mod('io/StructureOrder.js');
    const sx = 32, sy = 16, sz = 32;
    const indices = new Array(sx * sy * sz).fill(0);
    const palette = [
        { name: 'minecraft:air', states: {}, version: 0 },
        { name: 'minecraft:stone', states: {}, version: 0 },
        { name: 'minecraft:chest', states: { 'minecraft:cardinal_direction': { type: 8, value: 'north' } }, version: 0 },
    ];
    indices[cellIndex(20, 2, 20, sz, sy)] = 1;
    indices[cellIndex(22, 3, 22, sz, sy)] = 2;

    const hint = F.buildTargetHint(100, 64, 200, 0, { size: [sx, sy, sz], indices, palette });
    assert.equal(hint.isBoxAllAir(100, 64, 200, 115, 79, 215), true, 'empty 16^3 chunk must be O(1) air');
    assert.equal(hint.isBoxAllAir(116, 64, 216, 131, 79, 231), false, 'chunk with stone/chest is not air');
    assert.equal(hint.statelessNameAt(120, 66, 220), 'minecraft:stone');
    assert.equal(hint.statelessNameAt(122, 67, 222), '', 'stateful chest returns empty stateless name');
    assert.deepEqual(hint.containersInBox(100, 64, 200, 131, 79, 231), [[122, 67, 222]]);
    hint.markContainerCleared(122, 67, 222);
    assert.deepEqual(hint.containersInBox(100, 64, 200, 131, 79, 231), []);
});

test('transformBoxXZ matches exact cell-by-cell transform bounds for all 16 rotation/mirror combos', () => {
    const F = mod('structure/FastFillPlan.js');
    const sx = 19, sz = 11;
    for (const rot of [0, 90, 180, 270]) {
        for (const mx of [false, true]) {
            for (const mz of [false, true]) {
                const box = F.transformBoxXZ(2, 3, 7, 9, sx, sz, mx, mz, rot);
                let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
                for (let x = 2; x <= 7; x++) {
                    for (let z = 3; z <= 9; z++) {
                        const [rx, rz] = F.transformXZ(x, z, sx, sz, mx, mz, rot);
                        minX = Math.min(minX, rx); maxX = Math.max(maxX, rx);
                        minZ = Math.min(minZ, rz); maxZ = Math.max(maxZ, rz);
                    }
                }
                assert.deepEqual(box, { rx0: minX, rz0: minZ, rx1: maxX, rz1: maxZ });
            }
        }
    }
});

test('config v15 includes placeTickBudgetMs=15, traversalWaitTime=0, fillWaitTime=0, default.skipAirOnPaste=true', () => {
    const J = mod('common/JsoncDoc.js');
    const tpl = readFileSync(join(ROOT, 'assets/configs.default.jsonc'), 'utf8');
    const parsed = J.parseJsonc(tpl);
    assert.equal(parsed.version, 15);
    assert.equal(parsed.placeTickBudgetMs, 15);
    assert.equal(parsed.traversalWaitTime, 0);
    assert.equal(parsed.fillWaitTime, 0);
    assert.equal(parsed.default.skipAirOnPaste, true);

    const form = readFileSync(join(ROOT, 'core/src/view/SettingForm.ts'), 'utf8');
    assert.ok(form.includes('"skipAirOnPaste"'), 'SettingForm must expose skipAirOnPaste');
    for (const lang of ['zh_CN', 'zh_TW', 'en_US', 'ru_RU']) {
        const text = readFileSync(join(ROOT, 'assets/lang', lang + '.lang'), 'utf8');
        assert.ok(text.includes('dynamic.SettingForm.otherSettingForm.skipAirOnPaste='), lang + ' missing skipAirOnPaste');
    }
});

test('placeSgpkStreamAsync enforces maxRestoreBlocks per 64x64 slice (allows 7M+ total sparse SGPK, still blocks oversized slice)', async () => {
    const Sgpk = mod('io/SgpkCodec.js');
    const { Pos3 } = mod('common/Pos3.js');

    // Construct a 256x112x256 (7,340,032 cells > 2,000,000) SGPK with 1 non-air stone block!
    // Largest 64x64 slice is 64*112*64 = 458,752 <= 2,000,000.
    const sx = 256, sy = 112, sz = 256;
    const buf = Sgpk.encodeSgpk([{
        name: 'huge_sparse',
        min: [0, 0, 0],
        size: [sx, sy, sz],
        palette: [
            { name: 'minecraft:air', states: [] },
            { name: 'minecraft:stone', states: [] },
        ],
        grid: (() => {
            const g = new Int32Array(sx * sy * sz);
            g[0] = 1; // single stone at (0,0,0)
            return g;
        })(),
    }], { profile: 'fast' });

    const calls = [];
    const saved = {
        mc: globalThis.mc,
        ll: globalThis.ll,
        logger: globalThis.logger,
        JsonConfigFile: globalThis.JsonConfigFile,
    };
    const fakeCfg = { maxRestoreBlocks: 2000000, silentContainerClear: false, placeTickBudgetMs: 15 };
    globalThis.JsonConfigFile = class {
        constructor() {}
        get(k, d) { return k in fakeCfg ? fakeCfg[k] : d; }
        set(k, v) { fakeCfg[k] = v; return true; }
        init() { return true; }
        reload() { return true; }
    };
    globalThis.logger = { info() {}, warn() {}, error() {}, debug() {} };
    globalThis.ll = { hasExported: () => false, import: () => () => null };
    globalThis.mc = {
        setBlock: (x, y, z, d, name) => { calls.push([x, y, z, name]); return true; },
        getBlock: () => ({ type: 'minecraft:air', setNbt: () => true, hasContainer: () => false }),
    };

    try {
        const Placement = mod('structure/StructurePlacement.js');
        const Config = mod('common/Config.js').default;
        const origGet = Config.get;
        try {
            Config.get = (file, key, def) => (key in fakeCfg ? fakeCfg[key] : def);
            const ensured = [];
            const written = await Placement.placeSgpkStreamAsync(buf, new Pos3(10, 64, 20, 0), 2000, {
                restore: true,
                writeAir: false,
                useFill: false,
                ensureAreaLoaded: async (x0, y0, z0, x1, y1, z1) => {
                    ensured.push([x0, y0, z0, x1, y1, z1]);
                    return true;
                },
            });
            assert.equal(written, 1, 'should write the single stone block in 7.34M sparse SGPK');
            assert.equal(calls.length, 1);
            assert.deepEqual(calls[0], [10, 64, 20, 'minecraft:stone']);
            assert.equal(ensured.length, 1, 'only the single non-empty chunk should request ensureAreaLoaded');

            // Lower maxRestoreBlocks below one 64x64 slice (458,752 > 40,000) -> MUST throw
            fakeCfg.maxRestoreBlocks = 40000;
            await assert.rejects(
                () => Placement.placeSgpkStreamAsync(buf, new Pos3(10, 64, 20, 0), 2000, { restore: true, writeAir: false }),
                /458752 > 40000/
            );
        } finally {
            Config.get = origGet;
        }
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete globalThis[k];
            else globalThis[k] = v;
        }
    }
});

test('formatFillStates renders byte->bool, int, string, namespaced keys and rejects invalid types', () => {
    const Fast = mod('structure/FastFillPlan.js');
    assert.equal(Fast.formatFillStates(undefined), '');
    assert.equal(Fast.formatFillStates({}), '');
    assert.equal(
        Fast.formatFillStates({
            weirdo_direction: { type: 3, value: 2 },
            upside_down_bit: { type: 1, value: 1 },
            open_bit: { type: 1, value: 0 },
        }),
        '["weirdo_direction"=2,"upside_down_bit"=true,"open_bit"=false]'
    );
    assert.equal(
        Fast.formatFillStates({
            'minecraft:vertical_half': { type: 8, value: 'top' },
        }),
        '["minecraft:vertical_half"="top"]'
    );
    assert.equal(Fast.formatFillStates({ bad: { type: 1, value: 2 } }), null, 'non-bool byte must fall back');
    assert.equal(Fast.formatFillStates({ bad: { type: 5, value: 1.5 } }), null, 'float state must fall back');
    assert.equal(Fast.formatFillStates({ 'bad key': { type: 3, value: 1 } }), null, 'illegal key must fall back');
});

test('isFillUnsafeBlock allows structural blocks & trapdoors/sandstone while excluding doors/liquids/gravity', () => {
    const Fast = mod('structure/FastFillPlan.js');
    assert.equal(Fast.isFillUnsafeBlock('minecraft:oak_stairs'), false);
    assert.equal(Fast.isFillUnsafeBlock('minecraft:oak_log'), false);
    assert.equal(Fast.isFillUnsafeBlock('minecraft:smooth_stone_slab'), false);
    assert.equal(Fast.isFillUnsafeBlock('minecraft:spruce_trapdoor'), false);
    assert.equal(Fast.isFillUnsafeBlock('minecraft:sandstone'), false);
    assert.equal(Fast.isFillUnsafeBlock('minecraft:red_sandstone_stairs'), false);
    assert.equal(Fast.isFillUnsafeBlock('minecraft:oak_door'), true);
    assert.equal(Fast.isFillUnsafeBlock('minecraft:sand'), true);
    assert.equal(Fast.isFillUnsafeBlock('minecraft:water'), true);
    assert.equal(Fast.isFillUnsafeBlock('minecraft:redstone_wire'), true);
});

test('planMacroTiles groups 256x112x256 chunks strictly by (tx, tz, ty) with zero slice thrashing', () => {
    const Fast = mod('structure/FastFillPlan.js');
    const chunks = [];
    // Populate chunks in SGPK (cy, cz, cx) order across 4x4 horizontal 64x64 slices
    for (let cy = 0; cy < 7; cy++) {
        for (let cz = 0; cz < 16; cz++) {
            for (let cx = 0; cx < 16; cx++) {
                chunks.push([cx, cy, cz, 0, 0]);
            }
        }
    }
    const tiles = Fast.planMacroTiles([0, 0, 0], [256, 112, 256], chunks, false, false, 0, false, 64);
    // 4 * 4 horizontal slices * 2 vertical 64-high layers = 32 macro tiles
    assert.equal(tiles.length, 32);
    // Verify horizontal slice (tx, tz) never revisits an earlier slice after moving on
    const seenSlices = new Set();
    let prevSlice = '';
    for (const tile of tiles) {
        const s = tile.tx + ',' + tile.tz;
        if (s !== prevSlice) {
            assert.ok(!seenSlices.has(s), 'horizontal slice revisited (would thrash tickingarea): ' + s);
            seenSlices.add(s);
            prevSlice = s;
        }
    }
    assert.equal(seenSlices.size, 16);
});

test('placeSgpkStreamAsync merges stateful blocks across 16x16 chunk borders into single /fill, supports nether /execute, and circuit-breaks rejected /fill', async () => {
    const Sgpk = mod('io/SgpkCodec.js');
    const { Pos3 } = mod('common/Pos3.js');

    // 32x1x4 strip spanning TWO 16x16x16 SGPK chunks:
    //   z=0..1: 32x1x2 oak_stairs (stateful, should merge into ONE 32x1x2 /fill across chunk border!)
    //   z=2..3: 32x1x2 custom:weird_block with state (mock rejects /fill -> circuit-breaks once and falls back to setNbt)
    const sx = 32, sy = 1, sz = 4;
    const indices = new Array(sx * sy * sz).fill(0);
    for (let x = 0; x < sx; x++) {
        for (let z = 0; z < sz; z++) {
            indices[x * sy * sz + 0 * sz + z] = z < 2 ? 1 : 2;
        }
    }
    const buf = Sgpk.encodeSgpkFromLayout({
        size: [sx, sy, sz],
        indices,
        palette: [
            { name: 'minecraft:air', states: {}, version: 0 },
            { name: 'minecraft:oak_stairs', states: { weirdo_direction: { type: 3, value: 2 }, upside_down_bit: { type: 1, value: 1 } }, version: 0 },
            { name: 'custom:weird_block', states: { mode: { type: 3, value: 7 } }, version: 0 },
        ],
    }, 'cross_chunk_stateful', [0, 0, 0], { profile: 'fast' });

    const cmds = [];
    let nbtWrites = 0;
    const saved = {
        mc: globalThis.mc,
        ll: globalThis.ll,
        logger: globalThis.logger,
        JsonConfigFile: globalThis.JsonConfigFile,
        NbtCompound: globalThis.NbtCompound,
        NbtString: globalThis.NbtString,
        NbtInt: globalThis.NbtInt,
        NbtByte: globalThis.NbtByte,
    };
    const fakeCfg = { maxRestoreBlocks: 2000000, silentContainerClear: false, placeTickBudgetMs: 15 };
    globalThis.JsonConfigFile = class {
        constructor() {}
        get(k, d) { return k in fakeCfg ? fakeCfg[k] : d; }
        set(k, v) { fakeCfg[k] = v; return true; }
        init() { return true; }
        reload() { return true; }
    };
    globalThis.logger = { info() {}, warn() {}, error() {}, debug() {} };
    globalThis.ll = { hasExported: () => false, import: () => () => null };
    globalThis.NbtCompound = class { constructor(v) { this.v = v; } };
    globalThis.NbtString = class { constructor(v) { this.v = v; } };
    globalThis.NbtInt = class { constructor(v) { this.v = v; } };
    globalThis.NbtByte = class { constructor(v) { this.v = v; } };
    globalThis.mc = {
        runcmdEx: (cmd) => {
            cmds.push(cmd);
            if (cmd.includes('custom:weird_block')) {
                return { success: false, output: 'Syntax error: unexpected state' };
            }
            return { success: true, output: '64 blocks filled' };
        },
        setBlock: () => true,
        getBlock: () => ({
            type: 'minecraft:air',
            setNbt: () => { nbtWrites++; return true; },
            hasContainer: () => false,
        }),
    };

    try {
        const Placement = mod('structure/StructurePlacement.js');
        const Config = mod('common/Config.js').default;
        const origGet = Config.get;
        try {
            Config.get = (file, key, def) => (key in fakeCfg ? fakeCfg[key] : def);
            // Place in Nether (dimid = 1) to verify /execute in nether run fill ...
            const written = await Placement.placeSgpkStreamAsync(buf, new Pos3(100, 64, 200, 1), 2000, {
                restore: true,
                writeAir: false,
            });
            assert.equal(written, 128, 'all 64 stairs + 64 fallback custom blocks should be written');
            const stairCmds = cmds.filter((c) => c.includes('minecraft:oak_stairs'));
            assert.equal(stairCmds.length, 1, 'cross-chunk 32x1x2 stairs must merge into ONE /fill command');
            assert.ok(stairCmds[0].startsWith('/execute in nether run fill 100 64 200 131 64 201 minecraft:oak_stairs '), 'got: ' + stairCmds[0]);
            assert.ok(stairCmds[0].includes('"weirdo_direction"=2') && stairCmds[0].includes('"upside_down_bit"=true'), 'got: ' + stairCmds[0]);
            const weirdCmds = cmds.filter((c) => c.includes('custom:weird_block'));
            assert.equal(weirdCmds.length, 1, 'rejected block must circuit-break after 1 attempt');
            assert.equal(nbtWrites, 64, 'rejected box must cleanly fall back to 64 per-cell setNbt writes');
        } finally {
            Config.get = origGet;
        }
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete globalThis[k];
            else globalThis[k] = v;
        }
    }
});

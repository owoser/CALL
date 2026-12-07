import Config from "../common/Config";
import Area3 from "../common/Area3";
import { Pos3, Vec3Tuple } from "../common/Pos3";
import { shouldWriteTarget } from "../game/SafeArgs";
import { afterBlockEntity } from "../holo/PasteSync";

/**
 * Structure placement helpers.
 *
 * WHAT THE PLATFORM ACTUALLY DOES (verified with tests/live on LL 26.51.x / LSE 0.22.x)
 * -----------------------------------------------------------------------------------
 *   mc.getStructure(pos1, pos2)   works, NBT is correct.
 *   mc.setStructure(nbt, pos)     with engine-captured NBT: silently does nothing.
 *                                 with a hand-built template: ACCESS VIOLATION inside
 *                                 StructureTemplate::placeInWorld (0xC0000005, null
 *                                 deref) -> the server process dies and every player is
 *                                 dropped. This is the crash 1.6.1 users hit whenever
 *                                 they pasted or generated a shape.
 *   /structure save|load|delete    works.
 *
 * Two placement mechanisms are therefore used, and neither touches mc.setStructure:
 *
 *   1. Structures that already live in the game's structure store are placed with
 *      /structure load - see NBTService (copy / paste / undo / save / load).
 *   2. Structures that only exist as NBT in memory (generated shapes, imported files)
 *      are written block by block with Block.setNbt() - see placeByBlocks().
 *
 * The old +1 offset hack is gone: /structure load places the template's minimum corner
 * exactly on the given position, and placeByBlocks() does the same.
 */

// ---------------------------------------------------------------- mirrors / rotation
/** Mirror name from the command layer -> integer used by the engine API. */
export function mirrorToIndex(mirror: string | number | null | undefined): 0 | 1 | 2 | 3 {
    if (typeof mirror === "number") {
        return (mirror >= 0 && mirror <= 3 ? mirror : 0) as 0 | 1 | 2 | 3;
    }
    switch (String(mirror ?? "").toLowerCase()) {
        case "x":
        case "1":
            return 1;
        case "z":
        case "2":
            return 2;
        case "xz":
        case "3":
            return 3;
        default:
            return 0;
    }
}

/** Mirror name -> token accepted by /structure load. */
export function mirrorToToken(mirror: string | number | null | undefined): string {
    switch (mirrorToIndex(mirror)) {
        case 1:
            return "x";
        case 2:
            return "z";
        case 3:
            return "xz";
        default:
            return "none";
    }
}

/** Rotation in degrees -> integer steps (0..4). */
export function rotationToIndex(degrees: string | number | null | undefined): number {
    const n = typeof degrees === "number" ? degrees : parseFloat(String(degrees ?? "0"));
    if (!Number.isFinite(n)) return 0;
    const steps = Math.round((((n % 360) + 360) % 360) / 90);
    return steps > 4 ? 0 : steps;
}

/** Rotation in degrees -> token accepted by /structure load. */
export function rotationToToken(degrees: string | number | null | undefined): string {
    return rotationToIndex(degrees) * 90 + "_degrees";
}

// --------------------------------------------------------------------- geometry
/**
 * The world region a placement of `size` blocks at `pos` actually covers.
 * Used for undo snapshots - getting this wrong is what made `/ca undo` restore the
 * wrong box after a paste or a generated shape.
 */
export function coveredArea(pos: Pos3, size: Vec3Tuple): Area3 {
    const sx = Math.max(1, Math.round(size[0] || 1));
    const sy = Math.max(1, Math.round(size[1] || 1));
    const sz = Math.max(1, Math.round(size[2] || 1));
    return new Area3(
        new Pos3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z), pos.dimid),
        new Pos3(Math.floor(pos.x) + sx - 1, Math.floor(pos.y) + sy - 1, Math.floor(pos.z) + sz - 1, pos.dimid)
    );
}

import { StructureLayout, NbtTag, NbtTypedValue, decodeCompoundTag, parseStructureLayout, snbtOf, toLseTag, transformLayout, TransformOptions } from "../io/NbtCodec";
import { DecodedChunkFast, isSgpk, mergeSliceLayouts, openSgpkStreaming, parseSgpkLayout, sgpkItemToLayoutEntry } from "../io/SgpkCodec";
import { remapStates } from "./StateRemap";
import { fillCommand, runNow } from "../game/Cmd";
import { classifyCmdError } from "../game/Chunks";
import ExtraBlock, { statesSnbtOf } from "../holo/ExtraBlock";
import { describeError, logFailure } from "../util/Safe";
import { clearContainerForWrite } from "./ContainerClear";
import {
    MAX_FILL_VOLUME,
    TargetHint,
    buildTargetHint,
    decideTickBudgetMs,
    formatFillStates,
    isAirBlockName,
    isBlockEntityCarrier,
    isFillUnsafeBlock,
    mayHoldContainer,
    mergeGreedyBoxes,
    normaliseDeg,
    planMacroTiles,
    transformBoxXZ,
    transformXZ,
} from "./FastFillPlan";

// --------------------------------------------------- per-block placement (bytes)
/**
 * Linear index of a cell inside block_indices.
 *
 * THIS IS THE FORMAT SPEC, NOT A GUESS. From the Bedrock .mcstructure documentation
 * (tryashtar's "Bedrock mcstructure file format", wiki.bedrock.dev/nbt/mcstructure):
 *
 *   "Entries proceed in ZYX order from the lowest corner to the highest one."
 *   index -> coords:  (i / SZ / SY, i / SZ % SY, i % SZ)
 *   coords -> index:  SZ*SY*X + SZ*Y + Z
 *
 * i.e. Z varies fastest, then Y, then X.
 *
 * 3.0.0 used "Y varies fastest" --- i.e. `(x * sz + z) * sy + y` --- which transposed
 * every pasted structure: a wall standing in the XY plane came out lying flat in the XZ
 * plane. It slipped through testing because the only copy/paste test used a 4x2x4 region
 * (so sx === sz, hiding the swap) with markers on index 0 and index N-1, which map to
 * themselves under any axis permutation.
 */
export { cellIndex, cellCoords } from "../io/StructureOrder";
import { cellCoords } from "../io/StructureOrder";

/** Rebuild one block state as the NbtTag LSE expects. */
function stateTag(state: NbtTypedValue): any | null {
    const v = state.value;
    try {
        switch (state.type) {
            case 1: return new NbtByte(Number(v) ? 1 : 0);
            case 2: return new NbtShort(Number(v));
            case 3: return new NbtInt(Number(v));
            // Long states do not occur in practice, and the LSE typings only accept a
            // number here, so keep it simple.
            case 4: return new NbtLong(Number(v));
            case 5: return new NbtFloat(Number(v));
            case 6: return new NbtDouble(Number(v));
            case 8: return new NbtString(String(v));
            default: break;
        }
        const parsed = NBT.parseSNBT(String(v));
        return parsed == null ? new NbtString(String(v)) : (parsed as any);
    } catch {
        return null;
    }
}

/**
 * Build the block NBT written by Block.setNbt.
 *
 * LSE's NbtCompound accepts ONLY NbtTag instances ("Wrong Type of data to set into NBT
 * Compound!" otherwise), so every state is rebuilt with its original tag type. A state that
 * cannot be rebuilt is dropped on its own: losing one state is far better than aborting the
 * whole slice, which is what happened when plain JS values were passed in.
 */
let cachedBlockVersion: number | null = null;

/**
 * Current BDS block-state version for formats that omit Bedrock's internal `version` int (e.g. SGPK).
 * Probed once from the live world so Bedrock's upgrader never mistakes modern state keys like
 * `minecraft:cardinal_direction` for version-0 legacy states.
 */
function runtimeBlockVersion(): number {
    if (cachedBlockVersion != null) return cachedBlockVersion;
    try {
        if (typeof mc !== "undefined" && typeof mc.getBlock === "function") {
            const probe = mc.getBlock(0, 0, 0, 0) ?? mc.getBlock(0, 64, 0, 0);
            const nbt = probe?.getNbt?.();
            const ver = Number(nbt?.getData?.("version") ?? 0);
            if (Number.isFinite(ver) && ver > 0) {
                cachedBlockVersion = ver;
                return ver;
            }
        }
    } catch {
        // unit test / headless environment
    }
    return 18163713;
}

function blockNbtOf(entry: StructureLayout["palette"][number]): NbtCompound {
    const src = entry.states && typeof entry.states === "object" ? entry.states : {};
    const states: Record<string, any> = {};
    let dropped = 0;

    for (const key of Object.keys(src)) {
        const tag = stateTag(src[key]);
        if (tag == null) {
            dropped++;
            continue;
        }
        states[key] = tag;
    }
    if (dropped > 0) {
        logOnce("state:" + entry.name, "dropped " + dropped + " unrebuildable state(s) on " + entry.name);
    }

    try {
        return new NbtCompound({
            name: new NbtString(entry.name || "minecraft:air"),
            states: new NbtCompound(states),
            version: new NbtInt(entry.version || runtimeBlockVersion()),
        });
    } catch (e) {
        // Last resort: the block without states is still the right block.
        logOnce("compound:" + entry.name, "state compound rejected for " + entry.name + ": " + describeError(e));
        return new NbtCompound({
            name: new NbtString(entry.name || "minecraft:air"),
            version: new NbtInt(entry.version || runtimeBlockVersion()),
        });
    }
}

/**
 * NBT payload for `BlockEntity.setNbt`, preferring an SNBT round-trip.
 *
 * `toLseTag()` builds LSE tag objects directly, which fails on a list of compounds (the banner
 * `Patterns` case): the resulting tree serialises to "" and `setNbt` leaves an empty block entity,
 * i.e. a black banner. `NBT.parseSNBT()` on our own writer handles the nested shape, and toLseTag
 * stays as the fallback for anything the writer cannot express.
 */
function blockEntityPayload(entityTag: any): any {
    try {
        const snbt = snbtOf(entityTag);
        if (snbt !== "" && typeof NBT !== "undefined" && typeof (NBT as any).parseSNBT === "function") {
            const parsed = (NBT as any).parseSNBT(snbt);
            if (parsed != null) return parsed;
        }
    } catch {
        // fall back to the direct conversion
    }
    try {
        return toLseTag(entityTag);
    } catch {
        return null;
    }
}

/**
 * Apply queued block entity payloads, one `setNbt` per cell.
 *
 * `Block.setNbt` only accepts `name`/`states` (extra keys are dropped), so banner patterns,
 * chest contents and sign text have to go through `Block.getBlockEntity()`. The block entity of
 * a block that was just created is not reachable in the same tick, which is why this runs from
 * the batch yield instead of inline.
 */
function flushBlockEntities(
    pending: Array<[number, number, number, any]>,
    dimid: number
): number {
    if (pending.length === 0) return 0;
    const queue = pending.splice(0, pending.length);
    let failed = 0;
    for (const [x, y, z, entityTag] of queue) {
        try {
            const block = mc.getBlock(x, y, z, dimid as 0 | 1 | 2);
            const entity = block != null && typeof (block as any).getBlockEntity === "function"
                ? (block as any).getBlockEntity()
                : null;
            // Go through SNBT when possible: the direct toLseTag() conversion does not survive a
            // block entity that contains a LIST OF COMPOUNDS (banner Patterns) - measured: the
            // converted tree produced an empty SNBT, and setNbt() then silently kept an empty
            // banner. NBT.parseSNBT() of our own text builds proper tags for the nested case.
            let payload: any = null;
            if (entity != null && typeof entity.setNbt === "function") {
                payload = blockEntityPayload(entityTag);
            }
            if (payload == null || entity.setNbt(payload) !== true) {
                pending.push([x, y, z, entityTag]);
                failed++;
            } else {
                // The world is right; the CLIENT is not - it never got a BlockActorData packet.
                // Repaint the players standing here (no-op without the 450-export library).
                try {
                    const blockSnbt = block != null && typeof (block as any).getNbt === "function"
                        ? String((block as any).getNbt().toSNBT())
                        : "";
                    const beSnbt = typeof (payload as any).toSNBT === "function"
                        ? String((payload as any).toSNBT())
                        : "";
                    afterBlockEntity(x, y, z, dimid, blockSnbt, beSnbt);
                } catch {
                    // a repaint failure must never fail the paste
                }
            }
        } catch {
            failed++;
        }
    }
    return failed;
}
/** Log once per key so a broken palette cannot flood the console. */
const logged = new Set<string>();
function logOnce(key: string, message: string): void {
    if (logged.has(key)) return;
    logged.add(key);
    if (logged.size > 500) logged.clear();
    logFailure("StructurePlacement." + key, new Error(message));
}

function maxBlocks(restore = false): number {
    const key = restore ? "maxRestoreBlocks" : "maxPlaceBlocks";
    const fallback = restore ? 2000000 : 40000;
    const n = Number(Config.get(Config.GLOBAL, key, fallback));
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

export interface PlaceOptions extends TransformOptions {
    /**
     * Restore path (undo / redo / paste / load): use `maxRestoreBlocks` instead of the much
     * smaller `maxPlaceBlocks` that guards shape generation.
     */
    restore?: boolean;
    /** Called after every batch so a long restore can show progress. */
    onProgress?: (done: number, total: number, written: number) => void;
    /**
     * Write palette entries that are air.
     *
     * MUST be true for paste / load / undo (the result has to match the snapshot cell for
     * cell) and false for generated shapes (a shape pack uses air for "do not generate",
     * so writing it would carve holes in the terrain).
     *
     * Index -1 is different from air: the spec says it means "no block here, leave
     * whatever is in the world", so those cells are always skipped.
     */
    writeAir?: boolean;
    /**
     * Target-world occupancy & container summary captured by undoSave.
     * Enables O(1) air-chunk skipping, safe /fill box merging, and container clearing only on
     * known container coordinates instead of probing every cell.
     */
    targetHint?: TargetHint;
    /** Max milliseconds per tick before yielding (default from placeTickBudgetMs = 15ms). */
    tickBudgetMs?: number;
    /** Allow /fill batching for stateless blocks & air boxes (default true). */
    useFill?: boolean;
    /**
     * Optional on-demand chunk loader for streaming multi-slice SGPK placements.
     * Invoked only for chunks that actually need world writes; returning false skips the chunk.
     */
    ensureAreaLoaded?: (wx0: number, wy0: number, wz0: number, wx1: number, wy1: number, wz1: number) => Promise<boolean>;
}

/** `silentContainerClear` (default true): empty a container before its block is replaced. */
function silentContainerClear(): boolean {
    try {
        return Config.get(Config.GLOBAL, "silentContainerClear", true) !== false;
    } catch {
        return true;
    }
}

/** Read the configured per-tick placement time budget (ms). */
function tickBudget(override?: number): number {
    if (override != null && Number.isFinite(override)) return decideTickBudgetMs(override);
    try {
        return decideTickBudgetMs(Config.get(Config.GLOBAL, "placeTickBudgetMs", 15));
    } catch {
        return 15;
    }
}

interface PaletteMeta {
    name: string;
    isAir: boolean;
    isVoid: boolean;
    hasStates: boolean;
    isCarrier: boolean;
    /** Pre-formatted BDS `/fill` state string (`""` if stateless, `"[...]"` if stateful, `null` if unsupported). */
    fillStates: string | null;
    /** True for gravity / liquid / door / attached blocks that must stay per-cell. */
    fillUnsafe: boolean;
    /** Circuit breaker: flipped to true if BDS rejects `/fill` for this palette entry once. */
    fillFailed: boolean;
    entry: StructureLayout["palette"][number] | null;
    nbt: NbtCompound | null | undefined;
}

function buildPaletteMeta(palette: StructureLayout["palette"]): PaletteMeta[] {
    const out: PaletteMeta[] = new Array(palette.length);
    for (let i = 0; i < palette.length; i++) {
        const entry = palette[i] ?? null;
        const name = String(entry?.name ?? "");
        const isAir = isAirBlockName(name);
        const hasStates = entry?.states != null && Object.keys(entry.states).length > 0;
        const fillStates = isAir ? "" : formatFillStates(entry?.states);
        out[i] = {
            name,
            isAir,
            isVoid: name === "minecraft:structure_void",
            hasStates,
            isCarrier: name !== "" && isBlockEntityCarrier(name),
            fillStates,
            fillUnsafe: !isAir && isFillUnsafeBlock(name),
            fillFailed: false,
            entry,
            nbt: undefined,
        };
    }
    return out;
}

function canFillMeta(meta: PaletteMeta | undefined, writeAir: boolean): boolean {
    if (meta == null || meta.isVoid || meta.isCarrier || meta.fillFailed || meta.fillUnsafe) return false;
    if (meta.fillStates === null) return false;
    if (meta.isAir) return writeAir;
    return meta.name !== "";
}

function getMetaNbt(meta: PaletteMeta): NbtCompound | null {
    if (meta.nbt === undefined) {
        meta.nbt = meta.entry ? blockNbtOf(meta.entry) : null;
    }
    return meta.nbt;
}

/** Empty only the containers known to lie inside [x0..x1, y0..y1, z0..z1]. */
function clearHintContainersInBox(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    dimid: 0 | 1 | 2,
    targetHint: TargetHint | undefined
): void {
    if (targetHint == null || !silentContainerClear()) return;
    const coords = targetHint.containersInBox(x0, y0, z0, x1, y1, z1);
    for (let i = 0; i < coords.length; i++) {
        const [cx, cy, cz] = coords[i];
        try {
            const blk = mc.getBlock(cx, cy, cz, dimid);
            if (blk != null) clearContainerForWrite(blk);
        } catch {
            // never block the write
        }
        targetHint.markContainerCleared(cx, cy, cz);
    }
}

const FILL_DIM_NAMES = ["overworld", "nether", "the_end"] as const;

type FillBoxOutcome = "ok" | "rejected" | "not-loaded" | "skipped";

/** Execute one C++ /fill box (stateless, stateful, or air), dimension-aware. */
function tryFillBox(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    dimid: 0 | 1 | 2,
    blockName: string,
    states: string,
    targetHint: TargetHint | undefined
): FillBoxOutcome {
    if (typeof mc === "undefined" || typeof mc.runcmdEx !== "function") return "skipped";
    if (silentContainerClear() && targetHint == null) return "skipped";
    clearHintContainersInBox(x0, y0, z0, x1, y1, z1, dimid, targetHint);
    const baseCmd = fillCommand(
        new Pos3(x0, y0, z0, dimid),
        new Pos3(x1, y1, z1, dimid),
        blockName,
        states
    );
    if (baseCmd == null) return "rejected";
    const cmd = dimid === 0
        ? baseCmd
        : "/execute in " + (FILL_DIM_NAMES[dimid] ?? "overworld") + " run " + baseCmd.replace(/^\//, "");
    const res = runNow(cmd);
    if (res.ok) return "ok";
    const cls = classifyCmdError(res.out, res.ok);
    if (cls === "noop") return "ok";
    if (cls === "not-loaded") return "not-loaded";
    return "rejected";
}

/**
 * Fill an arbitrarily large axis-aligned box by slicing along Y so every `/fill` respects
 * BDS's 32,768-block cap. Returns true only when every slab succeeded.
 */
function tryFillVolume(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    dimid: 0 | 1 | 2,
    meta: PaletteMeta,
    targetHint: TargetHint | undefined
): boolean {
    const w = x1 - x0 + 1;
    const d = z1 - z0 + 1;
    const area = w * d;
    if (area <= 0 || area > MAX_FILL_VOLUME) return false;
    const step = Math.max(1, Math.floor(MAX_FILL_VOLUME / area));
    const states = meta.fillStates ?? "";
    const name = meta.isAir ? "minecraft:air" : meta.name;
    for (let y = y0; y <= y1; y += step) {
        const yt = Math.min(y1, y + step - 1);
        const r = tryFillBox(x0, y, z0, x1, yt, z1, dimid, name, states, targetHint);
        if (r !== "ok") {
            if (r === "rejected") meta.fillFailed = true;
            return false;
        }
    }
    return true;
}

/**
 * Lightweight on-demand world probe (via C++ `mc.getStructure`) used when a caller does not
 * supply a `TargetHint` (e.g. `/ca undo`, `saveUndo=false`, direct `/ca load`).
 * Captures target containers, air sub-chunks, and stateless block names in a few milliseconds
 * so 3D greedy `/fill` and zero-getBlock writes stay unlocked without risking container drops.
 */
function probeTargetHint(
    wx0: number,
    wy0: number,
    wz0: number,
    wx1: number,
    wy1: number,
    wz1: number,
    dimid: 0 | 1 | 2
): TargetHint | undefined {
    if (typeof mc === "undefined" || typeof mc.getStructure !== "function" || typeof IntPos === "undefined") {
        return undefined;
    }
    if (wy0 < -64 || wy1 > 319 || wx1 < wx0 || wy1 < wy0 || wz1 < wz0) return undefined;
    const w = wx1 - wx0 + 1;
    const h = wy1 - wy0 + 1;
    const d = wz1 - wz0 + 1;
    if (w * h * d > 524288) return undefined;
    try {
        if (w <= 64 && d <= 64) {
            const nbt = mc.getStructure(new IntPos(wx0, wy0, wz0, dimid), new IntPos(wx1, wy1, wz1, dimid), false, true);
            if (nbt == null) return undefined;
            const layout = parseStructureLayout(Buffer.from(new Uint8Array(nbt.toBinaryNBT() as ArrayBuffer)));
            return buildTargetHint(wx0, wy0, wz0, dimid, layout);
        }
        const slices: Array<{ offsetX: number; offsetZ: number; layout: StructureLayout }> = [];
        for (let ox = 0; ox < w; ox += 64) {
            const sx1 = Math.min(wx1, wx0 + ox + 63);
            for (let oz = 0; oz < d; oz += 64) {
                const sz1 = Math.min(wz1, wz0 + oz + 63);
                const nbt = mc.getStructure(
                    new IntPos(wx0 + ox, wy0, wz0 + oz, dimid),
                    new IntPos(sx1, wy1, sz1, dimid),
                    false,
                    true
                );
                if (nbt == null) return undefined;
                slices.push({
                    offsetX: ox,
                    offsetZ: oz,
                    layout: parseStructureLayout(Buffer.from(new Uint8Array(nbt.toBinaryNBT() as ArrayBuffer))),
                });
            }
        }
        const merged = mergeSliceLayouts(slices, [w, h, d]);
        return buildTargetHint(wx0, wy0, wz0, dimid, merged);
    } catch {
        return undefined;
    }
}

/**
 * Fast single-cell write with tiered paths:
 *  - Known unchanged cell (via targetHint) -> 0 engine calls
 *  - Stateless non-carrier -> 1 mc.setBlock call (0 verify getBlock)
 *  - Stateful non-carrier  -> 1 getBlock + 1 setNbt (verify only when setNbt returns false)
 *  - Block-entity carrier  -> full verified setNbt / setBlock fallback + pending entity queue
 */
function writeSingleCell(
    targetX: number,
    targetY: number,
    targetZ: number,
    dimid: 0 | 1 | 2,
    meta: PaletteMeta,
    entityTag: NbtTag | undefined,
    targetHint: TargetHint | undefined,
    pendingEntities: Array<[number, number, number, any]>,
    clearContainers: boolean
): "written" | "skipped" {
    const name = meta.name;
    if (targetHint != null && entityTag == null) {
        if (meta.isAir && targetHint.isAirAt(targetX, targetY, targetZ) === true) {
            return "skipped";
        }
        if (!meta.hasStates && !meta.isCarrier) {
            const cur = targetHint.statelessNameAt(targetX, targetY, targetZ);
            if (cur != null && cur === name) return "skipped";
        }
    }

    const key = clearContainers && targetHint != null ? targetX + "," + targetY + "," + targetZ : "";
    const clearKnownContainer = () => {
        if (!clearContainers || targetHint == null || !targetHint.containerKeys.has(key)) return;
        try {
            const b = mc.getBlock(targetX, targetY, targetZ, dimid);
            if (b != null) clearContainerForWrite(b);
        } catch {
            // ignore
        }
        targetHint.markContainerCleared(targetX, targetY, targetZ);
    };

    if (!meta.hasStates && !meta.isCarrier && entityTag == null && typeof mc.setBlock === "function") {
        if (targetHint != null) {
            clearKnownContainer();
            try {
                if (mc.setBlock(targetX, targetY, targetZ, dimid, name, 0) === true) {
                    return "written";
                }
            } catch {
                // fall through
            }
        } else {
            try {
                const block = mc.getBlock(targetX, targetY, targetZ, dimid);
                if (block == null) return "skipped";
                const curType = String(block.type ?? "");
                if (!shouldWriteTarget(curType, name, false)) return "skipped";
                if (clearContainers && !isAirBlockName(curType) && mayHoldContainer(curType)) {
                    try { clearContainerForWrite(block); } catch { /* ignore */ }
                }
                if (mc.setBlock(targetX, targetY, targetZ, dimid, name, 0) === true) {
                    return "written";
                }
            } catch {
                // fall through
            }
        }
    }

    const blockNbt = getMetaNbt(meta);
    if (blockNbt == null) return "skipped";

    // Fast path for stateful non-carrier blocks when TargetHint is known:
    // skip mc.getBlock() and write the compound directly in a single engine call.
    if (!meta.isCarrier && entityTag == null && targetHint != null && typeof mc.setBlock === "function") {
        clearKnownContainer();
        try {
            if ((mc.setBlock as any)(targetX, targetY, targetZ, dimid, blockNbt) === true) {
                return "written";
            }
        } catch {
            // fall through to getBlock + setNbt
        }
    }

    try {
        const block = mc.getBlock(targetX, targetY, targetZ, dimid);
        if (block == null) return "skipped";
        const curType = String(block.type ?? "");
        if (!shouldWriteTarget(curType, name, meta.hasStates) && entityTag == null) {
            return "skipped";
        }
        if (clearContainers) {
            if (targetHint != null) {
                if (targetHint.containerKeys.has(key)) {
                    try { clearContainerForWrite(block); } catch { /* ignore */ }
                    targetHint.markContainerCleared(targetX, targetY, targetZ);
                }
            } else if (!isAirBlockName(curType) && mayHoldContainer(curType)) {
                try { clearContainerForWrite(block); } catch { /* ignore */ }
            }
        }

        const needsVerify = meta.isCarrier || entityTag != null;
        const ok = block.setNbt(blockNbt) === true;
        if (!needsVerify && ok) {
            return "written";
        }

        let target = mc.getBlock(targetX, targetY, targetZ, dimid) ?? block;
        if (!ok || String(target.type ?? "") !== name) {
            if (typeof mc.setBlock === "function") {
                let made = false;
                try {
                    made = mc.setBlock(targetX, targetY, targetZ, dimid, name, 0) === true;
                } catch {
                    made = false;
                }
                const created = mc.getBlock(targetX, targetY, targetZ, dimid);
                if (created != null && String(created.type ?? "") === name) {
                    created.setNbt(blockNbt);
                    target = created;
                } else {
                    logOnce("blockEntityCreate", "cannot create " + name + " at " +
                        targetX + "," + targetY + "," + targetZ + " (setBlock=" + made + ")");
                }
            }
        }
        if (String(target.type ?? "") !== name) {
            return "skipped";
        }
        if (entityTag != null) {
            pendingEntities.push([targetX, targetY, targetZ, entityTag]);
        }
        return "written";
    } catch {
        return "skipped";
    }
}

/**
 * Write a parsed structure into the world with its minimum corner at `pos`,
 * combining greedy 3D `/fill` boxes, fast `mc.setBlock`, and time-budget yielding.
 * @returns how many blocks were written
 */
export async function placeLayoutAsync(
    layout: StructureLayout,
    pos: Pos3,
    batch = 2000,
    options: PlaceOptions = {}
): Promise<number> {
    const [sx, sy, sz] = layout.size;
    const total = sx * sy * sz;
    const limit = maxBlocks(options.restore === true);
    if (total > limit) {
        throw new Error(
            "structure too large to place block by block (" + total + " > " + limit + ", key "
            + (options.restore === true ? "maxRestoreBlocks" : "maxPlaceBlocks") + ")"
        );
    }

    const paletteMeta = buildPaletteMeta(layout.palette);
    const pendingEntities: Array<[number, number, number, any]> = [];
    const baseX = Math.floor(pos.x);
    const baseY = Math.floor(pos.y);
    const baseZ = Math.floor(pos.z);
    const dimid = pos.dimid;
    const writeAir = options.writeAir === true;
    const clearContainers = silentContainerClear();
    let targetHint = options.targetHint;
    const budgetMs = tickBudget(options.tickBudgetMs);
    if (targetHint == null && clearContainers && options.useFill !== false && total >= 256) {
        targetHint = probeTargetHint(baseX, baseY, baseZ, baseX + sx - 1, baseY + sy - 1, baseZ + sz - 1, dimid);
    }
    const allowFill = options.useFill !== false && (!clearContainers || targetHint != null);
    const hasExtraBridge = ExtraBlock.available();
    const liquidMap = new Map<number, number>();
    const liquidSnbtCache = new Map<number, { name: string; snbt: string }>();
    if (layout.liquids != null && layout.liquids.length > 0) {
        if (hasExtraBridge) {
            for (const liq of layout.liquids) {
                liquidMap.set(liq.cell, liq.paletteIndex);
            }
        } else {
            ExtraBlock.noteSkipped(layout.liquids.length);
        }
    }

    let written = 0;
    let opsInSlice = 0;
    let sliceStart = Date.now();
    const maybeYield = async (done: number) => {
        if (opsInSlice === 0) return;
        if (opsInSlice >= batch || Date.now() - sliceStart >= budgetMs) {
            opsInSlice = 0;
            flushBlockEntities(pendingEntities, dimid);
            if (options.onProgress != null) {
                try { options.onProgress(done, total, written); } catch { /* ignore */ }
            }
            await new Promise((r) => setTimeout(r, 0));
            sliceStart = Date.now();
        }
    };

    let covered: Uint8Array | null = null;
    if (allowFill && total >= 16) {
        const beMap = layout.blockEntities;
        const merge = mergeGreedyBoxes(
            sx, sy, sz,
            (idx) => {
                if (beMap != null && beMap.has(idx)) return -1;
                if (hasExtraBridge && liquidMap.has(idx)) return -1;
                const p = layout.indices[idx];
                return p == null ? -1 : p;
            },
            (p) => canFillMeta(paletteMeta[p], writeAir),
            3
        );
        covered = merge.covered;
        let fillDone = 0;
        for (let b = 0; b < merge.boxes.length; b++) {
            const box = merge.boxes[b];
            const m = paletteMeta[box.paletteIndex];
            const wx0 = baseX + box.x0;
            const wy0 = baseY + box.y0;
            const wz0 = baseZ + box.z0;
            const wx1 = baseX + box.x1;
            const wy1 = baseY + box.y1;
            const wz1 = baseZ + box.z1;

            if (m.isAir && targetHint != null && targetHint.isBoxAllAir(wx0, wy0, wz0, wx1, wy1, wz1)) {
                fillDone += box.volume;
                continue;
            }
            const outcome = m.fillFailed
                ? "rejected"
                : tryFillBox(wx0, wy0, wz0, wx1, wy1, wz1, dimid, m.isAir ? "minecraft:air" : m.name, m.fillStates ?? "", targetHint);
            if (outcome === "ok") {
                written += box.volume;
                fillDone += box.volume;
                opsInSlice += 32;
                await maybeYield(Math.min(total, fillDone));
            } else {
                if (outcome === "rejected") m.fillFailed = true;
                const sySz = sy * sz;
                for (let cx = box.x0; cx <= box.x1; cx++) {
                    const cxOff = cx * sySz;
                    for (let cy = box.y0; cy <= box.y1; cy++) {
                        const cyOff = cxOff + cy * sz;
                        for (let cz = box.z0; cz <= box.z1; cz++) {
                            covered[cyOff + cz] = 0;
                        }
                    }
                }
            }
        }
    }

    const maxLen = Math.min(total, layout.indices.length);
    for (let i = 0; i < maxLen; i++) {
        if (covered != null && covered[i] === 1) continue;
        const paletteIndex = layout.indices[i];
        if (paletteIndex == null || paletteIndex < 0) continue;
        const meta = paletteMeta[paletteIndex];
        if (meta == null || meta.isVoid) continue;
        if (meta.isAir && !writeAir) continue;

        const { x, y, z } = cellCoords(i, sz, sy);
        const targetX = baseX + x;
        const targetY = baseY + y;
        const targetZ = baseZ + z;
        const entityTag = layout.blockEntities?.get(i);

        const res = writeSingleCell(
            targetX, targetY, targetZ, dimid, meta, entityTag, targetHint, pendingEntities, clearContainers
        );
        if (res === "written") {
            written++;
            opsInSlice++;
            if (hasExtraBridge && writeAir && !liquidMap.has(i)) {
                ExtraBlock.clear(targetX, targetY, targetZ, dimid);
            }
        }
        if (hasExtraBridge && liquidMap.has(i)) {
            const lp = liquidMap.get(i)!;
            let info = liquidSnbtCache.get(lp);
            if (info === undefined) {
                const le = layout.palette[lp];
                info = {
                    name: le?.name || "minecraft:water",
                    snbt: statesSnbtOf(le?.states),
                };
                liquidSnbtCache.set(lp, info);
            }
            ExtraBlock.set(targetX, targetY, targetZ, dimid, info.name, info.snbt);
            opsInSlice++;
        }

        if ((opsInSlice & 31) === 0 && opsInSlice > 0) {
            await maybeYield(i + 1);
        }
    }

    for (let pass = 0; pass < 3 && pendingEntities.length > 0; pass++) {
        const failed = flushBlockEntities(pendingEntities, dimid);
        if (failed === 0) break;
        await new Promise((r) => setTimeout(r, 0));
    }
    return written;
}

/**
 * True SGPK streaming placement: inflates ONE Pack at a time, streams 16x16x16 chunks directly
 * into the world with chunk-level rotation/mirror, O(1) empty-chunk air skipping, single-/fill
 * uniform chunks, greedy box merging for mixed chunks, and per-tick time budgeting.
 */
export async function placeSgpkStreamAsync(
    bytes: Buffer,
    pos: Pos3,
    batch = 2000,
    options: PlaceOptions = {}
): Promise<number> {
    const reader = openSgpkStreaming(bytes);
    if (reader.structures.length === 0) return 0;
    if (reader.structures.length > 1) {
        let layout = parseSgpkLayout(bytes);
        if (options.mirror != null || options.rotation != null) {
            layout = transformLayout(layout, { mirror: options.mirror, rotation: options.rotation });
        }
        return placeLayoutAsync(layout, pos, batch, options);
    }

    const st = reader.structures[0];
    const [sx, sy, sz] = st.size;
    const total = sx * sy * sz;
    const limit = maxBlocks(options.restore === true);
    // Single-file SGPK replaces multiple 64x64 .mcstructure slices and streams 16^3 chunks
    // lazily without allocating a dense full-structure grid. Enforce maxRestoreBlocks per
    // 64x64 slice so large multi-slice builds (e.g. 7M+ cells) paste/undo cleanly.
    const checkedVolume = options.restore === true
        ? Math.min(sx, 64) * sy * Math.min(sz, 64)
        : total;
    if (checkedVolume > limit) {
        throw new Error(
            "structure too large to place block by block (" + checkedVolume + " > " + limit + ", key "
            + (options.restore === true ? "maxRestoreBlocks" : "maxPlaceBlocks") + ")"
        );
    }

    const rotation = normaliseDeg(options.rotation);
    const mirrorStr = String(options.mirror ?? "none").toLowerCase();
    const mirrorX = mirrorStr === "x" || mirrorStr === "xz";
    const mirrorZ = mirrorStr === "z" || mirrorStr === "xz";
    const needRemap = rotation !== 0 || mirrorX || mirrorZ;

    const layoutPalette: StructureLayout["palette"] = st.palette.map((item) => {
        const entry = sgpkItemToLayoutEntry(item);
        if (needRemap && entry.states != null && Object.keys(entry.states).length > 0) {
            const remapped = remapStates(entry.states, rotation as any, mirrorStr as any);
            if (remapped !== entry.states) return { ...entry, states: remapped };
        }
        return entry;
    });
    if (layoutPalette.length === 0) layoutPalette.push({ name: "minecraft:air", states: {}, version: 0 });
    const paletteMeta = buildPaletteMeta(layoutPalette);

    // Flat SGPK (very small or uniform single-buffer payload) delegates to placeLayoutAsync
    // which already runs stateful 3D greedy /fill and on-demand TargetHint probing.
    if (st.flat != null) {
        let layout = parseSgpkLayout(bytes);
        if (options.mirror != null || options.rotation != null) {
            layout = transformLayout(layout, { mirror: options.mirror, rotation: options.rotation });
        }
        if (options.ensureAreaLoaded != null) {
            const [ow, oh, od] = layout.size;
            const bx = Math.floor(pos.x), by = Math.floor(pos.y), bz = Math.floor(pos.z);
            if (!(await options.ensureAreaLoaded(bx, by, bz, bx + ow - 1, by + oh - 1, bz + od - 1))) {
                return 0;
            }
        }
        return placeLayoutAsync(layout, pos, batch, { ...options, mirror: undefined, rotation: undefined });
    }

    const beByCoord = new Map<string, NbtTag>();
    const beCoords: Array<[number, number, number]> = [];
    const sySz = sy * sz;
    for (const be of st.blockEntities) {
        const lx = Math.floor(be.cell / sySz);
        const rest = be.cell - lx * sySz;
        const ly = Math.floor(rest / sz);
        const lz = rest - ly * sz;
        const [rx, rz] = transformXZ(lx, lz, sx, sz, mirrorX, mirrorZ, rotation);
        try {
            beByCoord.set(rx + "," + ly + "," + rz, decodeCompoundTag(be.nbt));
            beCoords.push([rx, ly, rz]);
        } catch {
            // skip corrupt external block entity payload
        }
    }

    const hasExtraBridge = ExtraBlock.available();
    const liqByCoord = new Map<string, number>();
    const liqCoords: Array<[number, number, number]> = [];
    const liquidSnbtCache = new Map<number, { name: string; snbt: string }>();
    if (st.liquids.length > 0) {
        if (hasExtraBridge) {
            for (const liq of st.liquids) {
                const lx = Math.floor(liq.cell / sySz);
                const rest = liq.cell - lx * sySz;
                const ly = Math.floor(rest / sz);
                const lz = rest - ly * sz;
                const [rx, rz] = transformXZ(lx, lz, sx, sz, mirrorX, mirrorZ, rotation);
                liqByCoord.set(rx + "," + ly + "," + rz, liq.paletteId);
                liqCoords.push([rx, ly, rz]);
            }
        } else {
            ExtraBlock.noteSkipped(st.liquids.length);
        }
    }

    const hasSpecialInBox = (rx0: number, ry0: number, rz0: number, rx1: number, ry1: number, rz1: number): boolean => {
        for (let i = 0; i < beCoords.length; i++) {
            const [x, y, z] = beCoords[i];
            if (x >= rx0 && x <= rx1 && y >= ry0 && y <= ry1 && z >= rz0 && z <= rz1) return true;
        }
        if (hasExtraBridge) {
            for (let i = 0; i < liqCoords.length; i++) {
                const [x, y, z] = liqCoords[i];
                if (x >= rx0 && x <= rx1 && y >= ry0 && y <= ry1 && z >= rz0 && z <= rz1) return true;
            }
        }
        return false;
    };

    const baseX = Math.floor(pos.x);
    const baseY = Math.floor(pos.y);
    const baseZ = Math.floor(pos.z);
    const dimid = pos.dimid;
    const writeAir = options.writeAir === true;
    const clearContainers = silentContainerClear();
    const outerHint = options.targetHint;
    const budgetMs = tickBudget(options.tickBudgetMs);
    const allowFillOpt = options.useFill !== false;
    const pendingEntities: Array<[number, number, number, any]> = [];

    let written = 0;
    let processed = 0;
    let opsInSlice = 0;
    let sliceStart = Date.now();

    const maybeYield = async () => {
        if (opsInSlice === 0) return;
        if (opsInSlice >= batch || Date.now() - sliceStart >= budgetMs) {
            opsInSlice = 0;
            flushBlockEntities(pendingEntities, dimid);
            if (options.onProgress != null) {
                try { options.onProgress(Math.min(total, processed), total, written); } catch { /* ignore */ }
            }
            await new Promise((r) => setTimeout(r, 0));
            sliceStart = Date.now();
        }
    };

    const applyLiquidAt = (wx: number, wy: number, wz: number, key: string, didWrite: boolean) => {
        if (!hasExtraBridge) return;
        const lp = liqByCoord.get(key);
        if (lp != null) {
            let info = liquidSnbtCache.get(lp);
            if (info === undefined) {
                const le = layoutPalette[lp];
                info = { name: le?.name || "minecraft:water", snbt: statesSnbtOf(le?.states) };
                liquidSnbtCache.set(lp, info);
            }
            ExtraBlock.set(wx, wy, wz, dimid, info.name, info.snbt);
            opsInSlice++;
        } else if (didWrite && writeAir) {
            ExtraBlock.clear(wx, wy, wz, dimid);
        }
    };

    const ensureReady = async (wx0: number, wy0: number, wz0: number, wx1: number, wy1: number, wz1: number): Promise<boolean> => {
        if (options.ensureAreaLoaded == null) return true;
        if (pendingEntities.length > 0) flushBlockEntities(pendingEntities, dimid);
        return options.ensureAreaLoaded(wx0, wy0, wz0, wx1, wy1, wz1);
    };

    // Bounded LRU cache for inflated SGPK packs (keeps memory low while avoiding repeated inflate
    // across adjacent 64x64x64 macro tiles).
    const MAX_PACK_CACHE = 4;
    const packCache = new Map<number, Buffer>();
    const getPack = (packId: number): Buffer => {
        const hit = packCache.get(packId);
        if (hit != null) {
            packCache.delete(packId);
            packCache.set(packId, hit);
            return hit;
        }
        const buf = reader.readPack(packId);
        if (packCache.size >= MAX_PACK_CACHE) {
            const oldest = packCache.keys().next().value;
            if (oldest !== undefined) packCache.delete(oldest);
        }
        packCache.set(packId, buf);
        return buf;
    };

    // Group chunks into destination-space 64x64x64 macro tiles sorted by (tx, tz, ty):
    //  1) Each 64x64 horizontal slice is leased ONCE (eliminates tickingarea thrashing).
    //  2) Adjacent 16^3 chunks merge across chunk borders into large 3D /fill boxes (up to 32,768 cells).
    //  3) Empty all-air tiles skip with zero memory or lease allocation.
    const tiles = planMacroTiles(st.min, st.size, st.chunks, mirrorX, mirrorZ, rotation, writeAir, 64);

    for (let t = 0; t < tiles.length; t++) {
        const tile = tiles[t];
        const tw = tile.rx1 - tile.rx0 + 1;
        const th = tile.ry1 - tile.ry0 + 1;
        const td = tile.rz1 - tile.rz0 + 1;
        const tileVol = tw * th * td;
        const wx0 = baseX + tile.rx0, wy0 = baseY + tile.ry0, wz0 = baseZ + tile.rz0;
        const wx1 = baseX + tile.rx1, wy1 = baseY + tile.ry1, wz1 = baseZ + tile.rz1;

        // Decode chunks belonging to this macro tile and detect uniform / all-air fast paths.
        const decodedList: Array<{ ref: typeof tile.chunks[number]; dec: DecodedChunkFast | null }> = new Array(tile.chunks.length);
        let sumChunkVol = 0;
        let uniformId: number | null = null;
        let allSameUniform = true;
        let allSkippable = true;

        for (let i = 0; i < tile.chunks.length; i++) {
            const ref = tile.chunks[i];
            const cVol = ref.dx * ref.dy * ref.dz;
            sumChunkVol += cVol;
            if (ref.packId < 0) {
                decodedList[i] = { ref, dec: null };
                if (uniformId === null) uniformId = 0;
                else if (uniformId !== 0) allSameUniform = false;
                if (writeAir) allSkippable = false;
            } else {
                const dec = reader.decodeChunk(getPack(ref.packId), ref.offset);
                decodedList[i] = { ref, dec };
                if (dec.uniform) {
                    const pid = dec.uniformId;
                    if (uniformId === null) uniformId = pid;
                    else if (uniformId !== pid) allSameUniform = false;
                    const m = paletteMeta[pid];
                    if (m != null && !m.isVoid && (!m.isAir || writeAir)) allSkippable = false;
                } else {
                    allSameUniform = false;
                    allSkippable = false;
                }
            }
        }

        if (allSkippable) {
            processed += sumChunkVol;
            continue;
        }

        const tileSpecial = hasSpecialInBox(tile.rx0, tile.ry0, tile.rz0, tile.rx1, tile.ry1, tile.rz1);

        // Fast path: entire macro tile is tightly covered by one uniform block (incl. air) with no BE/liquids.
        if (allSameUniform && uniformId !== null && sumChunkVol === tileVol && !tileSpecial) {
            const meta = paletteMeta[uniformId];
            if (meta == null || meta.isVoid || (meta.isAir && !writeAir)) {
                processed += sumChunkVol;
                continue;
            }
            if (meta.isAir && outerHint != null && outerHint.isBoxAllAir(wx0, wy0, wz0, wx1, wy1, wz1)) {
                processed += sumChunkVol;
                continue;
            }
            if (!(await ensureReady(wx0, wy0, wz0, wx1, wy1, wz1))) {
                processed += sumChunkVol;
                continue;
            }
            const tileHint = outerHint
                ?? (clearContainers && allowFillOpt && tileVol >= 256
                    ? probeTargetHint(wx0, wy0, wz0, wx1, wy1, wz1, dimid)
                    : undefined);
            if (meta.isAir && tileHint != null && tileHint.isBoxAllAir(wx0, wy0, wz0, wx1, wy1, wz1)) {
                processed += sumChunkVol;
                continue;
            }
            const tileAllowFill = allowFillOpt && (!clearContainers || tileHint != null);
            if (tileAllowFill && canFillMeta(meta, writeAir) && tryFillVolume(wx0, wy0, wz0, wx1, wy1, wz1, dimid, meta, tileHint)) {
                written += sumChunkVol;
                processed += sumChunkVol;
                opsInSlice += 32;
                await maybeYield();
                continue;
            }
            for (let rx = tile.rx0; rx <= tile.rx1; rx++) {
                for (let ly = tile.ry0; ly <= tile.ry1; ly++) {
                    for (let rz = tile.rz0; rz <= tile.rz1; rz++) {
                        const did = writeSingleCell(
                            baseX + rx, baseY + ly, baseZ + rz, dimid, meta, undefined, tileHint, pendingEntities, clearContainers
                        ) === "written";
                        if (did) { written++; opsInSlice++; }
                        if (hasExtraBridge && writeAir && did) ExtraBlock.clear(baseX + rx, baseY + ly, baseZ + rz, dimid);
                        if ((opsInSlice & 31) === 0 && opsInSlice > 0) await maybeYield();
                    }
                }
            }
            processed += sumChunkVol;
            continue;
        }

        // General mixed macro tile: assemble chunks into one bounded local grid (<= ~1 MB),
        // merge across 16^3 chunk borders via 3D greedy /fill (both stateless & stateful),
        // then write remaining cells with tiered fast paths.
        if (!(await ensureReady(wx0, wy0, wz0, wx1, wy1, wz1))) {
            processed += sumChunkVol;
            continue;
        }

        const tileHint = outerHint
            ?? (clearContainers && allowFillOpt && tileVol >= 256
                ? probeTargetHint(wx0, wy0, wz0, wx1, wy1, wz1, dimid)
                : undefined);
        const tileAllowFill = allowFillOpt && (!clearContainers || tileHint != null);

        const thTd = th * td;
        // -1 sentinel marks cells outside the chunks owned by this tile (prevents any overlap on non-16-aligned rotations).
        const localGrid = new Int32Array(tileVol).fill(-1);

        for (let i = 0; i < decodedList.length; i++) {
            const { ref, dec } = decodedList[i];
            if (dec == null || dec.uniform) {
                const pid = (dec != null && dec.uniform) ? dec.uniformId : 0;
                const m = paletteMeta[pid];
                if (m == null || m.isVoid || (m.isAir && !writeAir)) continue;
                const xStart = ref.rx0 - tile.rx0;
                const xEnd = ref.rx1 - tile.rx0;
                const yStart = ref.ry0 - tile.ry0;
                const yEnd = ref.ry1 - tile.ry0;
                const zStart = ref.rz0 - tile.rz0;
                const zEnd = ref.rz1 - tile.rz0;
                for (let lx = xStart; lx <= xEnd; lx++) {
                    const xOff = lx * thTd;
                    for (let ly = yStart; ly <= yEnd; ly++) {
                        const xyOff = xOff + ly * td;
                        for (let lz = zStart; lz <= zEnd; lz++) {
                            localGrid[xyOff + lz] = pid;
                        }
                    }
                }
            } else if ("ids" in dec) {
                const ids = dec.ids;
                const { x0, y0, z0, dx, dy, dz } = ref;
                let cIdx = 0;
                for (let ly = 0; ly < dy; ly++) {
                    const gy = y0 + ly - tile.ry0;
                    for (let lz = 0; lz < dz; lz++) {
                        const szZ = z0 + lz;
                        for (let lx = 0; lx < dx; lx++) {
                            const pid = ids[cIdx++];
                            const [rx, rz] = transformXZ(x0 + lx, szZ, sx, sz, mirrorX, mirrorZ, rotation);
                            localGrid[(rx - tile.rx0) * thTd + gy * td + (rz - tile.rz0)] = pid;
                        }
                    }
                }
            }
        }

        let covered: Uint8Array | null = null;
        if (tileAllowFill && tileVol >= 8) {
            const merge = mergeGreedyBoxes(
                tw, th, td,
                (idx) => {
                    const p = localGrid[idx];
                    if (p < 0) return -1;
                    if (tileSpecial) {
                        const lx = Math.floor(idx / thTd);
                        const rest = idx - lx * thTd;
                        const ly = Math.floor(rest / td);
                        const lz = rest - ly * td;
                        const ck = (tile.rx0 + lx) + "," + (tile.ry0 + ly) + "," + (tile.rz0 + lz);
                        if (beByCoord.size > 0 && beByCoord.has(ck)) return -1;
                        if (hasExtraBridge && liqByCoord.size > 0 && liqByCoord.has(ck)) return -1;
                    }
                    return p;
                },
                (p) => canFillMeta(paletteMeta[p], writeAir),
                3
            );
            covered = merge.covered;
            for (let b = 0; b < merge.boxes.length; b++) {
                const box = merge.boxes[b];
                const m = paletteMeta[box.paletteIndex];
                const bx0 = wx0 + box.x0, by0 = wy0 + box.y0, bz0 = wz0 + box.z0;
                const bx1 = wx0 + box.x1, by1 = wy0 + box.y1, bz1 = wz0 + box.z1;
                if (m.isAir && tileHint != null && tileHint.isBoxAllAir(bx0, by0, bz0, bx1, by1, bz1)) {
                    continue;
                }
                const outcome = m.fillFailed
                    ? "rejected"
                    : tryFillBox(bx0, by0, bz0, bx1, by1, bz1, dimid, m.isAir ? "minecraft:air" : m.name, m.fillStates ?? "", tileHint);
                if (outcome === "ok") {
                    written += box.volume;
                    opsInSlice += 24;
                    await maybeYield();
                } else {
                    if (outcome === "rejected") m.fillFailed = true;
                    for (let cx = box.x0; cx <= box.x1; cx++) {
                        const cxOff = cx * thTd;
                        for (let cy = box.y0; cy <= box.y1; cy++) {
                            const cyOff = cxOff + cy * td;
                            for (let cz = box.z0; cz <= box.z1; cz++) {
                                covered[cyOff + cz] = 0;
                            }
                        }
                    }
                }
            }
        }

        for (let idx = 0; idx < tileVol; idx++) {
            if (covered != null && covered[idx] === 1) continue;
            const pid = localGrid[idx];
            if (pid < 0) continue;
            const meta = paletteMeta[pid];
            if (meta == null || meta.isVoid) continue;
            if (meta.isAir && !writeAir) continue;
            const lx = Math.floor(idx / thTd);
            const rest = idx - lx * thTd;
            const ly = Math.floor(rest / td);
            const lz = rest - ly * td;
            const rx = tile.rx0 + lx;
            const gy = tile.ry0 + ly;
            const rz = tile.rz0 + lz;
            const ck = tileSpecial ? rx + "," + gy + "," + rz : "";
            const et = (tileSpecial && beByCoord.size > 0) ? beByCoord.get(ck) : undefined;
            const did = writeSingleCell(
                baseX + rx, baseY + gy, baseZ + rz, dimid, meta, et, tileHint, pendingEntities, clearContainers
            ) === "written";
            if (did) { written++; opsInSlice++; }
            if (hasExtraBridge && tileSpecial && liqByCoord.size > 0) {
                applyLiquidAt(baseX + rx, baseY + gy, baseZ + rz, ck, did);
            } else if (hasExtraBridge && writeAir && did) {
                ExtraBlock.clear(baseX + rx, baseY + gy, baseZ + rz, dimid);
            }
            if ((opsInSlice & 31) === 0 && opsInSlice > 0) await maybeYield();
        }
        processed += sumChunkVol;
    }

    for (let pass = 0; pass < 3 && pendingEntities.length > 0; pass++) {
        const failed = flushBlockEntities(pendingEntities, dimid);
        if (failed === 0) break;
        await new Promise((r) => setTimeout(r, 0));
    }
    return written;
}

/**
 * Place NBT bytes (.mcstructure or .sgpk) at `pos`.
 * Automatically dispatches .sgpk to the lazy-pack streaming writer.
 */
export async function placeBytesAsync(
    bytes: Buffer,
    pos: Pos3,
    batch = 2000,
    options: PlaceOptions = {}
): Promise<number> {
    if (isSgpk(bytes)) {
        return placeSgpkStreamAsync(bytes, pos, batch, options);
    }
    let layout = parseStructureLayout(bytes);
    if (options.mirror != null || options.rotation != null) {
        layout = transformLayout(layout, { mirror: options.mirror, rotation: options.rotation });
    }
    return placeLayoutAsync(layout, pos, batch, options);
}

/** Place an in-memory NbtCompound (shape templates) at `pos`. */
export async function placeNbtAsync(
    nbt: NbtCompound,
    pos: Pos3,
    batch = 600,
    options: PlaceOptions = {}
): Promise<number> {
    return placeBytesAsync(Buffer.from(new Uint8Array(nbt.toBinaryNBT() as ArrayBuffer)), pos, batch, options);
}

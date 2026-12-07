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
import { isSgpk, openSgpkStreaming, parseSgpkLayout, sgpkItemToLayoutEntry } from "../io/SgpkCodec";
import { remapStates } from "./StateRemap";
import { fillCommand, runNow } from "../game/Cmd";
import { classifyCmdError } from "../game/Chunks";
import ExtraBlock, { statesSnbtOf } from "../holo/ExtraBlock";
import { describeError, logFailure } from "../util/Safe";
import { clearContainerForWrite } from "./ContainerClear";
import {
    TargetHint,
    decideTickBudgetMs,
    isAirBlockName,
    isBlockEntityCarrier,
    mayHoldContainer,
    mergeGreedyBoxes,
    normaliseDeg,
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
    entry: StructureLayout["palette"][number] | null;
    nbt: NbtCompound | null | undefined;
}

function buildPaletteMeta(palette: StructureLayout["palette"]): PaletteMeta[] {
    const out: PaletteMeta[] = new Array(palette.length);
    for (let i = 0; i < palette.length; i++) {
        const entry = palette[i] ?? null;
        const name = String(entry?.name ?? "");
        const hasStates = entry?.states != null && Object.keys(entry.states).length > 0;
        out[i] = {
            name,
            isAir: isAirBlockName(name),
            isVoid: name === "minecraft:structure_void",
            hasStates,
            isCarrier: name !== "" && isBlockEntityCarrier(name),
            entry,
            nbt: undefined,
        };
    }
    return out;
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

/** Execute one C++ /fill box for a stateless block or air. Returns true when handled. */
function tryFillBox(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    dimid: 0 | 1 | 2,
    blockName: string,
    targetHint: TargetHint | undefined
): boolean {
    if (typeof mc === "undefined" || typeof mc.runcmdEx !== "function") return false;
    if (silentContainerClear() && targetHint == null) return false;
    clearHintContainersInBox(x0, y0, z0, x1, y1, z1, dimid, targetHint);
    const cmd = fillCommand(
        new Pos3(x0, y0, z0, dimid),
        new Pos3(x1, y1, z1, dimid),
        blockName,
        ""
    );
    if (cmd == null) return false;
    const res = runNow(cmd);
    if (res.ok) return true;
    return classifyCmdError(res.out, res.ok) === "noop";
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
    const targetHint = options.targetHint;
    const budgetMs = tickBudget(options.tickBudgetMs);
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
            (p) => {
                const m = paletteMeta[p];
                if (m == null || m.isVoid || m.hasStates || m.isCarrier) return false;
                if (m.isAir) return writeAir;
                return m.name !== "";
            },
            4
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
            const ok = tryFillBox(wx0, wy0, wz0, wx1, wy1, wz1, dimid, m.name, targetHint);
            if (ok) {
                written += box.volume;
                fillDone += box.volume;
                opsInSlice += 32;
                await maybeYield(Math.min(total, fillDone));
            } else {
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

    const beByCoord = new Map<string, NbtTag>();
    const sySz = sy * sz;
    for (const be of st.blockEntities) {
        const lx = Math.floor(be.cell / sySz);
        const rest = be.cell - lx * sySz;
        const ly = Math.floor(rest / sz);
        const lz = rest - ly * sz;
        const [rx, rz] = transformXZ(lx, lz, sx, sz, mirrorX, mirrorZ, rotation);
        try {
            beByCoord.set(rx + "," + ly + "," + rz, decodeCompoundTag(be.nbt));
        } catch {
            // skip corrupt external block entity payload
        }
    }

    const hasExtraBridge = ExtraBlock.available();
    const liqByCoord = new Map<string, number>();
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
            }
        } else {
            ExtraBlock.noteSkipped(st.liquids.length);
        }
    }

    const baseX = Math.floor(pos.x);
    const baseY = Math.floor(pos.y);
    const baseZ = Math.floor(pos.z);
    const dimid = pos.dimid;
    const writeAir = options.writeAir === true;
    const clearContainers = silentContainerClear();
    const targetHint = options.targetHint;
    const budgetMs = tickBudget(options.tickBudgetMs);
    const allowFill = options.useFill !== false && (!clearContainers || targetHint != null);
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

    const writeAirRegion = async (rx0: number, y0: number, rz0: number, rx1: number, y1: number, rz1: number) => {
        const wx0 = baseX + rx0, wy0 = baseY + y0, wz0 = baseZ + rz0;
        const wx1 = baseX + rx1, wy1 = baseY + y1, wz1 = baseZ + rz1;
        const vol = (wx1 - wx0 + 1) * (wy1 - wy0 + 1) * (wz1 - wz0 + 1);
        if (targetHint != null && targetHint.isBoxAllAir(wx0, wy0, wz0, wx1, wy1, wz1)) {
            processed += vol;
            return;
        }
        if (!(await ensureReady(wx0, wy0, wz0, wx1, wy1, wz1))) {
            processed += vol;
            return;
        }
        if (allowFill && tryFillBox(wx0, wy0, wz0, wx1, wy1, wz1, dimid, "minecraft:air", targetHint)) {
            written += vol;
            processed += vol;
            opsInSlice += 32;
            await maybeYield();
            return;
        }
        const airMeta = paletteMeta[0];
        for (let x = wx0; x <= wx1; x++) {
            for (let y = wy0; y <= wy1; y++) {
                for (let z = wz0; z <= wz1; z++) {
                    if (writeSingleCell(x, y, z, dimid, airMeta, undefined, targetHint, pendingEntities, clearContainers) === "written") {
                        written++;
                        opsInSlice++;
                        if (hasExtraBridge) ExtraBlock.clear(x, y, z, dimid);
                        if ((opsInSlice & 31) === 0) await maybeYield();
                    }
                }
            }
        }
        processed += vol;
    };

    await reader.streamStructure(0, {
        async onEmptyChunk(empty) {
            if (!writeAir) {
                processed += empty.dx * empty.dy * empty.dz;
                return;
            }
            const { rx0, rz0, rx1, rz1 } = transformBoxXZ(
                empty.x0, empty.z0, empty.x0 + empty.dx - 1, empty.z0 + empty.dz - 1,
                sx, sz, mirrorX, mirrorZ, rotation
            );
            await writeAirRegion(rx0, empty.y0, rz0, rx1, empty.y0 + empty.dy - 1, rz1);
        },

        async onChunk(chunk) {
            const { x0, y0, z0, dx, dy, dz } = chunk;
            const vol = dx * dy * dz;
            const { rx0, rz0, rx1, rz1 } = transformBoxXZ(
                x0, z0, x0 + dx - 1, z0 + dz - 1,
                sx, sz, mirrorX, mirrorZ, rotation
            );
            const y1 = y0 + dy - 1;
            const wx0 = baseX + rx0, wy0 = baseY + y0, wz0 = baseZ + rz0;
            const wx1 = baseX + rx1, wy1 = baseY + y1, wz1 = baseZ + rz1;

            if (chunk.uniform) {
                const meta = paletteMeta[chunk.uniformId];
                if (meta == null || meta.isVoid) {
                    processed += vol;
                    return;
                }
                if (meta.isAir) {
                    if (writeAir) await writeAirRegion(rx0, y0, rz0, rx1, y1, rz1);
                    else processed += vol;
                    return;
                }
                if (!(await ensureReady(wx0, wy0, wz0, wx1, wy1, wz1))) {
                    processed += vol;
                    return;
                }
                const chunkHasSpecial = beByCoord.size > 0 || liqByCoord.size > 0;
                if (allowFill && !meta.hasStates && !meta.isCarrier && !chunkHasSpecial) {
                    if (tryFillBox(wx0, wy0, wz0, wx1, wy1, wz1, dimid, meta.name, targetHint)) {
                        written += vol;
                        processed += vol;
                        opsInSlice += 32;
                        await maybeYield();
                        return;
                    }
                }
                for (let rx = rx0; rx <= rx1; rx++) {
                    for (let ly = y0; ly <= y1; ly++) {
                        for (let rz = rz0; rz <= rz1; rz++) {
                            const ck = chunkHasSpecial ? rx + "," + ly + "," + rz : "";
                            const et = beByCoord.size > 0 ? beByCoord.get(ck) : undefined;
                            const did = writeSingleCell(
                                baseX + rx, baseY + ly, baseZ + rz, dimid, meta, et, targetHint, pendingEntities, clearContainers
                            ) === "written";
                            if (did) { written++; opsInSlice++; }
                            if (hasExtraBridge && liqByCoord.size > 0) applyLiquidAt(baseX + rx, baseY + ly, baseZ + rz, ck, did);
                            if ((opsInSlice & 31) === 0 && opsInSlice > 0) await maybeYield();
                        }
                    }
                }
                processed += vol;
                return;
            }

            if (!(await ensureReady(wx0, wy0, wz0, wx1, wy1, wz1))) {
                processed += vol;
                return;
            }
            const rw = rx1 - rx0 + 1;
            const rh = dy;
            const rd = rz1 - rz0 + 1;
            const rhRd = rh * rd;
            const localGrid = new Int32Array(rw * rh * rd);
            const ids = chunk.ids!;
            let cIdx = 0;
            for (let ly = 0; ly < dy; ly++) {
                for (let lz = 0; lz < dz; lz++) {
                    const szZ = z0 + lz;
                    for (let lx = 0; lx < dx; lx++) {
                        const pid = ids[cIdx++];
                        const [rx, rz] = transformXZ(x0 + lx, szZ, sx, sz, mirrorX, mirrorZ, rotation);
                        localGrid[(rx - rx0) * rhRd + ly * rd + (rz - rz0)] = pid;
                    }
                }
            }

            let covered: Uint8Array | null = null;
            if (allowFill && vol >= 8) {
                const merge = mergeGreedyBoxes(
                    rw, rh, rd,
                    (idx) => {
                        const lx = Math.floor(idx / rhRd);
                        const rest = idx - lx * rhRd;
                        const ly = Math.floor(rest / rd);
                        const lz = rest - ly * rd;
                        if (beByCoord.size > 0 && beByCoord.has((rx0 + lx) + "," + (y0 + ly) + "," + (rz0 + lz))) return -1;
                        if (hasExtraBridge && liqByCoord.size > 0 && liqByCoord.has((rx0 + lx) + "," + (y0 + ly) + "," + (rz0 + lz))) return -1;
                        return localGrid[idx];
                    },
                    (p) => {
                        const m = paletteMeta[p];
                        if (m == null || m.isVoid || m.hasStates || m.isCarrier) return false;
                        if (m.isAir) return writeAir;
                        return m.name !== "";
                    },
                    4
                );
                covered = merge.covered;
                for (let b = 0; b < merge.boxes.length; b++) {
                    const box = merge.boxes[b];
                    const m = paletteMeta[box.paletteIndex];
                    const bx0 = wx0 + box.x0, by0 = wy0 + box.y0, bz0 = wz0 + box.z0;
                    const bx1 = wx0 + box.x1, by1 = wy0 + box.y1, bz1 = wz0 + box.z1;
                    if (m.isAir && targetHint != null && targetHint.isBoxAllAir(bx0, by0, bz0, bx1, by1, bz1)) {
                        continue;
                    }
                    if (tryFillBox(bx0, by0, bz0, bx1, by1, bz1, dimid, m.name, targetHint)) {
                        written += box.volume;
                        opsInSlice += 24;
                        await maybeYield();
                    } else {
                        for (let cx = box.x0; cx <= box.x1; cx++) {
                            const cxOff = cx * rhRd;
                            for (let cy = box.y0; cy <= box.y1; cy++) {
                                const cyOff = cxOff + cy * rd;
                                for (let cz = box.z0; cz <= box.z1; cz++) {
                                    covered[cyOff + cz] = 0;
                                }
                            }
                        }
                    }
                }
            }

            const totalLocal = rw * rh * rd;
            for (let idx = 0; idx < totalLocal; idx++) {
                if (covered != null && covered[idx] === 1) continue;
                const pid = localGrid[idx];
                const meta = paletteMeta[pid];
                if (meta == null || meta.isVoid) continue;
                if (meta.isAir && !writeAir) continue;
                const lx = Math.floor(idx / rhRd);
                const rest = idx - lx * rhRd;
                const ly = Math.floor(rest / rd);
                const lz = rest - ly * rd;
                const rx = rx0 + lx;
                const gy = y0 + ly;
                const rz = rz0 + lz;
                const ck = (beByCoord.size > 0 || liqByCoord.size > 0) ? rx + "," + gy + "," + rz : "";
                const et = beByCoord.size > 0 ? beByCoord.get(ck) : undefined;
                const did = writeSingleCell(
                    baseX + rx, baseY + gy, baseZ + rz, dimid, meta, et, targetHint, pendingEntities, clearContainers
                ) === "written";
                if (did) { written++; opsInSlice++; }
                if (hasExtraBridge && liqByCoord.size > 0) applyLiquidAt(baseX + rx, baseY + gy, baseZ + rz, ck, did);
                if ((opsInSlice & 31) === 0 && opsInSlice > 0) await maybeYield();
            }
            processed += vol;
        },
    });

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

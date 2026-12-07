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

import { StructureLayout, NbtTypedValue, parseStructureLayout, snbtOf, toLseTag, transformLayout, TransformOptions } from "../io/NbtCodec";
import ExtraBlock, { statesSnbtOf } from "../holo/ExtraBlock";
import { describeError, logFailure } from "../util/Safe";
import { clearContainerForWrite } from "./ContainerClear";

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
}

/** `silentContainerClear` (default true): empty a container before its block is replaced. */
function silentContainerClear(): boolean {
    try {
        return Config.get(Config.GLOBAL, "silentContainerClear", true) !== false;
    } catch {
        return true;
    }
}

/**
 * Write a parsed structure into the world with its minimum corner at `pos`,
 * yielding to the scheduler every `batch` blocks.
 * @returns how many blocks were written
 */
export async function placeLayoutAsync(
    layout: StructureLayout,
    pos: Pos3,
    batch = 600,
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

    const cache = new Map<number, NbtCompound | null>();
    /** block entity payloads waiting for the blocks to exist */
    const pendingEntities: Array<[number, number, number, any]> = [];
    const baseX = Math.floor(pos.x);
    const baseY = Math.floor(pos.y);
    const baseZ = Math.floor(pos.z);
    const writeAir = options.writeAir === true;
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
    let skipped = 0;
    let sinceYield = 0;

    for (let i = 0; i < total && i < layout.indices.length; i++) {
        const paletteIndex = layout.indices[i];
        // -1 = "no block", leave the world alone.
        if (paletteIndex == null || paletteIndex < 0) continue;

        let blockNbt = cache.get(paletteIndex);
        if (blockNbt === undefined) {
            const entry = layout.palette[paletteIndex];
            blockNbt = entry ? blockNbtOf(entry) : null;
            cache.set(paletteIndex, blockNbt);
        }
        if (blockNbt == null) continue;

        // Banner patterns, chest contents and sign text are block ENTITY data: `block.setNbt`
        // only takes name/states, so the payload is written through Block.getBlockEntity().
        const entityTag = layout.blockEntities?.get(i);

        const name = String(blockNbt.getData("name") ?? "");
        const isAir = name === "" || name === "minecraft:air" || name === "minecraft:void_air" || name === "minecraft:cave_air";
        if (name === "minecraft:structure_void") continue;
        if (isAir && !writeAir) continue;

        const { x, y, z } = cellCoords(i, sz, sy);
        const targetX = baseX + x;
        const targetY = baseY + y;
        const targetZ = baseZ + z;

        try {
            const block = mc.getBlock(targetX, targetY, targetZ, pos.dimid);
            if (block == null) {
                // unloaded chunk: nothing to compare against, nothing we can write
            } else {
                const entry = layout.palette[paletteIndex];
                const hasStates = entry?.states != null && Object.keys(entry.states).length > 0;
                if (!shouldWriteTarget(block.type, name, hasStates)) {
                    skipped++;
                } else {
                    // A container that still holds items spills them the moment its block is
                    // replaced. Empty it through the CONTAINER API first (rewriting the block entity
                    // NBT does NOT work - that write is itself the trigger); only container cells pay
                    // for this, everything else is untouched.
                    if (silentContainerClear()) {
                        try {
                            clearContainerForWrite(block);
                        } catch {
                            // the write below must happen either way
                        }
                    }
                    try {
                        const ok = block.setNbt(blockNbt) === true;
                        let target = mc.getBlock(targetX, targetY, targetZ, pos.dimid) ?? block;
                        // `setNbt` can report success and still leave the cell empty for a block
                        // that owns a block entity, so verify instead of trusting the flag.
                        if (!ok || String(target.type ?? "") !== name) {
                            // A block that owns a block entity (banner, chest, sign) cannot always
                            // be materialised by NBT alone; create it first, then apply the payload.
                            //
                            // Both forms exist in the LSE typings: (x, y, z, dimId, name, tileData)
                            // and (pos, name, tileData). Use the coordinate form the rest of the
                            // code base uses, and VERIFY: setBlock can report true while the cell
                            // still holds air.
                            if (typeof mc.setBlock === "function") {
                                let made = false;
                                try {
                                    made = mc.setBlock(targetX, targetY, targetZ, pos.dimid, name, 0) === true;
                                } catch {
                                    made = false;
                                }
                                const created = mc.getBlock(targetX, targetY, targetZ, pos.dimid);
                                if (created != null && String(created.type ?? "") === name) {
                                    created.setNbt(blockNbt);
                                    target = created;
                                } else {
                                    logOnce("blockEntityCreate", "cannot create " + name + " at " +
                                        targetX + "," + targetY + "," + targetZ + " (setBlock=" + made + ")");
                                }
                            }
                        }
                        // Only count a cell that really holds the block afterwards: `setNbt` can
                        // answer true and leave the cell empty for a block-entity carrier.
                        const verified = mc.getBlock(targetX, targetY, targetZ, pos.dimid);
                        if (verified == null || String(verified.type ?? "") !== name) {
                            skipped++;
                            continue;
                        }
                        if (entityTag != null) {
                            // A block entity created by `setNbt` is not reachable until the world
                            // ticks, so the payload is applied after the batch instead.
                            pendingEntities.push([targetX, targetY, targetZ, entityTag]);
                        }
                        written++;
                    } catch {
                        // the game rejected this block (e.g. an invalid state)
                    }
                    if (hasExtraBridge && writeAir && !liquidMap.has(i)) {
                        ExtraBlock.clear(targetX, targetY, targetZ, pos.dimid);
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
                    ExtraBlock.set(targetX, targetY, targetZ, pos.dimid, info.name, info.snbt);
                }
            }
        } catch {
            // access failed; skip
        }

        if (++sinceYield >= batch) {
            sinceYield = 0;
            flushBlockEntities(pendingEntities, pos.dimid);
            if (options.onProgress != null) {
                try {
                    options.onProgress(i + 1, total, written);
                } catch {
                    // ignore
                }
            }
            await new Promise((r) => setTimeout(r, 0));
        }
    }

    // A block entity created by `setNbt` only becomes reachable once the world ticks, so the
    // queue is drained across a couple of ticks before the leftovers are dropped.
    for (let pass = 0; pass < 3 && pendingEntities.length > 0; pass++) {
        const failed = flushBlockEntities(pendingEntities, pos.dimid);
        if (failed === 0) break;
        await new Promise((r) => setTimeout(r, 0));
    }
    return written;
}

/**
 * Place NBT bytes (a .mcstructure image) at `pos`.
 * @param options mirror / rotation plus air handling
 */
export async function placeBytesAsync(
    bytes: Buffer,
    pos: Pos3,
    batch = 600,
    options: PlaceOptions = {}
): Promise<number> {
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

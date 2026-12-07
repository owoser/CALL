import { StructureLayout } from "../io/NbtCodec";
import { cellIndex } from "../io/StructureOrder";

/**
 * Pure placement acceleration helpers (zero LSE imports so unit tests run offline).
 *
 * Powers CALL's fast placement pipeline:
 *  - 3D greedy rectangular box merging for C++ `/fill` (up to 32,768 cells/cmd)
 *  - Target-world occupancy & container hint extracted from the undo capture (zero extra getBlock)
 *  - Chunk-level affine box transform so SGPK chunks stream directly to world without dense copies
 *  - Block-entity carrier classification so ordinary blocks skip redundant verify getBlock calls
 */

export const MAX_FILL_VOLUME = 32768;

export interface FillBox {
    x0: number;
    y0: number;
    z0: number;
    x1: number;
    y1: number;
    z1: number;
    paletteIndex: number;
    volume: number;
}

export interface MergeResult {
    boxes: FillBox[];
    /** 1 = cell is covered by an emitted box; 0 = handle via per-cell path. */
    covered: Uint8Array;
}

/** Clamp the per-tick placement time budget (ms). Default 15ms keeps 20 TPS headroom. */
export function decideTickBudgetMs(raw: any): number {
    const n = Number(raw);
    if (!Number.isFinite(n)) return 15;
    return Math.min(45, Math.max(5, Math.floor(n)));
}

/**
 * Blocks that own a Bedrock BlockActor (block entity) or container.
 *
 * Only these blocks need container emptying or post-setNbt verification; ordinary blocks
 * (stone, dirt, planks, glass, stairs, slabs, etc.) never drop items or silently fail setNbt.
 */
const CARRIER_PATTERNS = [
    "chest", "shulker_box", "barrel", "hopper", "dispenser", "dropper",
    "furnace", "smoker", "brewing_stand", "banner", "sign", "skull", "head",
    "beacon", "bed", "flower_pot", "frame", "lectern", "jukebox", "beehive",
    "bee_nest", "campfire", "bookshelf", "decorated_pot", "crafter", "spawner",
    "command_block", "structure_block", "jigsaw", "conduit", "enchanting_table",
    "bell", "sculk_catalyst", "sculk_shrieker", "sculk_sensor", "vault",
    "suspicious_", "cauldron", "comparator", "daylight_detector", "end_gateway",
    "lodestone", "moving_block", "piston",
];

const CONTAINER_PATTERNS = [
    "chest", "shulker_box", "barrel", "hopper", "dispenser", "dropper",
    "furnace", "smoker", "brewing_stand", "jukebox", "lectern",
    "chiseled_bookshelf", "decorated_pot", "crafter", "campfire",
];

export function isBlockEntityCarrier(name: string): boolean {
    const lower = String(name ?? "").toLowerCase();
    for (let i = 0; i < CARRIER_PATTERNS.length; i++) {
        if (lower.indexOf(CARRIER_PATTERNS[i]) >= 0) return true;
    }
    return false;
}

export function mayHoldContainer(name: string): boolean {
    const lower = String(name ?? "").toLowerCase();
    for (let i = 0; i < CONTAINER_PATTERNS.length; i++) {
        if (lower.indexOf(CONTAINER_PATTERNS[i]) >= 0) return true;
    }
    return false;
}

export function isAirBlockName(name: string): boolean {
    return name === "" || name === "minecraft:air" || name === "minecraft:void_air" || name === "minecraft:cave_air";
}

/** Normalise degrees into 0 | 90 | 180 | 270. */
export function normaliseDeg(raw: number | string | undefined): 0 | 90 | 180 | 270 {
    const n = typeof raw === "number" ? raw : parseFloat(String(raw ?? "0"));
    if (!Number.isFinite(n)) return 0;
    return ((((Math.round(n / 90) * 90) % 360) + 360) % 360) as 0 | 90 | 180 | 270;
}

/** Transform a single local (x, z) inside [sx, sz] with mirror-first then clockwise rotation. */
export function transformXZ(
    x: number,
    z: number,
    sx: number,
    sz: number,
    mirrorX: boolean,
    mirrorZ: boolean,
    rotation: 0 | 90 | 180 | 270
): [number, number] {
    const nx = mirrorX ? sx - 1 - x : x;
    const nz = mirrorZ ? sz - 1 - z : z;
    switch (rotation) {
        case 90: return [sz - 1 - nz, nx];
        case 180: return [sx - 1 - nx, sz - 1 - nz];
        case 270: return [nz, sx - 1 - nx];
        default: return [nx, nz];
    }
}

/** Transform an inclusive local XZ box [x0..x1, z0..z1] into its inclusive transformed XZ bounds. */
export function transformBoxXZ(
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    sx: number,
    sz: number,
    mirrorX: boolean,
    mirrorZ: boolean,
    rotation: 0 | 90 | 180 | 270
): { rx0: number; rz0: number; rx1: number; rz1: number } {
    const [ax, az] = transformXZ(x0, z0, sx, sz, mirrorX, mirrorZ, rotation);
    const [bx, bz] = transformXZ(x1, z1, sx, sz, mirrorX, mirrorZ, rotation);
    return {
        rx0: ax < bx ? ax : bx,
        rz0: az < bz ? az : bz,
        rx1: ax > bx ? ax : bx,
        rz1: az > bz ? az : bz,
    };
}

/**
 * 3D greedy rectangular box merging over a local [sx, sy, sz] grid (index order: x*sy*sz + y*sz + z).
 *
 * Adjacent cells sharing the same eligible palette index are expanded along X, then Z, then Y
 * up to `maxVolume` (32,768 = Bedrock `/fill` limit). Only boxes reaching `minVolume` are
 * emitted; smaller pockets remain uncovered so the caller handles them with single-cell writes.
 */
export function mergeGreedyBoxes(
    sx: number,
    sy: number,
    sz: number,
    getCell: (idx: number) => number,
    isEligible: (paletteIndex: number) => boolean,
    minVolume = 4,
    maxVolume = MAX_FILL_VOLUME
): MergeResult {
    const total = sx * sy * sz;
    const sySz = sy * sz;
    const covered = new Uint8Array(total);
    const boxes: FillBox[] = [];

    for (let y = 0; y < sy; y++) {
        const yOff = y * sz;
        for (let z = 0; z < sz; z++) {
            for (let x = 0; x < sx; x++) {
                const startIdx = x * sySz + yOff + z;
                if (covered[startIdx]) continue;
                const p = getCell(startIdx);
                if (p < 0 || !isEligible(p)) continue;

                // 1. Expand along X
                let x1 = x;
                while (x1 + 1 < sx && (x1 - x + 2) <= maxVolume) {
                    const ni = (x1 + 1) * sySz + yOff + z;
                    if (covered[ni] || getCell(ni) !== p) break;
                    x1++;
                }
                const w = x1 - x + 1;

                // 2. Expand along Z
                let z1 = z;
                while (z1 + 1 < sz && w * (z1 - z + 2) <= maxVolume) {
                    let rowOk = true;
                    const nz = z1 + 1;
                    for (let cx = x; cx <= x1; cx++) {
                        const ni = cx * sySz + yOff + nz;
                        if (covered[ni] || getCell(ni) !== p) {
                            rowOk = false;
                            break;
                        }
                    }
                    if (!rowOk) break;
                    z1++;
                }
                const d = z1 - z + 1;

                // 3. Expand along Y
                let y1 = y;
                while (y1 + 1 < sy && w * d * (y1 - y + 2) <= maxVolume) {
                    let planeOk = true;
                    const nyOff = (y1 + 1) * sz;
                    for (let cx = x; cx <= x1 && planeOk; cx++) {
                        const xBase = cx * sySz + nyOff;
                        for (let cz = z; cz <= z1; cz++) {
                            const ni = xBase + cz;
                            if (covered[ni] || getCell(ni) !== p) {
                                planeOk = false;
                                break;
                            }
                        }
                    }
                    if (!planeOk) break;
                    y1++;
                }

                const h = y1 - y + 1;
                const volume = w * h * d;
                if (volume < minVolume) continue;

                for (let cx = x; cx <= x1; cx++) {
                    const cxBase = cx * sySz;
                    for (let cy = y; cy <= y1; cy++) {
                        const cyBase = cxBase + cy * sz;
                        for (let cz = z; cz <= z1; cz++) {
                            covered[cyBase + cz] = 1;
                        }
                    }
                }
                boxes.push({ x0: x, y0: y, z0: z, x1, y1, z1, paletteIndex: p, volume });
            }
        }
    }

    return { boxes, covered };
}

/**
 * Target-world occupancy & container summary built from the undo snapshot (zero extra getBlock!).
 *
 * Lets placement:
 *  - skip air chunks / boxes in O(1) when the target world is already air;
 *  - skip identical stateless blocks without calling mc.getBlock();
 *  - empty ONLY the few coordinates that actually hold containers before running /fill.
 */
export interface TargetHint {
    readonly originX: number;
    readonly originY: number;
    readonly originZ: number;
    readonly sx: number;
    readonly sy: number;
    readonly sz: number;
    readonly dimid: number;
    /** World coordinates of every container / block entity present in the target snapshot. */
    readonly containerCoords: ReadonlyArray<[number, number, number]>;
    /** Exact key set "x,y,z" for O(1) per-cell container checks. */
    readonly containerKeys: ReadonlySet<string>;
    /** Returns true if cell is known air, false if known non-air, null if outside hint bounds. */
    isAirAt(wx: number, wy: number, wz: number): boolean | null;
    /** Returns stateless block name if cell is known stateless, "" if stateful, null if out of bounds. */
    statelessNameAt(wx: number, wy: number, wz: number): string | null;
    /** True ONLY when every cell inside [x0..x1, y0..y1, z0..z1] is provably already air. */
    isBoxAllAir(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): boolean;
    /** Return every known container coordinate inside [x0..x1, y0..y1, z0..z1]. */
    containersInBox(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Array<[number, number, number]>;
    /** Mark a container coordinate as already emptied so we never clear it twice. */
    markContainerCleared(wx: number, wy: number, wz: number): void;
}

export function buildTargetHint(
    originX: number,
    originY: number,
    originZ: number,
    dimid: number,
    layout: StructureLayout
): TargetHint {
    const [sx, sy, sz] = layout.size;
    const total = sx * sy * sz;
    const sySz = sy * sz;
    const gx = Math.ceil(sx / 16);
    const gy = Math.ceil(sy / 16);
    const gz = Math.ceil(sz / 16);
    const nonAirSub = new Uint8Array(gx * gy * gz);
    const gyGz = gy * gz;

    // Palette classification done once
    const palAir = new Uint8Array(layout.palette.length);
    const palContainer = new Uint8Array(layout.palette.length);
    const palStatelessName: string[] = new Array(layout.palette.length);
    for (let i = 0; i < layout.palette.length; i++) {
        const e = layout.palette[i];
        const name = String(e?.name ?? "minecraft:air");
        const air = isAirBlockName(name);
        palAir[i] = air ? 1 : 0;
        palContainer[i] = (!air && mayHoldContainer(name)) ? 1 : 0;
        const hasStates = e?.states != null && Object.keys(e.states).length > 0;
        palStatelessName[i] = hasStates ? "" : name;
    }

    const cellPal = new Int32Array(total);
    cellPal.fill(-1);
    const containerKeys = new Set<string>();
    const containerCoords: Array<[number, number, number]> = [];
    const addContainer = (wx: number, wy: number, wz: number) => {
        const key = wx + "," + wy + "," + wz;
        if (containerKeys.has(key)) return;
        containerKeys.add(key);
        containerCoords.push([wx, wy, wz]);
    };

    for (let x = 0; x < sx; x++) {
        const xOff = x * sySz;
        const scx = (x >> 4) * gyGz;
        for (let y = 0; y < sy; y++) {
            const xyOff = xOff + y * sz;
            const scxy = scx + (y >> 4) * gz;
            for (let z = 0; z < sz; z++) {
                const idx = xyOff + z;
                const p = layout.indices[idx];
                if (p == null || p < 0 || p >= layout.palette.length) continue;
                cellPal[idx] = p;
                if (palAir[p] === 0) {
                    nonAirSub[scxy + (z >> 4)] = 1;
                    if (palContainer[p] === 1) {
                        addContainer(originX + x, originY + y, originZ + z);
                    }
                }
            }
        }
    }

    if (layout.blockEntities != null && layout.blockEntities.size > 0) {
        for (const cell of layout.blockEntities.keys()) {
            if (cell < 0 || cell >= total) continue;
            const x = Math.floor(cell / sySz);
            const rest = cell - x * sySz;
            const y = Math.floor(rest / sz);
            const z = rest - y * sz;
            addContainer(originX + x, originY + y, originZ + z);
        }
    }

    const cleared = new Set<string>();

    const inBounds = (wx: number, wy: number, wz: number) => {
        const lx = wx - originX;
        const ly = wy - originY;
        const lz = wz - originZ;
        return lx >= 0 && lx < sx && ly >= 0 && ly < sy && lz >= 0 && lz < sz;
    };

    return {
        originX,
        originY,
        originZ,
        sx,
        sy,
        sz,
        dimid,
        containerCoords,
        containerKeys,
        isAirAt(wx, wy, wz) {
            if (!inBounds(wx, wy, wz)) return null;
            const idx = cellIndex(wx - originX, wy - originY, wz - originZ, sz, sy);
            const p = cellPal[idx];
            if (p < 0) return true;
            return palAir[p] === 1;
        },
        statelessNameAt(wx, wy, wz) {
            if (!inBounds(wx, wy, wz)) return null;
            const idx = cellIndex(wx - originX, wy - originY, wz - originZ, sz, sy);
            const p = cellPal[idx];
            if (p < 0) return "minecraft:air";
            return palStatelessName[p];
        },
        isBoxAllAir(x0, y0, z0, x1, y1, z1) {
            const lx0 = x0 - originX;
            const ly0 = y0 - originY;
            const lz0 = z0 - originZ;
            const lx1 = x1 - originX;
            const ly1 = y1 - originY;
            const lz1 = z1 - originZ;
            if (lx0 < 0 || ly0 < 0 || lz0 < 0 || lx1 >= sx || ly1 >= sy || lz1 >= sz) return false;

            // Fast sub-chunk check first
            let anyNonAirSub = false;
            for (let cx = lx0 >> 4; cx <= (lx1 >> 4) && !anyNonAirSub; cx++) {
                const scx = cx * gyGz;
                for (let cy = ly0 >> 4; cy <= (ly1 >> 4) && !anyNonAirSub; cy++) {
                    const scxy = scx + cy * gz;
                    for (let cz = lz0 >> 4; cz <= (lz1 >> 4); cz++) {
                        if (nonAirSub[scxy + cz] !== 0) {
                            anyNonAirSub = true;
                            break;
                        }
                    }
                }
            }
            if (!anyNonAirSub) return true;

            // Exact check only when the overlapping 16^3 sub-chunk has some non-air elsewhere
            for (let x = lx0; x <= lx1; x++) {
                const xOff = x * sySz;
                for (let y = ly0; y <= ly1; y++) {
                    const xyOff = xOff + y * sz;
                    for (let z = lz0; z <= lz1; z++) {
                        const p = cellPal[xyOff + z];
                        if (p >= 0 && palAir[p] === 0) return false;
                    }
                }
            }
            return true;
        },
        containersInBox(x0, y0, z0, x1, y1, z1) {
            if (containerCoords.length === 0) return [];
            const out: Array<[number, number, number]> = [];
            for (let i = 0; i < containerCoords.length; i++) {
                const [cx, cy, cz] = containerCoords[i];
                if (cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1 && cz >= z0 && cz <= z1) {
                    const k = cx + "," + cy + "," + cz;
                    if (!cleared.has(k)) out.push([cx, cy, cz]);
                }
            }
            return out;
        },
        markContainerCleared(wx, wy, wz) {
            cleared.add(wx + "," + wy + "," + wz);
        },
    };
}

/**
 * Blocks that must NOT be batched through C++ `/fill` even when consecutive:
 *  - multi-block / attached / gravity / liquid / redstone-reactive blocks that can break,
 *    pop off as items, or interact unexpectedly when placed in bulk.
 * Ordinary structural blocks (stone, planks, logs, stairs, slabs, walls, fences, glass,
 * concrete, terracotta, wool, leaves, trapdoors, pillars, bricks, copper, etc.) are all allowed.
 */
const FILL_UNSAFE_PATTERNS = [
    "_door", "bed", "water", "lava", "fire", "portal", "tnt",
    "sand", "gravel", "concrete_powder", "anvil", "scaffolding", "pointed_dripstone",
    "piston", "cactus", "sugar_cane", "bamboo", "vine", "torch", "lantern",
    "button", "lever", "pressure_plate", "rail", "redstone_wire", "repeater",
    "comparator", "carpet", "snow_layer", "flower", "tallgrass", "double_plant",
    "sapling", "wheat", "carrots", "potatoes", "beetroot", "nether_wart", "cocoa",
    "kelp", "seagrass", "coral", "lily_pad", "tripwire", "ladder", "hanging_",
    "sign", "banner", "skull", "head", "candle", "amethyst_cluster", "bud",
    "big_dripleaf", "small_dripleaf", "spore_blossom", "glow_lichen", "sculk_vein",
    "chorus_", "sweet_berry_bush", "cave_vines", "twisting_vines", "weeping_vines",
    "bell", "cake", "turtle_egg", "sniffer_egg", "frog_spawn",
];

/** True when a block should stay on per-cell placement instead of `/fill` batching. */
export function isFillUnsafeBlock(name: string): boolean {
    const lower = String(name ?? "").toLowerCase();
    if (lower === "") return true;
    // Keep sandstone / red_sandstone eligible despite containing "sand"
    if (lower.includes("sandstone")) return false;
    // Keep trapdoors eligible despite containing "door"
    const normalized = lower.replace(/trapdoor/g, "");
    for (let i = 0; i < FILL_UNSAFE_PATTERNS.length; i++) {
        if (normalized.indexOf(FILL_UNSAFE_PATTERNS[i]) >= 0) return true;
    }
    return false;
}

/**
 * Format a structure palette entry's typed NBT states into BDS 1.26 `/fill` command syntax:
 *   `["key"=val,"key2"="str",...]`
 *
 * Returns:
 *   - `""` when the block has no states (stateless)
 *   - `"[...]"` when every state can be represented losslessly for `/fill`
 *   - `null` when any state type/key is unsupported (caller must fall back to per-cell NBT)
 */
export function formatFillStates(states: Record<string, any> | undefined | null): string | null {
    if (states == null || typeof states !== "object") return "";
    const keys = Object.keys(states);
    if (keys.length === 0) return "";
    const parts: string[] = [];
    for (let i = 0; i < keys.length; i++) {
        const rawKey = keys[i];
        const key = rawKey.toLowerCase();
        if (!/^[a-z0-9_]+(:[a-z0-9_]+)?$/.test(key)) return null;
        const raw = states[rawKey];
        if (raw == null) return null;
        let tagType: number;
        let val: any;
        if (typeof raw === "object" && "type" in raw && "value" in raw) {
            tagType = Number(raw.type);
            val = raw.value;
        } else if (typeof raw === "boolean") {
            tagType = 1;
            val = raw ? 1 : 0;
        } else if (typeof raw === "number") {
            tagType = 3;
            val = raw;
        } else if (typeof raw === "string") {
            tagType = 8;
            val = raw;
        } else {
            return null;
        }

        if (tagType === 1) {
            // Bedrock block-state Byte tags encode booleans (0 -> false, 1 -> true).
            if (val === 0 || val === false) {
                parts.push('"' + key + '"=false');
            } else if (val === 1 || val === true) {
                parts.push('"' + key + '"=true');
            } else {
                return null;
            }
        } else if (tagType === 2 || tagType === 3) {
            const n = Number(val);
            if (!Number.isInteger(n)) return null;
            parts.push('"' + key + '"=' + n);
        } else if (tagType === 8) {
            const s = String(val);
            if (!/^[A-Za-z0-9_.:-]+$/.test(s)) return null;
            parts.push('"' + key + '"="' + s + '"');
        } else {
            return null;
        }
    }
    return "[" + parts.join(",") + "]";
}

export interface MacroChunkRef {
    /** Original structure-relative local origin and dims [0..size-1]. */
    x0: number;
    y0: number;
    z0: number;
    dx: number;
    dy: number;
    dz: number;
    /** Transformed inclusive bounds in destination-relative coordinates. */
    rx0: number;
    rx1: number;
    ry0: number;
    ry1: number;
    rz0: number;
    rz1: number;
    /** Present SGPK chunk source, or -1 for an omitted all-air chunk. */
    packId: number;
    offset: number;
}

export interface MacroTile {
    /** Tile grid coordinates (64-block stride), sorted by (tx, tz, ty). */
    tx: number;
    ty: number;
    tz: number;
    /** Tight inclusive destination-relative bounds covering all chunks in this tile. */
    rx0: number;
    ry0: number;
    rz0: number;
    rx1: number;
    ry1: number;
    rz1: number;
    chunks: MacroChunkRef[];
}

function floorDiv16(n: number): number {
    return Math.floor(n / 16);
}

/**
 * Group SGPK chunks (and optionally omitted all-air chunks when `writeAir` is true) into
 * destination-space 64x64x64 macro tiles, sorted strictly by `(tx, tz, ty)`.
 *
 * Benefits:
 *  1. Aligns with 64x64 rolling tickingarea leases so multi-million-block pastes visit each
 *     64x64 horizontal slice ONCE instead of thrashing leases back and forth per chunk row.
 *  2. Enables cross-16^3-chunk 3D greedy `/fill` merging (up to 32,768 cells per command)
 *     while bounding temporary working memory to <= 1 macro tile (~1-2 MB).
 *  3. Skips completely empty macro tiles in O(1) with zero memory or lease allocation.
 */
export function planMacroTiles(
    min: [number, number, number],
    size: [number, number, number],
    presentChunks: Array<[number, number, number, number, number]>,
    mirrorX: boolean,
    mirrorZ: boolean,
    rotation: 0 | 90 | 180 | 270,
    includeEmptyAir: boolean,
    tileSize = 64
): MacroTile[] {
    const [sx, sy, sz] = size;
    const cx0 = floorDiv16(min[0]);
    const cy0 = floorDiv16(min[1]);
    const cz0 = floorDiv16(min[2]);
    const cx1 = floorDiv16(min[0] + sx - 1);
    const cy1 = floorDiv16(min[1] + sy - 1);
    const cz1 = floorDiv16(min[2] + sz - 1);

    const tileMap = new Map<string, MacroTile>();
    const addChunk = (
        cx: number,
        cy: number,
        cz: number,
        packId: number,
        offset: number
    ) => {
        const baseX = cx * 16 - min[0];
        const baseY = cy * 16 - min[1];
        const baseZ = cz * 16 - min[2];
        const xs = Math.max(0, -baseX);
        const ys = Math.max(0, -baseY);
        const zs = Math.max(0, -baseZ);
        const xe = Math.min(16, sx - baseX);
        const ye = Math.min(16, sy - baseY);
        const ze = Math.min(16, sz - baseZ);
        if (xs >= xe || ys >= ye || zs >= ze) return;
        const x0 = baseX + xs;
        const y0 = baseY + ys;
        const z0 = baseZ + zs;
        const dx = xe - xs;
        const dy = ye - ys;
        const dz = ze - zs;
        const { rx0, rz0, rx1, rz1 } = transformBoxXZ(
            x0, z0, x0 + dx - 1, z0 + dz - 1,
            sx, sz, mirrorX, mirrorZ, rotation
        );
        const ry0 = y0;
        const ry1 = y0 + dy - 1;
        const tx = Math.floor(rx0 / tileSize);
        const ty = Math.floor(ry0 / tileSize);
        const tz = Math.floor(rz0 / tileSize);
        const key = tx + "," + tz + "," + ty;
        let tile = tileMap.get(key);
        if (tile == null) {
            tile = { tx, ty, tz, rx0, ry0, rz0, rx1, ry1, rz1, chunks: [] };
            tileMap.set(key, tile);
        } else {
            if (rx0 < tile.rx0) tile.rx0 = rx0;
            if (ry0 < tile.ry0) tile.ry0 = ry0;
            if (rz0 < tile.rz0) tile.rz0 = rz0;
            if (rx1 > tile.rx1) tile.rx1 = rx1;
            if (ry1 > tile.ry1) tile.ry1 = ry1;
            if (rz1 > tile.rz1) tile.rz1 = rz1;
        }
        tile.chunks.push({ x0, y0, z0, dx, dy, dz, rx0, rx1, ry0, ry1, rz0, rz1, packId, offset });
    };

    const presentSet = includeEmptyAir ? new Set<string>() : null;
    for (let i = 0; i < presentChunks.length; i++) {
        const [cx, cy, cz, packId, offset] = presentChunks[i];
        if (presentSet != null) presentSet.add(cx + "," + cy + "," + cz);
        addChunk(cx, cy, cz, packId, offset);
    }

    if (includeEmptyAir && presentSet != null) {
        for (let cy = cy0; cy <= cy1; cy++) {
            for (let cz = cz0; cz <= cz1; cz++) {
                for (let cx = cx0; cx <= cx1; cx++) {
                    if (presentSet.has(cx + "," + cy + "," + cz)) continue;
                    addChunk(cx, cy, cz, -1, 0);
                }
            }
        }
    }

    const tiles = Array.from(tileMap.values());
    tiles.sort((a, b) => (a.tx - b.tx) || (a.tz - b.tz) || (a.ty - b.ty));
    return tiles;
}

import * as fs from "fs";
import * as path from "path";
import Area3 from "../common/Area3";
import Paths from "../common/Paths";
import CAPlayer from "../user/CAPlayer";
import { Pos3 } from "../common/Pos3";
import { Warn } from "../util/Error";
import { describeError } from "../util/Safe";
import { MsgType, online, tell } from "../util/Msg";
import { placeBytesAsync, placeLayoutAsync, placeSgpkStreamAsync } from "./StructurePlacement";
import { TargetHint } from "./FastFillPlan";
import StructureStore, { StoredFormat, sliceFileName } from "./StructureStore";
import { StructureLayout, transformLayout } from "../io/NbtCodec";

/**
 * Structure slices: capture to CALL's own .mcstructure files, restore them into the world.
 *
 * WHY NOT mc.setStructure / /structure load
 * -----------------------------------------
 * Verified with tests/live on LL 26.51.x + LSE 0.22.x:
 *
 *   mc.getStructure()  -> works, NBT is correct.
 *   mc.setStructure()  -> silently no-op with engine-captured NBT, and an ACCESS
 *                         VIOLATION (0xC0000005, StructureTemplate::placeInWorld) with a
 *                         hand-built template. That crash is what dropped every player
 *                         whenever 1.6.1 pasted or generated a shape.
 *   /structure save|load -> works, but the saved structures live only for the current
 *                         session (`disk` mode produced no file anywhere on the server),
 *                         so they cannot back CALL's save/load/list feature.
 *
 * So CALL keeps owning its files (unchanged, 1.x-compatible path) and restores them by
 * writing blocks one at a time, yielding between batches.
 */
export default class NBTService {
    /** CALL's own structure store. */
    public static readonly PATH = Paths.NBT;

    /**
     * Absolute path of one slice.
     *
     * `saveid` stays the historical `<sid>_<x>_<z>` key so every call site keeps working; the
     * folder and the on-disk name come from StructureStore. A structure that fits in one slice
     * is stored as `<sid>.mcstructure`, a split one as `<sid>_<x>_<z>.mcstructure`.
     */
    public static filePath(saveid: string, format?: StoredFormat): string {
        const raw = String(saveid ?? "");
        // Prefer an exact registered sid first (e.g. a .sgpk named "area_1130_1256").
        let sid: string;
        let sliceX = 0;
        let sliceZ = 0;
        let hasSliceSuffix = false;
        if (StructureStore.dirOf(raw) != null || StructureStore.formatOf(raw) != null) {
            sid = raw;
        } else {
            const m = /^(.*)_(\d+)_(\d+)$/.exec(raw);
            if (m != null) {
                sid = m[1];
                sliceX = Number(m[2]);
                sliceZ = Number(m[3]);
                hasSliceSuffix = true;
            } else {
                sid = raw;
            }
        }
        const dir = StructureStore.dirOf(sid) ?? StructureStore.dirOf(raw.split("_")[0]);
        const slices = StructureStore.slicesOf(sid) ?? StructureStore.slicesOf(raw.split("_")[0]);
        const folder = dir == null ? NBTService.PATH : path.join(NBTService.PATH, dir);
        const fmt = format ?? StructureStore.formatOf(sid);

        if (fmt === "sgpk") {
            return path.join(folder, sid + ".sgpk");
        }
        const file = slices == null
            ? raw
            : sliceFileName(sid, sliceX, sliceZ, slices[0], slices[1]);
        if (fmt === "mcstructure") {
            return path.join(folder, file + ".mcstructure");
        }
        // Unregistered id: probe .sgpk first, then fall back to legacy .mcstructure.
        const sgpkDirect = path.join(folder, sid + ".sgpk");
        if (fs.existsSync(sgpkDirect)) return sgpkDirect;
        if (file !== sid) {
            const sgpkSlice = path.join(folder, file + ".sgpk");
            if (fs.existsSync(sgpkSlice)) return sgpkSlice;
        }
        return path.join(folder, file + ".mcstructure");
    }

    /** Detect the on-disk format of a structure / slice id. */
    public static formatOf(saveid: string): StoredFormat {
        return NBTService.filePath(saveid).toLowerCase().endsWith(".sgpk") ? "sgpk" : "mcstructure";
    }

    /** Size in bytes of the stored structure file, or -1 if missing. */
    public static fileSize(saveid: string): number {
        try {
            return fs.statSync(NBTService.filePath(saveid)).size;
        } catch {
            return -1;
        }
    }

    private static ensureDir(): void {
        fs.mkdirSync(NBTService.PATH, { recursive: true });
    }

    /** Capture a region in-memory via mc.getStructure() and return its binary NBT bytes. */
    public static captureBytes(area: Area3, ignoreBlocks = false, ignoreEntities = false): Buffer {
        let comp: NbtCompound | null = null;
        try {
            comp = mc.getStructure(
                new IntPos(area.start.x, area.start.y, area.start.z, area.start.dimid),
                new IntPos(area.end.x, area.end.y, area.end.z, area.end.dimid),
                ignoreBlocks,
                ignoreEntities
            );
        } catch (e) {
            throw new Error("getStructure failed for " + area.toString() + ": " + describeError(e));
        }
        if (comp == null) {
            throw new Error("getStructure returned nothing for " + area.toString() + " (is the area loaded?)");
        }
        return Buffer.from(new Uint8Array(comp.toBinaryNBT() as ArrayBuffer));
    }

    /** Capture a region into a named .mcstructure file. */
    public static save(saveid: string, area: Area3, ignoreBlocks = false, ignoreEntities = false): void {
        if (saveid == null || saveid === "") throw new Error("NBTService.save: empty id");
        const bytes = NBTService.captureBytes(area, ignoreBlocks, ignoreEntities);
        NBTService.ensureDir();
        StructureStore.writeAtomic(NBTService.filePath(saveid, "mcstructure"), bytes);
    }

    /** Atomically write a pre-encoded .sgpk buffer to disk. */
    public static writeSgpk(saveid: string, bytes: Buffer): string {
        if (saveid == null || saveid === "") throw new Error("NBTService.writeSgpk: empty id");
        NBTService.ensureDir();
        const file = NBTService.filePath(saveid, "sgpk");
        StructureStore.writeAtomic(file, bytes);
        return file;
    }

    public static saveFromNBT(saveid: string, comp: NbtCompound): boolean {
        try {
            NBTService.writeFile(saveid, comp);
            return true;
        } catch (e) {
            logger.warn("[NBTService] saveFromNBT failed: " + describeError(e));
            return false;
        }
    }

    public static writeFile(saveid: string, comp: NbtCompound): void {
        if (comp == null) throw new Error("writeFile: empty nbt");
        NBTService.ensureDir();
        const bytes = Buffer.from(new Uint8Array(comp.toBinaryNBT() as ArrayBuffer));
        StructureStore.writeAtomic(NBTService.filePath(saveid), bytes);
    }

    public static exists(saveid: string): boolean {
        try {
            return fs.statSync(NBTService.filePath(saveid)).isFile();
        } catch {
            return false;
        }
    }

    /** Saveids already reported as missing, so a many-slice paste logs one line each. */
    private static readonly missingReported = new Set<string>();

    /**
     * Report where the slice was expected, then throw the translation key.
     *
     * The key alone (`dynamic.StructureManager.load.missingFile`) tells an operator nothing: the
     * interesting part is which file we looked for and in which folder, because a missing slice is
     * almost always a path problem (folder moved, metadata lost, clipboard older than the store
     * migration) rather than a broken file.
     */
    private static missing(saveid: string): never {
        try {
            if (!NBTService.missingReported.has(saveid)) {
                if (NBTService.missingReported.size > 200) NBTService.missingReported.clear();
                NBTService.missingReported.add(saveid);
                logger.warn("[store] 找不到切片文件: " + saveid + " → " + NBTService.filePath(saveid));
            }
        } catch {
            // logging must never hide the real error
        }
        throw new Warn("dynamic.StructureManager.load.missingFile");
    }

    /** Raw bytes of a stored structure. */
    public static readBytes(saveid: string): Buffer {
        const file = NBTService.filePath(saveid);
        try {
            return fs.readFileSync(file);
        } catch {
            // The path matters: a public structure is resolved from a folder name, and the
            // one thing an operator needs to see is where we looked.
            NBTService.missing(saveid);
        }
    }

    /** Absolute path a saveid resolves to (diagnostics only). */
    public static pathOf(saveid: string): string {
        return NBTService.filePath(saveid);
    }

    /** Read a stored structure back as NBT (also used by export). */
    public static read(saveid: string): NbtCompound {
        const raw = NBTService.readBytes(saveid);
        const copy = new Uint8Array(raw.length);
        copy.set(raw);
        const parsed = NBT.parseBinaryNBT(copy.buffer as ArrayBuffer);
        if (parsed == null) throw new Error("cannot parse structure " + saveid);
        return parsed;
    }

    /**
     * Async variant used by the traversal engine.
     * NOTE: mirror/rotation are accepted for API compatibility; per-block placement
     * writes the captured orientation as-is.
     */
    public static async loadAsync(
        caPlayer: CAPlayer,
        saveid: string,
        pos: Pos3,
        mirror: string | number = "none",
        rotation: number = 0,
        opts?: { writeAir?: boolean; targetHint?: TargetHint }
    ): Promise<number> {
        if (!NBTService.exists(saveid)) NBTService.missing(saveid);
        const bytes = NBTService.readBytes(saveid);
        const batch = Number(Config_getNum("placeBatchBlocks", 2000));
        return placeBytesAsync(bytes, pos, batch > 0 ? batch : 2000, {
            rotation: typeof rotation === "number" ? rotation : parseFloat(String(rotation)) || 0,
            mirror: String(mirror ?? "none"),
            writeAir: opts?.writeAir !== false,
            restore: true,
            targetHint: opts?.targetHint,
            onProgress: (done, total, written) => NBTService.reportProgress(caPlayer, done, total, written),
        });
    }

    /** Stream an SGPK buffer directly to the world Pack-by-Pack & Chunk-by-Chunk. */
    public static async loadSgpkStreamAsync(
        caPlayer: CAPlayer,
        bytes: Buffer,
        pos: Pos3,
        mirror: string | number = "none",
        rotation: number = 0,
        opts?: {
            writeAir?: boolean;
            targetHint?: TargetHint;
            ensureAreaLoaded?: (wx0: number, wy0: number, wz0: number, wx1: number, wy1: number, wz1: number) => Promise<boolean>;
        }
    ): Promise<number> {
        const batch = Number(Config_getNum("placeBatchBlocks", 2000));
        return placeSgpkStreamAsync(bytes, pos, batch > 0 ? batch : 2000, {
            rotation: typeof rotation === "number" ? rotation : parseFloat(String(rotation)) || 0,
            mirror: String(mirror ?? "none"),
            writeAir: opts?.writeAir !== false,
            restore: true,
            targetHint: opts?.targetHint,
            ensureAreaLoaded: opts?.ensureAreaLoaded,
            onProgress: (done, total, written) => NBTService.reportProgress(caPlayer, done, total, written),
        });
    }

    /** Place an already-decoded (and optionally already-transformed) StructureLayout at `pos`. */
    public static async loadLayoutAsync(
        caPlayer: CAPlayer,
        layout: StructureLayout,
        pos: Pos3,
        mirror: string | number = "none",
        rotation: number = 0,
        opts?: { writeAir?: boolean; targetHint?: TargetHint }
    ): Promise<number> {
        const batch = Number(Config_getNum("placeBatchBlocks", 2000));
        const rot = typeof rotation === "number" ? rotation : parseFloat(String(rotation)) || 0;
        const mir = String(mirror ?? "none");
        const prepared = (rot !== 0 || (mir !== "none" && mir !== ""))
            ? transformLayout(layout, { mirror: mir, rotation: rot })
            : layout;
        return placeLayoutAsync(prepared, pos, batch > 0 ? batch : 2000, {
            writeAir: opts?.writeAir !== false,
            restore: true,
            targetHint: opts?.targetHint,
            onProgress: (done, total, written) => NBTService.reportProgress(caPlayer, done, total, written),
        });
    }

    private static lastTip = 0;

    /** Throttled progress text for a long restore. */
    private static reportProgress(caPlayer: CAPlayer, done: number, total: number, written: number): void {
        const now = Date.now();
        if (now - NBTService.lastTip < 1000) return;
        NBTService.lastTip = now;
        const player = online(caPlayer.xuid);
        if (player == null || total <= 0) return;
        const pct = Math.floor((done * 100) / total);
        tell(player, "CALL: " + pct + "% (" + written + "/" + total + ")", MsgType.TIP);
    }

    public static del(saveid: string): boolean {
        const file = NBTService.filePath(saveid);
        // data/nbt/public/ belongs to the operator: CALL may read it, never delete it.
        if (file.replace(/\\/g, "/").includes("/public/")) {
            logger.warn("[store] refused to delete a public structure file: " + file);
            return false;
        }
        try {
            fs.unlinkSync(file);
            return true;
        } catch {
            return false;
        }
    }
}

/** Small helper so this module stays independent of Config's static init order. */
function Config_getNum(key: string, fallback: number): number {
    try {
        const Config = require("../common/Config").default;
        const v = Number(Config.get(Config.GLOBAL, key, fallback));
        return Number.isFinite(v) ? v : fallback;
    } catch {
        return fallback;
    }
}

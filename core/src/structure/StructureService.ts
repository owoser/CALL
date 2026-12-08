import Config from "../common/Config";
import Constant from "../temp/Constant";
import * as fs from "fs";
import * as path from "path";
import Players from "../user/Players";
import Area3 from "../common/Area3";
import CAPlayer from "../user/CAPlayer";
import { Pos3 } from "../common/Pos3";
import { Complex, Data, Structure, StructureFormat } from "../common/Structure";
import { Areas } from "../temp/Data";
import StrFactory from "../util/StrFactory";
import NBTService from "./NBTService";
import Tr from "../util/Translator";
import { MsgType, online, tell } from "../util/Msg";
import { describeError, logFailure, sleep } from "../util/Safe";
import { acquire, isLoaded, waitLoaded } from "../game/Chunks";
import { clipboardBox, clipboardMin } from "./Clipboard";
import StructureStore, { StoreKind, StoredFormat, sliceFileName } from "./StructureStore";
import { StructureLayout, parseStructureLayout, transformLayout } from "../io/NbtCodec";
import { encodeSgpkFromLayout, mergeSliceLayouts, readSgpkSummary, sliceLayout } from "../io/SgpkCodec";
import { TargetHint, buildTargetHint, decideTickBudgetMs } from "./FastFillPlan";

/** One warn is enough when historical snapshots carry no dimension. */
let warnedUndoDimension = false;
import { Degrees, MirrorMode, PivotMode, sliceDestMin, transformedSize } from "./Rotate";


/**
 * Copy / paste / save / load / undo / redo.
 *
 * Behavioural fixes in 2.0.0 (all of them were "copy does nothing" or "undo restores a
 * different region" class bugs):
 *
 *  - `save()` and `load()` were `async` but never awaited their own traversal, so
 *    `otherSave()` fired every slice of a multi-slice operation concurrently;
 *  - `NBTService.save` threw because its output directory did not exist, and the
 *    throw happened inside a promise callback, i.e. it vanished into an unhandled
 *    rejection;
 *  - `traversal()` had no `finally`, so any failure left `forbidCmd` stuck on
 *    ("请等待当前操作完成") and the boss bar on screen forever;
 *  - `loadChunk()` teleported the player around to force chunk loading even when the
 *    caller did not want that, and could not be turned off;
 *  - stored player data from older versions can be missing `redoList`/`copy`, which
 *    crashed every entry point that iterated it.
 */
export default class StructureService {
    public static STRUCT_OPN_MOD = {
        FAST: 0,
        STABLE: 1
    }
    public static uid = 0;
    /** Target-world hint captured by the most recent undoSave, consumed once by the next write. */
    private static undoHints = new Map<string, { dimid: number; at: number; hint: TargetHint }>();

    /** Consume the TargetHint captured by the immediately preceding undoSave (valid for 30s). */
    public static takeTargetHint(xuid: string, dimid: number): TargetHint | undefined {
        const entry = StructureService.undoHints.get(xuid);
        if (entry == null) return undefined;
        StructureService.undoHints.delete(xuid);
        if (entry.dimid !== dimid || Date.now() - entry.at > 30000) return undefined;
        return entry.hint;
    }

    // ---------------------------------------------------------------- helpers
    private static langOf(caPlayer: CAPlayer): string {
        const p = online(caPlayer?.xuid);
        return p ? p.langCode : "en_US";
    }

    private static tip(caPlayer: CAPlayer, text: string, type: number = MsgType.RAW): void {
        tell(online(caPlayer?.xuid), text, type);
    }

    /**
     * Older structures.json files predate `redoList`/`copy`; make sure every entry
     * point can iterate them without a null check dance.
     */
    public static normalizeData(data: any): Data {
        const out: any = data && typeof data === "object" ? data : {};
        if (out.copy == null || typeof out.copy !== "object") out.copy = {};
        if (!Array.isArray(out.undoList)) out.undoList = [];
        if (!Array.isArray(out.redoList)) out.redoList = [];
        if (out.saveList == null || typeof out.saveList !== "object") out.saveList = {};
        if (out.pid == null) out.pid = "0001";
        return out as Data;
    }

    // ------------------------------------------------------------ chunk gate
    /**
     * Wait until both corners of `area` are readable.
     *
     * The player is NEVER moved for this any more. `Chunks.acquire` takes a ticking-area
     * LEASE that must outlive the whole slice (both the undo capture and the /fill), so the
     * lease is taken by traversal() around the slice callback - see below.
     */
    private static async loadChunk(caPlayer: CAPlayer, area: Area3): Promise<boolean> {
        if (isLoaded(area)) return true;

        const lang = StructureService.langOf(caPlayer);
        if (caPlayer.settings.loadChuckTip) {
            StructureService.tip(caPlayer, StrFactory.cmdMsg(
                Tr._(lang, "dynamic.StructureManager.loadChunk.overRange", area.toString())
            ));
        }
        return waitLoaded(area);
    }

    // -------------------------------------------------------------- storage
    public static register(xuid: string) {
        const pr = Config.get(Config.STRUCTURES, "private") ?? {};
        const template = StructureService.normalizeData(pr.default ? JSON.parse(JSON.stringify(pr.default)) : {});
        template.pid = ("0000" + Object.keys(pr).length).slice(-4);
        Config.set(Config.STRUCTURES, `private.${xuid}`, template);
        return template;
    }

    public static getData(xuid: string): Data {
        let data = Config.get(Config.STRUCTURES, `private.${xuid}`);
        if (data == null) {
            data = StructureService.register(xuid);
        }
        const normalized = StructureService.normalizeData(data);
        if (normalized !== data) {
            Config.set(Config.STRUCTURES, `private.${xuid}`, normalized);
        }
        return normalized;
    }

    public static setData(xuid: string, data: Data) {
        return Config.set(Config.STRUCTURES, `private.${xuid}`, data);
    }

    public static publicForEach(callback: (id: string, xuid: string) => void) {
        const pu = Config.get(Config.STRUCTURES, "public");
        if (pu == null || typeof pu !== "object") return;
        for (const key of Object.keys(pu)) {
            const structids = pu[key];
            if (!Array.isArray(structids)) continue;
            for (const id of structids) {
                if (id == null) continue;
                callback(id, key);
            }
        }
    }

    // ------------------------------------------------------------ traversal
    /**
     * Walk the slice grid, one slice at a time, with a progress bar.
     *
     * Guarantees: `forbidCmd` is always restored and a failing slice callback is treated
     * as a failure instead of an escaping exception.
     *
     * PROGRESS IS TEXT, NOT A BOSS BAR.
     * 2.0 called `Player.setBossBar(uid, title, percent, colour)` with colour 11 for
     * every fill; LSE casts that straight into BDS' `BossBarColor` (0..7) and the client
     * dropped the connection while the server kept running. Each call also emits a fake
     * `AddActorPacket` of type "player". Text is boring and cannot kick anyone - see
     * core/src/game/SafeArgs.ts.
     */
    public static async traversal(
        caPlayer: CAPlayer,
        areas: Areas,
        title: string,
        successCallback: (x: number, z: number) => Promise<boolean>,
        /** Receives the number of slices that failed (0 = complete success). */
        overCallback: (failed: number) => void,
        failCallback: (x: number, z: number) => void,
        waitTime: number = Number(Config.get(Config.GLOBAL, "traversalWaitTime", 0)) || 0,
        requireChunkLease = false
    ): Promise<void> {
        const mx = areas.length;
        const mz = mx > 0 ? areas[0].length : 0;
        let failedSlices = 0;
        if (mx === 0 || mz === 0) {
            overCallback(0);
            return;
        }

        const showProgress = () => !!caPlayer.settings.displayProgressBar;
        const total = mx * mz;
        let lastProgressAt = 0;
        const reportProgress = (percent: number, force = false) => {
            if (!showProgress() && !force) return;
            const now = Date.now();
            if (!force && now - lastProgressAt < 500) return;
            lastProgressAt = now;
            StructureService.tip(caPlayer, StrFactory.cmdMsg(title + " " + Math.round(percent) + "%"), MsgType.TIP);
        };

        caPlayer.forbidCmd = true; // 禁止执行指令
        try {
            reportProgress(0, true);

            const budgetMs = decideTickBudgetMs(Config.get(Config.GLOBAL, "placeTickBudgetMs", 15));
            let sliceClock = Date.now();
            for (let x = 0; x < mx; x++) {
                for (let z = 0; z < mz; z++) {
                    const slice = areas[x][z];
                    // A successful getBlock read does not prove the BDS command layer can
                    // edit this slice. Command-based fills must pin it even if readable.
                    const alreadyLoaded = !requireChunkLease && isLoaded(slice);
                    let lease: Awaited<ReturnType<typeof acquire>> | null = null;
                    let stepOk = false;
                    try {
                        if (!alreadyLoaded) lease = await acquire(slice, "slice " + x + "," + z);
                        const loaded = alreadyLoaded || await StructureService.loadChunk(caPlayer, slice);
                        if (loaded) {
                            try {
                                stepOk = await successCallback(x, z);
                            } catch (e) {
                                logFailure("StructureService.slice " + x + "," + z, e);
                                stepOk = false;
                            }
                        }
                    } catch (e) {
                        logFailure("StructureService.sliceLease " + x + "," + z, e);
                    } finally {
                        if (lease != null) lease.release();
                    }
                    if (!stepOk) {
                        failedSlices++;
                        try {
                            failCallback(x, z);
                        } catch (e) {
                            logFailure("StructureService.failCallback", e);
                        }
                        continue;
                    }
                    reportProgress(((x * mz + z + 1) * 100) / total);
                    if (waitTime > 0) {
                        await sleep(waitTime);
                        sliceClock = Date.now();
                    } else if (Date.now() - sliceClock >= budgetMs) {
                        await sleep(0);
                        sliceClock = Date.now();
                    }
                }
            }

            overCallback(failedSlices);
        } finally {
            caPlayer.forbidCmd = false;
            // NOTE: no position restore. 3.0 removed every teleport from the operation
            // paths (chunks are force-loaded with /tickingarea instead), so the player is
            // exactly where they were. 2.0 restored a LATCHED prePos owned by whichever
            // operation had last called savePos(), which teleported people to unrelated
            // places - e.g. every /ca shape load moved the player to the previous paste's
            // origin.
        }
    }

    public static getId(): number {
        return StructureService.uid++;
    }

    public static generateSid(): string {
        const timestamp = Date.now().toString(36);
        const randomString = Math.random().toString(36).substring(2, 4);
        return timestamp + randomString;
    }

    // ----------------------------------------------------------------- save
    public static async save(
        caPlayer: CAPlayer,
        structure: Structure,
        index: number,
        total: number,
        overCallback: (structid: string, data: any) => void,
        kind: StoreKind = "save",
        format?: StructureFormat
    ): Promise<void> {
        const xuid = caPlayer.xuid;
        const data = StructureService.getData(xuid);
        const areas = structure.getAreas();
        const structid = StructureService.generateSid();
        const lang = StructureService.langOf(caPlayer);
        const saveFormat: StructureFormat = format ?? structure.format ?? "mcstructure";
        let failed = false;

        // Where this structure lives: <player>/<name-or-id>/ for a save, copy/<id>/ for the
        // clipboard, undo|redo/<id>/ for snapshots. Registered before the first slice so
        // NBTService.filePath() resolves to the right folder.
        const ownerName = String(caPlayer.$?.realName ?? caPlayer.xuid ?? "player");

        if (saveFormat === "sgpk") {
            structure.format = "sgpk";
            StructureStore.prepare(kind, ownerName, structure.name, structid, 1, 1, "sgpk");
            const captured: Array<{ offsetX: number; offsetZ: number; layout: StructureLayout }> = [];

            await StructureService.traversal(
                caPlayer,
                areas,
                Tr._(lang, "dynamic.StructureManager.save.saving", `${index + 1}/${total}`),
                async (x: number, z: number) => {
                    let lastError: any = null;
                    for (let attempt = 0; attempt < 3; attempt++) {
                        try {
                            const bytes = NBTService.captureBytes(areas[x][z], false, !caPlayer.settings.saveEntity);
                            const layout = parseStructureLayout(bytes);
                            captured.push({
                                offsetX: areas[x][z].start.x - structure.area.start.x,
                                offsetZ: areas[x][z].start.z - structure.area.start.z,
                                layout,
                            });
                            return true;
                        } catch (e) {
                            lastError = e;
                            if (attempt < 2) await sleep(700);
                        }
                    }
                    logFailure("StructureService.save " + x + "," + z, lastError);
                    return false;
                },
                () => {
                    // Wait until the single .sgpk file is written before firing overCallback.
                },
                () => {
                    failed = true;
                },
                0
            );

            if (failed || captured.length === 0) {
                StructureStore.remove(structid, [structid], (id) => NBTService.filePath(id, "sgpk"));
                throw new Error(Tr._(lang, "dynamic.StructureManager.save.failed", structid));
            }

            try {
                const lens = structure.area.getLens();
                const unified = mergeSliceLayouts(captured, [lens[0], lens[1], lens[2]]);
                const profile = (kind === "copy" || kind === "undo" || kind === "redo") ? "fast" : "balanced";
                const sgpkBytes = encodeSgpkFromLayout(unified, structure.name || structid, [0, 0, 0], { profile });
                NBTService.writeSgpk(structid, sgpkBytes);
                if (kind === "undo") {
                    const stOrigin = structure.area.start;
                    StructureService.undoHints.set(caPlayer.xuid, {
                        dimid: stOrigin.dimid,
                        at: Date.now(),
                        hint: buildTargetHint(stOrigin.x, stOrigin.y, stOrigin.z, stOrigin.dimid, unified),
                    });
                }
            } catch (e) {
                StructureStore.remove(structid, [structid], (id) => NBTService.filePath(id, "sgpk"));
                throw new Error(Tr._(lang, "dynamic.StructureManager.save.failed", structid) + ": " + describeError(e));
            }
            overCallback(structid, data);
            return;
        }

        StructureStore.prepare(kind, ownerName, structure.name, structid, structure.xSize, structure.zSize, "mcstructure");

        await StructureService.traversal(
            caPlayer,
            areas,
            Tr._(lang, "dynamic.StructureManager.save.saving", `${index + 1}/${total}`),
            async (x: number, z: number) => {
                const saveid = structid + "_" + x + "_" + z;
                // mc.getStructure returns null when the chunk is not ready yet, exactly like
                // /fill. Retry before declaring the slice lost.
                let lastError: any = null;
                for (let attempt = 0; attempt < 3; attempt++) {
                    try {
                        NBTService.save(saveid, areas[x][z], false, !caPlayer.settings.saveEntity);
                        return true;
                    } catch (e) {
                        lastError = e;
                        if (attempt < 2) await sleep(700);
                    }
                }
                logFailure("StructureService.save " + x + "," + z, lastError);
                return false;
            },
            () => {
                overCallback(structid, data);
            },
            (x: number, z: number) => {
                failed = true;
                // 删除所有已保存的切片
                for (let tz = 0; tz <= z; tz++) {
                    for (let tx = 0; tx <= x; tx++) {
                        NBTService.del(structid + "_" + tx + "_" + tz);
                    }
                }
            },
            20
        );

        if (failed) {
            throw new Error(Tr._(lang, "dynamic.StructureManager.save.failed", structid));
        }
    }

    // ----------------------------------------------------------------- load
    public static async load(
        caPlayer: CAPlayer,
        preStructure: Structure,
        structid: string,
        posInt: Pos3,
        index: number,
        total: number,
        mirror = "none",
        degrees = "0_degrees",
        includeEntities = false,
        includeBlocks = true,
        waterlogged = false,
        integrity = 100,
        seed = "",
        /** Receives the number of slices that failed (0 = complete success). */
        overCallback: (failed: number) => void,
        clipboardOrigin: { x: number; y: number; z: number } | null = null,
        pivot: PivotMode = "inplace",
        clipboardSize: { x: number; y: number; z: number } | null = null,
        writeAir: boolean = true
    ): Promise<number> {
        let failedSlices = 0;
        // A slice keeps its offset inside the clipboard: subtracting the clipboard's minimum
        // corner (instead of Area3.relative(), which zeroes the origin) is what makes
        // multi-slice copies land next to each other instead of on top of each other.
        const area = Area3.fromArea3D(preStructure.area);
        if (clipboardOrigin != null) {
            area.start.x -= clipboardOrigin.x;
            area.start.y -= clipboardOrigin.y;
            area.start.z -= clipboardOrigin.z;
            area.end.x -= clipboardOrigin.x;
            area.end.y -= clipboardOrigin.y;
            area.end.z -= clipboardOrigin.z;
        } else {
            area.relative();
        }
        const degreeNum = parseFloat(degrees) || 0;
        const rotateDeg = degreeNum as Degrees;
        const mirrorMode = String(mirror ?? "none").toLowerCase() as MirrorMode;
        const lang = StructureService.langOf(caPlayer);
        const boxW = area.end.x - area.start.x + 1;
        const boxD = area.end.z - area.start.z + 1;

        const sliceSid = StructureStore.sliceSidOf(structid);
        const isSingleSgpk = preStructure.format === "sgpk"
            || StructureStore.formatOf(sliceSid) === "sgpk"
            || NBTService.formatOf(sliceSid) === "sgpk";

        const targetHint = StructureService.takeTargetHint(caPlayer.xuid, posInt.dimid);

        if (isSingleSgpk) {
            const rawBytes = NBTService.readBytes(sliceSid);
            const summary = readSgpkSummary(rawBytes);
            const [rawW, rawH, rawD] = summary.totalSize;
            const [ow, od] = transformedSize(rawW, rawD, rotateDeg);
            const oh = rawH;
            const totalW = clipboardSize != null ? clipboardSize.x : boxW;
            const totalD = clipboardSize != null ? clipboardSize.z : boxD;
            const [dx, dz] = sliceDestMin(
                area.start.x, area.start.z,
                boxW, boxD,
                totalW, totalD,
                rotateDeg, mirrorMode, pivot
            );
            const destOrigin = new Pos3(posInt.x + dx, posInt.y + area.start.y, posInt.z + dz, posInt.dimid);
            const destArea = new Area3(
                destOrigin,
                new Pos3(destOrigin.x + ow - 1, destOrigin.y + oh - 1, destOrigin.z + od - 1, posInt.dimid)
            );
            const sgpkAreas = new Structure(destArea).getAreas();
            const unloaded: Area3[] = [];
            for (let ix = 0; ix < sgpkAreas.length; ix++) {
                for (let iz = 0; iz < sgpkAreas[ix].length; iz++) {
                    if (!isLoaded(sgpkAreas[ix][iz])) unloaded.push(sgpkAreas[ix][iz]);
                }
            }

            // Always stream SGPK directly Pack-by-Pack & Chunk-by-Chunk so multi-million-block
            // structures never allocate dense transformed arrays. When <= 4 slices are unloaded,
            // lease them upfront; otherwise use a single rolling 64x64 on-demand lease.
            caPlayer.forbidCmd = true;
            const leases: Array<{ release: () => void }> = [];
            let rollingLease: { release: () => void } | null = null;
            let rollingKey = "";
            try {
                let allReady = true;
                if (unloaded.length <= 4) {
                    for (let i = 0; i < unloaded.length; i++) {
                        const lease = await acquire(unloaded[i], "sgpk " + i);
                        leases.push(lease);
                        if (!(await StructureService.loadChunk(caPlayer, unloaded[i]))) {
                            allReady = false;
                            break;
                        }
                    }
                }
                if (!allReady) {
                    failedSlices = 1;
                } else {
                    const ensureAreaLoaded = unloaded.length <= 4
                        ? undefined
                        : async (wx0: number, wy0: number, wz0: number, wx1: number, wy1: number, wz1: number): Promise<boolean> => {
                            const box = new Area3(
                                new Pos3(wx0, wy0, wz0, posInt.dimid),
                                new Pos3(wx1, wy1, wz1, posInt.dimid)
                            );
                            if (isLoaded(box)) return true;
                            const ix = Math.max(0, Math.min(sgpkAreas.length - 1, Math.floor((wx0 - destOrigin.x) / 64)));
                            const iz = Math.max(0, Math.min(sgpkAreas[ix].length - 1, Math.floor((wz0 - destOrigin.z) / 64)));
                            const key = ix + "," + iz;
                            if (key === rollingKey && rollingLease != null && isLoaded(box)) return true;
                            if (rollingLease != null) {
                                rollingLease.release();
                                rollingLease = null;
                                rollingKey = "";
                            }
                            const slice = sgpkAreas[ix][iz];
                            const leaseArea = new Area3(
                                new Pos3(Math.min(slice.start.x, wx0), Math.min(slice.start.y, wy0), Math.min(slice.start.z, wz0), posInt.dimid),
                                new Pos3(Math.max(slice.end.x, wx1), Math.max(slice.end.y, wy1), Math.max(slice.end.z, wz1), posInt.dimid)
                            );
                            rollingLease = await acquire(leaseArea, "sgpk_" + ix + "_" + iz);
                            rollingKey = key;
                            const ok = await StructureService.loadChunk(caPlayer, leaseArea);
                            if (!ok) failedSlices++;
                            return ok;
                        };
                    await NBTService.loadSgpkStreamAsync(caPlayer, rawBytes, destOrigin, mirrorMode, rotateDeg, {
                        writeAir,
                        targetHint,
                        ensureAreaLoaded,
                    });
                }
            } catch (e) {
                logFailure("StructureService.sgpkStream", e);
                failedSlices = Math.max(1, failedSlices);
            } finally {
                if (rollingLease != null) rollingLease.release();
                for (const l of leases) l.release();
                caPlayer.forbidCmd = false;
            }
            overCallback(failedSlices);
            return failedSlices;
        }

        const areas = new Structure(area).getAreas();

        // Where every slice goes. TWO transforms happen on the way to the world and they must
        // not both move the paste:
        //   * transformLayout() inside placeBytesAsync rotates the slice's own cells and
        //     normalises the result to [0..w-1] x [0..d-1];
        //   * this loop only decides the slice's minimum corner.
        // The old code additionally transformed the slice areas with Transform3 and shifted
        // them by (tx,tz) to undo the negative half of the rotation - but transformLayout
        // already did that, so every rotated paste landed (edge-1) blocks away from both the
        // preview and the requested position.
        for (let iz = 0; iz < preStructure.zSize; iz++) {
            for (let ix = 0; ix < preStructure.xSize; ix++) {
                const slice = areas[ix][iz];
                const sw = slice.end.x - slice.start.x + 1;
                const sd = slice.end.z - slice.start.z + 1;
                const [dx, dz] = sliceDestMin(
                    slice.start.x - area.start.x,
                    slice.start.z - area.start.z,
                    sw, sd,
                    boxW, boxD,
                    rotateDeg, mirrorMode, pivot
                );
                const [ow, od] = transformedSize(sw, sd, rotateDeg);
                areas[ix][iz] = new Area3(
                    new Pos3(posInt.x + dx, posInt.y, posInt.z + dz, posInt.dimid),
                    new Pos3(
                        posInt.x + dx + ow - 1,
                        posInt.y + (area.end.y - area.start.y),
                        posInt.z + dz + od - 1,
                        posInt.dimid
                    )
                );
            }
        }

        await StructureService.traversal(
            caPlayer,
            areas,
            Tr._(lang, "dynamic.StructureManager.load.loading", `${index + 1}/${total}`),
            (x: number, z: number) => {
                // A public structure is picked by its folder name; the files are named after
                // the internal slice id.
                const saveid = StructureStore.sliceSidOf(structid) + "_" + x + "_" + z;
                const target = areas[x][z].start;
                // placement is asynchronous (block by block, yielding between batches)
                return NBTService.loadAsync(caPlayer, saveid, target, mirror, degreeNum, {
                    writeAir,
                    targetHint,
                }).then(() => true);
            },
            (failed: number) => {
                failedSlices = failed;
                overCallback(failed);
            },
            () => {
                // handled by traversal (failCallback); nothing extra to clean up here
            },
            Number(Config.get(Config.GLOBAL, "traversalWaitTime", 0)) || 0
        );

        return failedSlices;
    }

    public static delete(caPlayer: CAPlayer, sid: string, st: Structure) {
        if (st == null) return;
        const saveids: string[] = [];
        if (st.format === "sgpk" || StructureStore.formatOf(sid) === "sgpk" || NBTService.formatOf(sid) === "sgpk") {
            saveids.push(sid);
            NBTService.del(sid);
        } else {
            for (let z = 0; z < st.zSize; z++) {
                for (let x = 0; x < st.xSize; x++) {
                    saveids.push(sid + "_" + x + "_" + z);
                    NBTService.del(sid + "_" + x + "_" + z);
                }
            }
        }
        StructureStore.remove(sid, saveids, (saveid) => NBTService.filePath(saveid));
        if (!st.isPublic) return;

        const pu = Config.get(Config.STRUCTURES, "public");
        if (pu == null || typeof pu !== "object") return;
        const xuid = caPlayer?.xuid;
        const list = pu[xuid];
        if (!Array.isArray(list)) return;
        pu[xuid] = list.filter((id: any) => id != null && id !== sid);
        if (pu[xuid].length === 0) delete pu[xuid];
        Config.set(Config.STRUCTURES, "public", pu);
    }

    public static getAllNBT(st: Structure, sid: string): NbtCompound[][] {
        const arr: NbtCompound[][] = [];
        sid = StructureStore.sliceSidOf(sid);
        for (let x = 0; x < st.xSize; x++) {
            const row: NbtCompound[] = [];
            for (let z = 0; z < st.zSize; z++) {
                row.push(NBTService.read(sid + "_" + x + "_" + z));
            }
            arr.push(row);
        }
        return arr;
    }

    /**
     * Rebuild the id → folder index and move any flat legacy file into the new layout.
     *
     * Runs once at startup. Every flat `data/nbt/<id>_x_z.mcstructure` is matched against
     * the metadata in data/structures.json so it lands in the right player's folder; files
     * that cannot be attributed go to `data/nbt/_orphan/`. Originals are copied into
     * `data/nbt/_legacy/` first, so nothing is lost if the layout ever needs a rollback.
     */
    public static migrateStore(): void {
        try {
            StructureStore.ensureRoots();
            const root = StructureStore.root();
            const legacyDir = path.join(root, "_legacy");
            const orphanDir = path.join(root, "_orphan");
            const privateRoot = Config.get(Config.STRUCTURES, "private");
            let moved = 0;
            let orphans = 0;

            // Where a structure lives when it is already in its folder. Built once, lazily:
            // a server with hundreds of structures would otherwise stat the whole tree per id.
            let indexedFromDisk: Map<string, { rel: string; format: StoredFormat }> | null = null;
            let backfilled = 0;
            const backfill = (sid: string, xSize: number, zSize: number) => {
                if (StructureStore.dirOf(sid) != null) return;
                if (indexedFromDisk == null) indexedFromDisk = StructureStore.scanFileEntries();
                let base = sid;
                let sizes: [number, number] = [xSize, zSize];
                let hit = indexedFromDisk.get(sid);
                if (hit == null) {
                    // A single slice can be stored as <sid>_0_0 (an older build wrote the index
                    // even for 1x1 structures); filePath() then has to be told to expect it.
                    hit = indexedFromDisk.get(sid + "_0_0");
                    if (hit == null) return;
                    base = sid + "_0_0";
                    sizes = [Math.max(xSize, 2), zSize];
                }
                if (hit.format === "sgpk") {
                    StructureStore.register(sid, hit.rel, 1, 1, "sgpk");
                    backfilled++;
                    return;
                }
                if (base !== sid && xSize * zSize <= 1) sizes = [Math.max(xSize, 2), Math.max(zSize, 1)];
                StructureStore.register(sid, hit.rel, sizes[0], sizes[1], hit.format);
                backfilled++;
            };

            const moveSlices = (sid: string, st: any, kind: StoreKind, ownerKey: string, displayName: string) => {
                if (st == null) return;
                const xSize = Number(st.xSize) || 1;
                const zSize = Number(st.zSize) || 1;
                // Only metadata is left for most historical players: prepare() would create a
                // folder (and its copy/undo parents) before we ever look for a slice file, which
                // is how a server collected one empty folder per player who ever logged in.
                let anyFile = false;
                for (let z = 0; z < zSize && !anyFile; z++) {
                    for (let x = 0; x < xSize && !anyFile; x++) {
                        if (fs.existsSync(path.join(root, sid + "_" + x + "_" + z + ".mcstructure"))) anyFile = true;
                    }
                }
                if (!anyFile && !fs.existsSync(path.join(root, sid + ".mcstructure"))) {
                    // Already migrated: the slices sit in <player>/<name>/, <player>/copy/<id>/ …
                    // Nothing to move, but the id -> folder map still has to be rebuilt. Skipping
                    // it made NBTService.filePath() fall back to data/nbt, so after the very next
                    // restart a clipboard or a saved structure could not be found at all
                    // (dynamic.StructureManager.load.missingFile, slice 0,0 first).
                    backfill(sid, xSize, zSize);
                    return;
                }
                const ownerName = StructureStore.playerNameOf(ownerKey) ?? ownerKey;
                StructureStore.prepare(kind, ownerName, displayName ?? st.name ?? sid, sid, xSize, zSize);
                for (let z = 0; z < zSize; z++) {
                    for (let x = 0; x < xSize; x++) {
                        const saveid = sid + "_" + x + "_" + z;
                        const src = path.join(root, saveid + ".mcstructure");
                        if (!fs.existsSync(src)) continue;
                        try {
                            fs.mkdirSync(legacyDir, { recursive: true });
                            fs.copyFileSync(src, path.join(legacyDir, saveid + ".mcstructure"));
                            StructureStore.writeAtomic(NBTService.filePath(saveid), fs.readFileSync(src));
                            fs.unlinkSync(src);
                            moved++;
                        } catch (e) {
                            logFailure("StructureService.migrate.move " + saveid, e);
                        }
                    }
                }
            };

            if (privateRoot != null && typeof privateRoot === "object") {
                for (const xuid of Object.keys(privateRoot)) {
                    const data = privateRoot[xuid];
                    if (data == null || typeof data !== "object") continue;
                    for (const sid of Object.keys(data.saveList ?? {})) {
                        moveSlices(sid, data.saveList[sid], "save", xuid, data.saveList[sid]?.name ?? sid);
                    }
                    for (const sid of Object.keys(data.copy ?? {})) {
                        moveSlices(sid, data.copy[sid], "copy", xuid, sid);
                    }
                    for (const [listName, kind] of [["undoList", "undo"], ["redoList", "redo"]] as Array<[string, StoreKind]>) {
                        const list = data[listName];
                        if (!Array.isArray(list)) continue;
                        for (const complex of list) {
                            for (const sid of Object.keys(complex ?? {})) {
                                moveSlices(sid, complex[sid], kind, xuid, sid);
                            }
                        }
                    }
                }
            }

            // Repair pass: an earlier build could produce `<sid>_NaN_<z>` when the slice index
            // failed to parse. The x index was 0 in every such case, so rename deterministically.
            const repair = (dir: string) => {
                let files: string[] = [];
                try {
                    files = fs.readdirSync(dir);
                } catch {
                    return;
                }
                for (const file of files) {
                    const m = /^(.*)_NaN_(\d+)\.mcstructure$/.exec(file);
                    if (m == null) continue;
                    const sid = m[1];
                    const z = Number(m[2]);
                    const slices = StructureStore.slicesOf(sid);
                    const target = path.join(dir, sliceFileName(sid, 0, z, slices?.[0] ?? 1, slices?.[1] ?? 2) + ".mcstructure");
                    try {
                        if (fs.existsSync(target)) fs.unlinkSync(path.join(dir, file));
                        else fs.renameSync(path.join(dir, file), target);
                    } catch {
                        // leave it
                    }
                }
            };
            const repairTree = (dir: string, depth: number) => {
                if (depth > 4) return;
                repair(dir);
                let subs: fs.Dirent[] = [];
                try {
                    subs = fs.readdirSync(dir, { withFileTypes: true });
                } catch {
                    return;
                }
                for (const sub of subs) {
                    if (!sub.isDirectory()) continue;
                    if (sub.name === "_legacy" || sub.name === "_orphan") continue;
                    repairTree(path.join(dir, sub.name), depth + 1);
                }
            };
            try {
                for (const dirent of fs.readdirSync(root, { withFileTypes: true })) {
                    if (!dirent.isDirectory()) continue;
                    if (dirent.name === "_legacy" || dirent.name === "_orphan") continue;
                    repairTree(path.join(root, dirent.name), 0);
                }
            } catch {
                // ignore
            }

            // Anything still flat is not referenced by any metadata: keep it, but somewhere tidy.
            let leftovers: string[] = [];
            try {
                leftovers = fs.readdirSync(root).filter((f) => /\.(sgpk|mcstructure)$/i.test(f));
            } catch {
                leftovers = [];
            }
            for (const file of leftovers) {
                try {
                    fs.mkdirSync(orphanDir, { recursive: true });
                    const src = path.join(root, file);
                    fs.copyFileSync(src, path.join(orphanDir, file));
                    fs.unlinkSync(src);
                    orphans++;
                } catch {
                    // ignore
                }
            }

            // Folders that hold no structure at all are leftover scaffolding from the old
            // migration (and from saves that failed before the first slice landed).
            const pruned = StructureStore.pruneEmptyFolders();

            if (backfilled > 0) {
                logger.info("[store] 索引回填 " + backfilled + " 个结构（切片已在各自的文件夹里）");
            }
            if (moved > 0 || orphans > 0 || pruned > 0) {
                logger.info("[store] 结构目录已整理：移动 " + moved + " 个切片" +
                    (orphans > 0 ? "，未归属 " + orphans + " 个（data/nbt/_orphan/）" : "") +
                    (pruned > 0 ? "，清理空目录 " + pruned + " 个" : "") +
                    "；原件备份在 data/nbt/_legacy/");
            }
        } catch (e) {
            logFailure("StructureService.migrateStore", e);
        }
    }

    /** Drop the cached sizes (public files were replaced on disk). */
    public static resetPublicCache(): void {
        StructureService.publicSizeCache.clear();
    }

    public static publicSizeOf(entry: { sid: string; folder: string; files: string[]; mtime: number; xSize: number; zSize: number; format?: StoredFormat }): [number, number, number] | null {
        const cached = StructureService.publicSizeCache.get(entry.sid);
        if (cached != null && cached.mtime === entry.mtime) return cached.size;
        try {
            const dir = path.join(StructureStore.publicRoot(), entry.folder);
            if (entry.format === "sgpk" || (entry.files[0] != null && /\.sgpk$/i.test(entry.files[0]))) {
                const summary = readSgpkSummary(fs.readFileSync(path.join(dir, entry.files[0])));
                StructureService.publicSizeCache.set(entry.sid, { mtime: entry.mtime, size: summary.totalSize });
                return summary.totalSize;
            }
            const max = Constant.STRUCTURE.MAX_LENGTH;
            const readLayout = (file: string) => parseStructureLayout(fs.readFileSync(path.join(dir, file)));

            // The last column/row slice carries the remainder, so width = max*(xSize-1) + lastW.
            const lastX = entry.xSize - 1;
            const lastZ = entry.zSize - 1;
            const lastFile = (x: number, z: number) =>
                entry.files.find((f) => new RegExp("_" + x + "_" + z + "\\.mcstructure$", "i").test(f)) ?? entry.files[0];
            const corner = readLayout(lastFile(lastX, lastZ));
            const first = readLayout(entry.files[0]);
            const width = max * lastX + corner.size[0];
            const depth = max * lastZ + corner.size[2];
            const height = Math.max(first.size[1], corner.size[1]);
            const size: [number, number, number] = [width, height, depth];
            StructureService.publicSizeCache.set(entry.sid, { mtime: entry.mtime, size });
            return size;
        } catch {
            return null;
        }
    }

    /**
     * A display name for the author of a structure.
     *
     * Saved structures record an xuid, published ones record "public" (they come from the
     * filesystem and have no author), and the author may simply be offline - so this must never
     * return undefined. The old code did `getCAPlayer(author).$.name` and took the whole form
     * down with it.
     */
    public static authorLabel(key: string, lang = "zh_CN"): string {
        const raw = String(key ?? "").trim();
        if (raw === "" || raw === "public") return Tr._(lang, "dynamic.StructureService.author.public", "公共结构");
        const caPlayer = Players.getCAPlayer(raw);
        if (caPlayer != null) {
            try {
                const name = caPlayer.$?.name;
                if (typeof name === "string" && name !== "") return name;
            } catch {
                // stale handle
            }
        }
        return StructureStore.playerNameOf(raw) ?? raw;
    }

    public static getPrivate(): any {
        return Config.get(Config.STRUCTURES, "private");
    }

    public static getPrivateArr(caPlayer: CAPlayer): any[] {
        const arr: any[] = [];
        const saveList = Config.get(Config.STRUCTURES, `private.${caPlayer.xuid}.saveList`);
        if (saveList == null || typeof saveList !== "object") return arr;
        Object.keys(saveList).forEach((structid) => {
            const st = saveList[structid];
            if (st == null) return;
            const format: StructureFormat = st.format ?? NBTService.formatOf(structid);
            arr.push({ id: structid, name: st.name, author: caPlayer.xuid, isPublic: !!st.isPublic, format });
        });
        return arr;
    }

    /**
     * Warn (once per scan) about files that were dropped straight into public/.
     *
     * Silent ignoring is worse than a clear message: the file looks published, the menu does
     * not list it, and the operator has no idea why.
     */
    public static loosePublicNotice(): string | null {
        const loose = StructureStore.loosePublicFiles();
        if (loose.length === 0) return null;
        return "[CALL] public/ 根目录有 " + loose.length + " 个结构文件（.sgpk / .mcstructure）没有放进文件夹，菜单不会列出它们：" +
            loose.slice(0, 3).join(", ") + (loose.length > 3 ? " …" : "") +
            " —— 请建一个文件夹再放进去，例如 public/领地02号/xxx.sgpk";
    }

    public static getPublicArr(): any[] {
        const arr: any[] = [];
        const seen = new Set<string>();

        // 1. files dropped into data/nbt/public/ - the FOLDER is the structure (and its id:
        //    folder names are unique on disk, while two copies of the same structure would
        //    share the internal slice id).
        for (const entry of StructureStore.scanPublic(true)) {
            const id = entry.id ?? entry.name;
            if (seen.has(id)) continue;
            seen.add(id);
            arr.push({ id, name: entry.name, author: "public", isPublic: true, format: entry.format });
        }

        // 2. structures an admin published through /ca save, kept for older servers
        StructureService.publicForEach((id: string, key: string) => {
            if (seen.has(id)) return;
            const st: Structure = Config.get(Config.STRUCTURES, `private.${key}.saveList.${id}`);
            if (st == null) return;
            seen.add(id);
            const format: StructureFormat = st.format ?? NBTService.formatOf(id);
            arr.push({ id: id, name: st.name, author: key, isPublic: !!st.isPublic, format });
        });
        return arr;
    }

    /**
     * Resolve a structure id the player asked for, regardless of where it lives.
     *
     * Own saves first, then the published registry, then a file in data/nbt/public/ - the
     * last one has no metadata anywhere, so its size is read from the file header.
     */
    public static getStructureById(caPlayer: CAPlayer, sid: string): Structure | null {
        const own: any = Config.get(Config.STRUCTURES, `private.${caPlayer.xuid}.saveList.${sid}`);
        if (own != null) return new Structure(own.area, own.name, !!own.isPublic, own.format);

        let found: Structure | null = null;
        StructureService.publicForEach((id: string, key: string) => {
            if (found != null || id !== sid) return;
            const st: any = Config.get(Config.STRUCTURES, `private.${key}.saveList.${id}`);
            if (st != null) found = new Structure(st.area, st.name, true, st.format);
        });
        if (found != null) return found;

        const scanned = StructureStore.scanPublic();
        if (
            StructureStore.isLoosePublic(sid + ".sgpk")
            || StructureStore.isLoosePublic(sid + ".mcstructure")
            || StructureStore.isLoosePublic(sid)
        ) {
            throw new Error("「" + sid + "」直接放在 public/ 根目录，不生效；请建一个文件夹（文件夹名=显示名）再放进去");
        }
        const entry = scanned.find((e) => (e.id ?? e.name) === sid)
            ?? scanned.find((e) => e.name === sid)
            ?? scanned.find((e) => e.sid === sid)
            ?? null;
        if (entry == null) return null;
        // Point the reader at this folder: the internal slice id may be shared by two copies.
        StructureStore.register(entry.sid, "public/" + entry.folder, entry.xSize, entry.zSize, entry.format);
        if (!entry.complete) {
            throw new Error("公开结构「" + entry.name + "」切片不全（" + entry.present + "/" + (entry.xSize * entry.zSize) + "），请把同一结构的切片一起放进去");
        }
        const size = StructureService.publicSizeOf(entry);
        if (size == null) return null;
        const area = new Area3(
            new Pos3(0, 0, 0, 0),
            new Pos3(Math.max(0, size[0] - 1), Math.max(0, size[1] - 1), Math.max(0, size[2] - 1), 0)
        );
        return new Structure(area, entry.name, true, entry.format);
    }

    /** Size of a public structure, read from its first slice (cached by mtime). */
    private static publicSizeCache = new Map<string, { mtime: number; size: [number, number, number] }>();


    public static getTargetStruct(st: Structure, pos: Pos3) {
        const area = Area3.fromArea3D(st.area).relative();
        area.start.add(pos.x, pos.y, pos.z);
        area.end.add(pos.x, pos.y, pos.z);
        return new Structure(area);
    }

    public static getTargetStructs(complex: Complex, targetPos: Pos3): Array<Structure> {
        const res: Array<Structure> = [];
        Object.keys(complex).forEach((sid) => {
            const area = Area3.fromArea3D(complex[sid].area).relative();
            area.start.add(targetPos.x, targetPos.y, targetPos.z);
            area.end.add(targetPos.x, targetPos.y, targetPos.z);
            res.push(new Structure(area));
        });
        return res;
    }

    // ------------------------------------------------------- internal writes
    private static async otherSave(
        caPlayer: CAPlayer,
        structArr: Array<Structure>,
        overCallback: (complex: Complex) => void,
        kind: StoreKind = "undo"
    ): Promise<Complex> {
        const complex: Complex = {};
        for (let i = 0; i < structArr.length; i++) {
            const st = structArr[i];
            st.name = "system_save";
            // Scheme A: internal snapshots (copy / undo / redo) always use single-file SGPK
            // for smaller disk footprint, CRC32 integrity, and seamless large-structure rotation.
            st.format = "sgpk";
            await StructureService.save(caPlayer, st, i, structArr.length, (structid: string) => {
                complex[structid] = st;
            }, kind, "sgpk");
        }
        overCallback(complex);
        return complex;
    }

    /**
     * Apply the next undo/redo entry.
     *
     * The snapshot is only consumed when EVERY slice restored. It previously popped the
     * entry first and deleted each slice file unconditionally after `load()` returned -
     * and `load()` swallows slice failures - so a failed undo destroyed the very data the
     * player needed to retry with.
     */
    private static async pop(caPlayer: CAPlayer, overCallback: () => void, mod: string): Promise<void> {
        const key = `private.${caPlayer.xuid}.${mod}List`;
        const list = Config.get(Config.STRUCTURES, key);
        if (!Array.isArray(list) || list.length === 0) {
            overCallback();
            return;
        }
        // peek, do not remove
        const complex = list[list.length - 1];
        const keys = Object.keys(complex ?? {});
        if (keys.length === 0) {
            list.pop();
            Config.set(Config.STRUCTURES, key, list);
            overCallback();
            return;
        }

        caPlayer.forbidCmd = true;
        let failed = 0;
        try {
            for (let i = 0; i < keys.length; i++) {
                const sid = keys[i];
                const st = complex[sid];
                // Snapshots written before dimensions were tracked can carry no dimid. Without one the
                // chunk gate waits for a region that can never load, so normalise it to the Overworld
                // and say so once instead of silently timing out.
                try {
                    const dim = Number(st?.area?.start?.dimid);
                    if (!Number.isFinite(dim) || dim < 0) {
                        if (st?.area?.start != null) st.area.start.dimid = 0;
                        if (st?.area?.end != null) st.area.end.dimid = 0;
                        if (!warnedUndoDimension) {
                            warnedUndoDimension = true;
                            logger.warn("[undo] 快照缺少维度，已按主世界处理（首次出现在 " + sid + "）");
                        }
                    }
                } catch {
                    // never block a rollback on bookkeeping
                }
                failed += await StructureService.load(
                    caPlayer, st, sid, st.area.start, i, keys.length,
                    "none", "0_degrees", false, true, false, 100, "",
                    () => { /* completion is read from the return value */ }
                );
            }

            const player = online(caPlayer.xuid);
            const lang = caPlayer.$?.langCode ?? "en_US";

            if (failed > 0) {
                // keep the entry AND the slice files so the player can retry
                if (player != null) {
                    tell(player, StrFactory.cmdWarn(
                        Tr._(lang, "dynamic.StructureManager.undo.incomplete", String(failed))
                    ), MsgType.RAW);
                }
                return;
            }

            list.pop();
            for (const sid of keys) StructureService.delete(caPlayer, sid, complex[sid]);
            Config.set(Config.STRUCTURES, key, list);
        } finally {
            caPlayer.forbidCmd = false;
            overCallback();
        }
    }

    public static clearCopy(caPlayer: CAPlayer) {
        const complex = Config.get(Config.STRUCTURES, `private.${caPlayer.xuid}.copy`);
        if (complex != null && typeof complex === "object") {
            Object.keys(complex).forEach((sid) => {
                StructureService.delete(caPlayer, sid, complex[sid]);
            });
        }
        Config.set(Config.STRUCTURES, `private.${caPlayer.xuid}.copy`, {});
    }

    public static clearUndoList(caPlayer: CAPlayer) {
        StructureService.clearList(caPlayer, "undoList");
    }

    public static clearRedoList(caPlayer: CAPlayer) {
        StructureService.clearList(caPlayer, "redoList");
    }

    private static clearList(caPlayer: CAPlayer, name: "undoList" | "redoList") {
        const key = `private.${caPlayer.xuid}.${name}`;
        const list = Config.get(Config.STRUCTURES, key);
        if (Array.isArray(list)) {
            list.forEach((complex: Complex) => {
                Object.keys(complex ?? {}).forEach((sid) => {
                    StructureService.delete(caPlayer, sid, complex[sid]);
                });
            });
        }
        Config.set(Config.STRUCTURES, key, []);
    }

    /**
     * 普通操作调用入口
     *
     * `failCallback` is not optional in spirit: without it a failed snapshot used to be
     * swallowed (only logged) and `overCallback` was never called, so the operation the
     * caller wanted to run simply never started and the player was told nothing at all.
     */
    public static undoSave(
        caPlayer: CAPlayer,
        structArr: Array<Structure>,
        overCallback: (complex: Complex) => void,
        failCallback?: (error: any) => void
    ) {
        StructureService.undoPush(caPlayer, structArr, (complex: Complex) => {
            StructureService.clearRedoList(caPlayer); // 清空 redoList
            overCallback(complex);
        }, failCallback);
    }

    /** undo 调用入口 */
    public static undoPush(
        caPlayer: CAPlayer,
        structArr: Array<Structure>,
        overCallback: (complex: Complex) => void,
        failCallback?: (error: any) => void
    ) {
        StructureService.otherSave(caPlayer, structArr, (complex: Complex) => {
            const data = StructureService.getData(caPlayer.xuid);
            data.undoList.push(complex);
            const max = Number(Config.get(Config.GLOBAL, "maxUndoStep", 10)) || 10;
            while (data.undoList.length > max) {
                const dropped = data.undoList.shift();
                Object.keys(dropped ?? {}).forEach((sid) => {
                    StructureService.delete(caPlayer, sid, dropped[sid]);
                });
            }
            Config.set(Config.STRUCTURES, `private.${caPlayer.xuid}`, data);
            overCallback(complex);
        }, "undo").catch((e) => {
            logFailure("StructureService.undoPush", e);
            if (failCallback != null) {
                try {
                    failCallback(e);
                } catch (e2) {
                    logFailure("StructureService.undoPush.fail", e2);
                }
            }
        });
    }

    public static redoPush(caPlayer: CAPlayer, structArr: Array<Structure>, overCallback: () => void) {
        StructureService.otherSave(caPlayer, structArr, (complex: Complex) => {
            const data = StructureService.getData(caPlayer.xuid);
            data.redoList.push(complex);
            Config.set(Config.STRUCTURES, `private.${caPlayer.xuid}`, data);
            overCallback();
        }, "redo").catch((e) => {
            logger.error("[StructureService.redoPush] snapshot failed: " + describeError(e));
        });
    }

    public static undoPop(caPlayer: CAPlayer, overCallback: () => void) {
        StructureService.pop(caPlayer, overCallback, "undo").catch((e) =>
            logger.error("[StructureService.undoPop] " + describeError(e))
        );
    }

    public static redoPop(caPlayer: CAPlayer, overCallback: () => void) {
        StructureService.pop(caPlayer, overCallback, "redo").catch((e) =>
            logger.error("[StructureService.redoPop] " + describeError(e))
        );
    }

    public static copy(
        caPlayer: CAPlayer,
        structArr: Array<Structure>,
        delLast: any,
        lastComplex: Complex,
        overCallback: (complex: Complex) => void
    ) {
        if (delLast && lastComplex && typeof lastComplex === "object") {
            Object.keys(lastComplex).forEach((sid) => {
                StructureService.delete(caPlayer, sid, lastComplex[sid]);
            });
        }
        StructureService.otherSave(caPlayer, structArr, overCallback, "copy").catch((e) =>
            logger.error("[StructureService.copy] " + describeError(e))
        );
    }

    public static async paste(
        caPlayer: CAPlayer,
        pos: Pos3,
        data: any,
        overCallback: () => void,
        mirror: "none" | "x" | "z" | "xz" = "none",
        degrees: string = "0_degrees",
        pivot: PivotMode = "inplace",
        writeAir: boolean = true
    ): Promise<void> {
        const complex = data?.copy ?? {};
        const keys = Object.keys(complex);
        if (keys.length === 0) throw new Error("nothing to paste");

        const box = clipboardBox(complex);
        const origin = box != null ? box.min : clipboardMin(complex);
        const totalSize = box != null ? box.size : null;
        let failed = 0;
        for (let i = 0; i < keys.length; i++) {
            const sid = keys[i];
            failed += await StructureService.load(
                caPlayer, complex[sid], sid, pos, i, keys.length,
                mirror, degrees, false, true, false, 100, "",
                () => { /* per-slice */ },
                origin,
                pivot,
                totalSize,
                writeAir
            );
        }
        if (failed > 0) {
            throw new Error("paste incomplete: " + failed + " slice(s) failed");
        }
        overCallback();
    }
}

/**
 * Run a command as the player, with the pre-2.0 `Players.cmd` semantics, but without
 * importing Players here (that would be a cycle: Players -> Activity -> ... -> here).
 */
function Play_versionSafeRun(caPlayer: CAPlayer, cmd: string): { success: boolean; output: string } | null {
    const player = online(caPlayer.xuid);
    if (player == null) return null;
    try {
        const full = `/execute at "${player.realName}" run ${cmd}`;
        return mc.runcmdEx(full) as { success: boolean; output: string };
    } catch (e) {
        logger.debug("[DBG][StructureService] runcmd failed: " + describeError(e));
        return null;
    }
}
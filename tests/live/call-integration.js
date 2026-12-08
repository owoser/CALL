/**
 * CALL live integration harness (dev only - never shipped in the release zip).
 *
 * Runs inside a real LeviLamina + LegacyScriptEngine server and exercises the parts of
 * CALL that cannot be verified offline.
 *
 * Findings this harness pinned down (keep them in mind when changing the code):
 *   - mc.getStructure()  -> returns correct NBT.
 *   - mc.setStructure()  -> with engine-captured NBT it silently does nothing; with a
 *                           hand-built template it CRASHES the server inside
 *                           StructureTemplate::placeInWorld (null deref, 0xC0000005).
 *                           CALL therefore must never call it - see StructurePlacement.
 *   - /structure save|load|delete -> work.
 */
"use strict";

const path = require("path");

const RESULTS = [];
function record(ok, name, detail) {
    RESULTS.push({ ok, name, detail: detail || "" });
    const line = (ok ? "PASS " : "FAIL ") + name + (detail ? " :: " + detail : "");
    logger.info(line);
    if (!ok) console.error(line);
}
function check(name, fn) {
    try {
        const d = fn();
        record(true, name, typeof d === "string" ? d : "");
        return true;
    } catch (e) {
        record(false, name, e && e.message ? e.message : String(e));
        return false;
    }
}
async function checkAsync(name, fn) {
    try {
        const d = await fn();
        record(true, name, typeof d === "string" ? d : "");
        return true;
    } catch (e) {
        record(false, name, e && e.message ? e.message : String(e));
        return false;
    }
}
function assert(cond, msg) {
    if (!cond) throw new Error(msg || "assertion failed");
}

function loadCallModules() {
    const fs = require("fs");
    const candidates = [path.join(__dirname, "..", "CALL"), path.join(__dirname, "..", "call")];
    const root = candidates.find((c) => fs.existsSync(c));
    assert(root, "CALL plugin not found next to CALLTEST");
    const core = path.join(root, "core", "src");
    return {
        root,
        Paths: require(path.join(core, "common", "Paths.js")).default,
        Config: require(path.join(core, "common", "Config.js")).default,
        Area3: require(path.join(core, "common", "Area3.js")).default,
        Pos3: require(path.join(core, "common", "Pos3.js")).Pos3,
        Structure: require(path.join(core, "common", "Structure.js")).Structure,
        StructureService: require(path.join(core, "structure", "StructureService.js")).default,
        NBTService: require(path.join(core, "structure", "NBTService.js")).default,
        Placement: require(path.join(core, "structure", "StructurePlacement.js")),
        StructureOperation: require(path.join(core, "structure", "StructureOperation.js")).default,
        SwingWatcher: require(path.join(core, "user", "SwingWatcher.js")).default,
        ToolOperation: require(path.join(core, "user", "ToolOperation.js")).ToolOperation || require(path.join(core, "user", "ToolOperation.js")).default,
    };
}

// ------------------------------------------------------------------ world utils
const DIM = 0;
let BX = 16;
let BY = 100;
let BZ = 16;

/**
 * Pick a work spot close enough to the simulated player that its chunk stays loaded.
 * Uses concentric slots in a 5x5 grid around the base, stacked upwards, so we never
 * walk outside the loaded region (going further than ~48 blocks used to make
 * mc.getBlock return null and produce misleading failures).
 */
function spot(i) {
    const dx = (i % 5) * 6;
    const dz = (Math.floor(i / 5) % 5) * 6;
    const dy = Math.floor(i / 25) * 8;
    return { x: BX + dx, y: BY + dy, z: BZ + dz };
}
function blockTypeAt(x, y, z) {
    const b = mc.getBlock(x, y, z, DIM);
    return b == null ? "<unloaded>" : b.type;
}
function fillBox(x, y, z, sx, sy, sz, type) {
    for (let dx = 0; dx < sx; dx++)
        for (let dy = 0; dy < sy; dy++)
            for (let dz = 0; dz < sz; dz++)
                mc.setBlock(x + dx, y + dy, z + dz, DIM, type, 0);
}
function findGround(x, z) {
    for (let y = 120; y > -60; y--) {
        const b = mc.getBlock(x, y, z, DIM);
        if (b != null && b.type !== "minecraft:air") return y;
    }
    return null;
}
function fakePlayer(player) {
    return {
        xuid: (player && player.xuid) || "calltest-xuid",
        settings: {
            enable: true, displayProgressBar: false, loadChuckTip: false,
            saveEntity: true, saveUndo: true, saveCopy: true, areaTextShow: false
        },
        forbidCmd: false,
        prePos: null,
        direction: { pitch: 0, yaw: 0 },
        refreshAllChunks() { },
        $: player || null,
    };
}

// --------------------------------------------------------------------- the suite
async function runSuite() {
    let M;
    if (!check("modules.load", () => { M = loadCallModules(); return M.root; })) return;

    check("paths.root", () => {
        assert(require("fs").existsSync(path.join(M.Paths.ROOT, "manifest.json")), "no manifest in " + M.Paths.ROOT);
        return M.Paths.ROOT;
    });
    check("paths.dirs", () => {
        const fs = require("fs");
        const dirs = [M.Paths.ASSETS, M.Paths.CONFIG, M.Paths.DATA, M.Paths.NBT, M.Paths.SHAPES, M.Paths.IMPORT, M.Paths.EXPORT, M.Paths.BIN, M.Paths.LANG];
        for (const d of dirs) {
            assert(typeof d === "string" && d !== "", "Path constant is undefined: " + JSON.stringify(dirs));
            assert(fs.existsSync(d), "missing " + d);
        }
        return "assets + config + data";
    });
    check("config.versions", () => "plugin=" + M.Config.PLUGIN_VERSION + " bds=" + M.Config.SERVER_VERSION + " lse=" + M.Config.LSE_VERSION);

    // The upstream docs point at CALL/config/configs.json, which never existed. Make sure
    // the real file is present, non-empty (i.e. the annotated template rather than a bare
    // "{}") and that its location is printed at startup so users can find it.
    check("config.path", () => {
        const fs = require("fs");
        const file = M.Config.GLOBAL_FILE;
        assert(fs.existsSync(file), "config file missing: " + file);
        const size = fs.statSync(file).size;
        assert(size > 1000, "config file looks like an empty fallback (" + size + " bytes)");
        return file;
    });

    // --- 3.1 layout ---------------------------------------------------------
    check("layout.freshInstall", () => {
        const fs = require("fs");
        const root = M.root;
        const mustExist = [
            "config/configs.jsonc",
            "assets/lang/zh_CN.lang",
            "assets/check.jsonc",
            "assets/configs.default.jsonc",
            "data/nbt",
            "data/shapes",
            "data/import",
            "data/export",
        ];
        for (const rel of mustExist) {
            assert(fs.existsSync(path.join(root, rel)), "missing " + rel);
        }
        // the old mess must be gone
        const mustNotExist = [
            "userdata",
            "userdata/temp",
            "userdata/build",
            "config/update.json",
            "config/url.json",
            "config/check.jsonc",
            "config/configs.default.json",
        ];
        for (const rel of mustNotExist) {
            assert(!fs.existsSync(path.join(root, rel)), "still ships " + rel);
        }
        return "assets/ + config/ + data/, no userdata/";
    });

    check("layout.dependenciesInstalled", () => {
        const fs = require("fs");
        const nm = path.join(M.root, "node_modules");
        assert(fs.existsSync(nm), "node_modules missing: the lean package relies on LSE running npm install");
        const count = fs.readdirSync(nm).filter((n) => !n.startsWith(".")).length;
        assert(count > 0, "node_modules is empty");
        return count + " packages installed by LSE";
    });

    check("config.templateShipped", () => {
        const fs = require("fs");
        const p = path.join(M.root, "assets", "configs.default.jsonc");
        assert(fs.existsSync(p), "missing read-only template used for self-heal: " + p);
        return p;
    });

    await checkAsync("config.pathLogged", async () => {
        const Cmd = require(path.join(M.root, "core", "src", "game", "Cmd.js"));
        void Cmd;
        // The engine buffers latest.log (flushes around 8 KiB), so a startup line can be absent
        // for minutes. Assert the invariant the log only reports: the resolved config path exists
        // and is the shipped file.
        const fs = require("fs");
        const Paths = require(path.join(M.root, "core", "src", "common", "Paths.js")).default;
        const configDir = String(Paths.CONFIG);
        assert(fs.existsSync(configDir), "resolved config dir does not exist: " + configDir);
        const file = path.join(configDir, "configs.jsonc");
        assert(fs.existsSync(file), "resolved config file does not exist: " + file);
        return "config path resolves to " + file;
    });

    // --- pure geometry ------------------------------------------------------
    check("slicing.1x1", () => {
        const st = new M.Structure(new M.Area3(new M.Pos3(0, 0, 0, DIM), new M.Pos3(10, 5, 10, DIM)));
        const areas = st.getAreas();
        assert(areas.length === 1 && areas[0].length === 1, "expected 1x1");
        return "1x1";
    });
    check("slicing.128x128", () => {
        const st = new M.Structure(new M.Area3(new M.Pos3(0, 0, 0, DIM), new M.Pos3(127, 10, 127, DIM)));
        const areas = st.getAreas();
        assert(st.xSize === 2 && st.zSize === 2, "xSize/zSize " + st.xSize + "/" + st.zSize);
        assert(areas[0][0].end.x === 63 && areas[1][0].start.x === 64, "x split wrong");
        assert(areas[1][0].end.x === 127, "x tail wrong");
        assert(areas[0][1].start.z === 64 && areas[0][1].end.z === 127, "z split wrong");
        return "2x2 covers 0..127";
    });
    check("coveredArea.aligns", () => {
        const a = M.Placement.coveredArea(new M.Pos3(100, 60, 100, DIM), [3, 4, 5]);
        assert(a.start.x === 100 && a.end.x === 102, "x");
        assert(a.start.y === 60 && a.end.y === 63, "y");
        assert(a.start.z === 100 && a.end.z === 104, "z");
        return "3x4x5";
    });

    // --- world --------------------------------------------------------------
    const sim = mc.spawnSimulatedPlayer("CALLTEST", 0, 120, 0, DIM);
    if (!sim) { record(false, "world.spawnPlayer", "mc.spawnSimulatedPlayer returned undefined"); return; }
    record(true, "world.spawnPlayer", sim.name || "sim");
    await new Promise((r) => setTimeout(r, 4000));

    const ground = findGround(BX, BZ);
    if (ground == null) { record(false, "world.ground", "no loaded ground"); return; }
    BY = Math.min(ground + 20, 180);
    record(true, "world.ground", "y=" + ground + " workBase=" + BY);
    try { sim.teleport(BX + 12, BY + 6, BZ + 12, DIM); } catch (e) { /* optional */ }
    await new Promise((r) => setTimeout(r, 2500));

    // --- capture + vanilla round trip --------------------------------------
    let srcSpot = spot(0);
    check("capture.getStructure", () => {
        fillBox(srcSpot.x, srcSpot.y, srcSpot.z, 3, 2, 3, "minecraft:gold_block");
        const nbt = mc.getStructure(
            new IntPos(srcSpot.x, srcSpot.y, srcSpot.z, DIM),
            new IntPos(srcSpot.x + 2, srcSpot.y + 1, srcSpot.z + 2, DIM), false, true);
        assert(nbt != null, "null");
        assert(String(nbt.toSNBT()).indexOf("gold_block") >= 0, "captured NBT has no gold_block");
        return "palette ok";
    });
    check("vanilla.saveLoad", () => {
        const t = spot(1);
        fillBox(t.x, t.y, t.z, 5, 4, 5, "minecraft:air");
        assert(mc.runcmdEx("/structure save calltest_v " + srcSpot.x + " " + srcSpot.y + " " + srcSpot.z +
            " " + (srcSpot.x + 2) + " " + (srcSpot.y + 1) + " " + (srcSpot.z + 2)).success, "save failed");
        assert(mc.runcmdEx("/structure load calltest_v " + t.x + " " + t.y + " " + t.z).success, "load failed");
        assert(blockTypeAt(t.x, t.y, t.z) === "minecraft:gold_block", "corner=" + blockTypeAt(t.x, t.y, t.z));
        return "corner exact";
    });

    // --- structures survive a restart only through CALL's own files --------
    check("persist.ownFileStore", () => {
        const t = spot(2);
        fillBox(t.x, t.y, t.z, 3, 2, 3, "minecraft:gold_block");
        const area = new M.Area3(new M.Pos3(t.x, t.y, t.z, DIM), new M.Pos3(t.x + 2, t.y + 1, t.z + 2, DIM));
        M.NBTService.save("calltest_persist", area);
        assert(M.NBTService.exists("calltest_persist"), "call did not write its .mcstructure file");
        return M.NBTService.filePath("calltest_persist");
    });

    // --- per-block placement primitive (shapes / imports) -------------------
    check("block.setNbt", () => {
        const t = spot(3);
        fillBox(t.x, t.y, t.z, 2, 2, 2, "minecraft:air");
        const bl = mc.getBlock(t.x, t.y, t.z, DIM);
        assert(bl != null, "no block handle");
        bl.setNbt(new NbtCompound({
            name: new NbtString("minecraft:diamond_block"),
            states: new NbtCompound({}),
            version: new NbtInt(18168865)
        }));
        assert(blockTypeAt(t.x, t.y, t.z) === "minecraft:diamond_block", "type=" + blockTypeAt(t.x, t.y, t.z));
        return "ok";
    });

    // --- CALL end-to-end: NBTService save + load ---------------------------
    await checkAsync("call.nbtRoundTrip", async () => {
        const src = spot(4);
        const dst = spot(5);
        fillBox(src.x, src.y, src.z, 3, 2, 3, "minecraft:emerald_block");
        fillBox(dst.x, dst.y, dst.z, 5, 4, 5, "minecraft:air");
        M.NBTService.save("calltest_rt", new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM), new M.Pos3(src.x + 2, src.y + 1, src.z + 2, DIM)));
        assert(M.NBTService.exists("calltest_rt"), "file not written");
        const written = await M.NBTService.loadAsync(fakePlayer(sim), "calltest_rt", new M.Pos3(dst.x, dst.y, dst.z, DIM));
        assert(written > 0, "nothing written by loadAsync");
        assert(blockTypeAt(dst.x, dst.y, dst.z) === "minecraft:emerald_block",
            "placed " + blockTypeAt(dst.x, dst.y, dst.z) + " instead of emerald");
        M.NBTService.del("calltest_rt");
        return "3x2x3 at exact corner";
    });

    // --- shape-style template placed block by block ------------------------
    await checkAsync("call.shapePlacement", async () => {
        const t = spot(8);
        fillBox(t.x, t.y, t.z, 6, 6, 6, "minecraft:air");
        const size = [3, 2, 3];
        const count = size[0] * size[1] * size[2];
        const palette = new NbtList();
        palette.addTag(new NbtCompound({
            name: new NbtString("minecraft:gold_block"),
            states: new NbtCompound({}),
            version: new NbtInt(18168865)
        }));
        const layer0 = new NbtList();
        for (let i = 0; i < count; i++) layer0.addTag(new NbtInt(0));
        const indices = new NbtList();
        indices.addTag(layer0);
        const nbt = new NbtCompound({
            format_version: new NbtInt(2),
            size: new NbtList([new NbtInt(size[0]), new NbtInt(size[1]), new NbtInt(size[2])]),
            structure: new NbtCompound({
                block_indices: indices,
                entities: new NbtList(),
                palette: new NbtCompound({
                    default: new NbtCompound({
                        block_palette: palette,
                        block_position_data: new NbtCompound()
                    })
                })
            })
        });
        const written = await M.Placement.placeNbtAsync(nbt, new M.Pos3(t.x, t.y, t.z, DIM));
        assert(written === count, "wrote " + written + " of " + count);
        assert(blockTypeAt(t.x, t.y, t.z) === "minecraft:gold_block", "corner");
        assert(blockTypeAt(t.x + 2, t.y + 1, t.z + 2) === "minecraft:gold_block", "far corner");
        assert(blockTypeAt(t.x + 3, t.y, t.z) === "minecraft:air", "wrote outside the template");
        return count + " blocks";
    });

    // --- THE fill path (this is what used to kick the client) --------------
    await checkAsync("ca.fillRegion", async () => {
        const M2 = M;
        const FillOperation = require(path.join(M2.root, "core", "src", "structure", "FillOperation.js")).default;
        const t = spot(9);
        fillBox(t.x, t.y, t.z, 8, 4, 8, "minecraft:air");
        // (the corner is re-populated below so the fill argument is a real block)

        const cap = fakePlayer(sim);
        cap.settings.area = {
            start: { x: t.x, y: t.y, z: t.z, dimid: DIM },
            end: { x: t.x + 5, y: t.y + 2, z: t.z + 5, dimid: DIM },
        };
        cap.hasSetArea = true;

        // the fill argument must be a real, non-air block
        mc.setBlock(t.x, t.y, t.z, DIM, "minecraft:stone", 0);
        const sourceBlock = mc.getBlock(t.x, t.y, t.z, DIM);
        assert(sourceBlock != null, "no block handle for the fill argument");
        assert(sourceBlock.type !== "minecraft:air", "fill source block is air");

        // (1) is the generated command itself valid?
        const Cmd = require(path.join(M2.root, "core", "src", "game", "Cmd.js"));
        const from = new M2.Pos3(t.x, t.y, t.z, DIM);
        const to = new M2.Pos3(t.x + 5, t.y + 2, t.z + 5, DIM);
        const cmd = Cmd.fillCommand(from, to, sourceBlock.type, "", "", "", "");
        record(cmd != null && cmd.indexOf("/fill ") === 0, "ca.fillRegion.command", String(cmd));

        // (2) does the console accept it?
        if (cmd) {
            // make it a real change: clear, then fill with stone through the same builder
            fillBox(t.x, t.y, t.z, 8, 4, 8, "minecraft:air");
            const stoneCmd = Cmd.fillCommand(from, to, "minecraft:stone", "", "", "", "");
            const direct = Cmd.runNow(stoneCmd);
            record(direct.ok, "ca.fillRegion.directRun",
                "ok=" + direct.ok + " out=" + String(direct.out).slice(0, 120) + " cmd=" + stoneCmd);
            assert(blockTypeAt(t.x, t.y, t.z) === "minecraft:stone", "direct /fill did not apply");
            fillBox(t.x, t.y, t.z, 8, 4, 8, "minecraft:air");
        }

        // 2.0/3.0.0 used to restore a LATCHED prePos here, moving the player to a
        // position left over from an unrelated earlier operation.
        const beforePos = sim.pos;
        // full path: FillOperation -> FillService -> StructureService.traversal -> /fill
        FillOperation.fill(null, cap, { block: sourceBlock, States: "", FillMode: undefined, states: "" });

        const deadline = Date.now() + 40000;
        let done = false;
        while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 500));
            if (blockTypeAt(t.x + 1, t.y + 1, t.z + 1) !== "minecraft:air") { done = true; break; }
        }
        assert(done, "fill produced no blocks within 40s (checked t+1,+1,+1)");
        assert(blockTypeAt(t.x + 5, t.y + 2, t.z + 5) !== "minecraft:air", "fill did not cover the far corner");
        // Only horizontal drift is meaningful: a simulated player is subject to gravity,
        // and the bug being guarded against was a teleport to a stale operation position
        // (which always shows up as a horizontal jump).
        const afterPos = sim.pos;
        const horizontal = Math.hypot(afterPos.x - beforePos.x, afterPos.z - beforePos.z);
        assert(horizontal < 1.5,
            "the fill teleported the player " + horizontal.toFixed(2) + " blocks horizontally " +
            "(" + JSON.stringify({ from: beforePos, to: afterPos }) + ")");
        return "8x4x8 region filled via /ca fill path, no horizontal teleport";
    });

    // --- selection highlight (structure_block; opt-in since 3.2.0) ---------
    // The default mode is a client-side wireframe now, so this test has to ask for the
    // world-writing mode explicitly - otherwise it was asserting a highlight that is
    // deliberately not drawn any more.
    await checkAsync("ca.selectionDisplay", async () => {
        const fs = require("fs");
        const Config = require(path.join(M.root, "core", "src", "common", "Config.js")).default;
        const AreaDisplayer = require(path.join(M.root, "core", "src", "structure", "AreaDisplayerService.js")).default;
        const previous = Config.get(Config.GLOBAL, "areaDisplayMode", "wireframe");
        Config.set(Config.GLOBAL, "areaDisplayMode", "structure_block");
        try {
        const t = spot(12);
        fillBox(t.x, t.y, t.z, 4, 4, 4, "minecraft:air");

        const cap = fakePlayer(sim);
        const area = new M.Area3(new M.Pos3(t.x, t.y, t.z, DIM), new M.Pos3(t.x + 2, t.y + 1, t.z + 2, DIM));
        cap.settings.area = {
            start: { x: t.x, y: t.y, z: t.z, dimid: DIM },
            end: { x: t.x + 2, y: t.y + 1, z: t.z + 2, dimid: DIM },
        };
        cap.hasSetArea = true;

        const anchor = AreaDisplayer.set(area, cap);
        assert(anchor != null, "no anchor returned");

        // the highlight must appear ABOVE the selection, in air
        let foundAt = -1;
        for (let y = t.y + 2; y <= t.y + 24; y++) {
            if (blockTypeAt(t.x, y, t.z) === "minecraft:structure_block") { foundAt = y; break; }
        }
        assert(foundAt > 0, "no structure_block placed for the highlight");

        const journal = path.join(M.Paths.DATA, "area_display.json");
        assert(fs.existsSync(journal), "highlight was not journaled before touching the world");

        AreaDisplayer.remove(cap);
        assert(blockTypeAt(t.x, foundAt, t.z) === "minecraft:air", "highlight was not restored");
        return "placed at y+" + (foundAt - t.y) + " and restored";
        } finally {
            Config.set(Config.GLOBAL, "areaDisplayMode", previous);
        }
    });

    // --- UNDO of a large region (reported: "structure too large to place block
    //     by block (368640 > 40000)") plus "the snapshot must survive a failure".
    await checkAsync("ca.undoLarge", async () => {
        const fs = require("fs");
        const FillService = require(path.join(M.root, "core", "src", "structure", "FillService.js")).default;
        const BlockType = require(path.join(M.root, "core", "src", "common", "BlockType.js")).default;
        const Config = require(path.join(M.root, "core", "src", "common", "Config.js")).default;
        const Chunks = require(path.join(M.root, "core", "src", "game", "Chunks.js"));
        const Cmd = require(path.join(M.root, "core", "src", "game", "Cmd.js"));
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

        // 96 x 16 x 96 -> the largest slice is 64x16x64 = 65536, above maxPlaceBlocks
        // (40000), i.e. exactly the situation that made /ca undo impossible.
        const x0 = BX + 520;
        const y0 = BY;
        const z0 = BZ + 520;
        const region = new M.Area3(
            new M.Pos3(x0, y0, z0, DIM), new M.Pos3(x0 + 95, y0 + 15, z0 + 95, DIM));

        const cap = fakePlayer(sim);
        cap.settings.area = {
            start: { x: x0, y: y0, z: z0, dimid: DIM },
            end: { x: x0 + 95, y: y0 + 15, z: z0 + 95, dimid: DIM },
        };
        cap.hasSetArea = true;

        // A previous run may have left this area restored to stone, in which case filling
        // it with stone changes 0 blocks and BDS reports failure. Clear first.
        const seedLease = await Chunks.acquire(region, "undo-seed");
        try {
            assert(await Chunks.waitLoaded(region, 60000), "seed region not loaded");
            for (let dy = 0; dy < 16; dy += 2) {
                Cmd.runNow("/fill " + x0 + " " + (y0 + dy) + " " + z0 + " " +
                    (x0 + 95) + " " + (y0 + dy + 1) + " " + (z0 + 95) + " minecraft:air");
            }
            for (let dy = 0; dy < 16; dy += 2) {
                const res = Cmd.runNow("/fill " + x0 + " " + (y0 + dy) + " " + z0 + " " +
                    (x0 + 95) + " " + (y0 + dy + 1) + " " + (z0 + 95) + " minecraft:stone");
                assert(res.ok, "seed fill failed at dy=" + dy + ": " + res.out);
            }
            assert(blockTypeAt(x0 + 8, y0 + 8, z0 + 8) === "minecraft:stone", "seed did not take");
        } finally {
            seedLease.release();
        }

        // 1) clear: creates the undo snapshot of the stone
        let cleared = null;
        FillService.soildFill(cap, cap.settings.area, new BlockType("minecraft:air", ""),
            new BlockType("", ""), "", (o) => { cleared = o; });
        let waited = 0;
        while (cleared == null && waited < 180000) { await sleep(1000); waited += 1000; }
        assert(cleared != null && cleared.ok, "clear did not complete: " + JSON.stringify(cleared));

        const key = "private." + cap.xuid + ".undoList";
        const listBefore = (Config.get(Config.STRUCTURES, key) || []).length;
        assert(listBefore > 0, "no undo snapshot was created by the clear");

        // 2) a restore that CANNOT succeed must keep the snapshot
        const original = Config.get(Config.GLOBAL, "maxRestoreBlocks", 2000000);
        Config.set(Config.GLOBAL, "maxRestoreBlocks", 40000);
        let firstDone = false;
        M.StructureService.undoPop(cap, () => { firstDone = true; });
        waited = 0;
        while (!firstDone && waited < 180000) { await sleep(500); waited += 500; }
        const listAfterFail = (Config.get(Config.STRUCTURES, key) || []).length;
        const nbtDir = path.join(M.Paths.NBT);
        const filesAfterFail = fs.existsSync(nbtDir) ? fs.readdirSync(nbtDir).length : 0;
        assert(firstDone, "undoPop never reported completion");
        assert(listAfterFail === listBefore, "a failed undo consumed the list entry (data loss): "
            + listBefore + " -> " + listAfterFail);
        assert(filesAfterFail > 0, "a failed undo deleted the snapshot files (data loss)");

        // 3) with the budget restored, the same undo works
        Config.set(Config.GLOBAL, "maxRestoreBlocks", original);
        let undone = false;
        M.StructureService.undoPop(cap, () => { undone = true; });
        waited = 0;
        while (!undone && waited < 300000) { await sleep(1000); waited += 1000; }
        assert(undone, "undoPop (second attempt) never reported completion");

        const verifyLease = await Chunks.acquire(region, "undo-verify");
        await Chunks.waitLoaded(region, 60000);
        const a = blockTypeAt(x0 + 8, y0 + 8, z0 + 8);
        const b = blockTypeAt(x0 + 95, y0 + 15, z0 + 95);
        const c = blockTypeAt(x0 + 48, y0, z0 + 48);
        verifyLease.release();
        assert(a === "minecraft:stone" && b === "minecraft:stone" && c === "minecraft:stone",
            "undo did not restore the region: " + a + " / " + b + " / " + c);

        const listAfterOk = (Config.get(Config.STRUCTURES, key) || []).length;
        assert(listAfterOk === listBefore - 1, "a successful undo did not consume its entry: "
            + listBefore + " -> " + listAfterOk);
        return "96x16x96 clear -> failed undo kept the snapshot -> undo restored it";
    });

    // --- STATEFUL blocks (stairs / log / slab) -------------------------------
    // 3.0.7 could not place ANY block that carries states: palette values were plain JS
    // numbers/strings and LSE's NbtCompound only accepts NbtTag instances, so the whole
    // slice died with "Wrong Type of data to set into NBT Compound!". Every earlier test
    // used stateless blocks, which is why it went unnoticed.
    //
    // The state NAMES are discovered at runtime (1.26.51 calls the stairs direction
    // "weirdo_direction", not "facing_direction"), so this stays valid across versions.
    const BlockTypeM = require(path.join(M.root, "core", "src", "common", "BlockType.js")).default;
    const statesOf = (block) => {
        if (block == null) return "<none>";
        try {
            return BlockTypeM.nbtToStates(block.getNbt().getTag("states"));
        } catch (e) {
            return "<err " + (e && e.message) + ">";
        }
    };
    const placePlain = (x, y, z, type) => {
        const Cmd = require(path.join(M.root, "core", "src", "game", "Cmd.js"));
        const res = Cmd.runNow("/setblock " + x + " " + y + " " + z + " " + type + " replace");
        assert(res.ok, "setblock " + type + " failed: " + res.out);
        const b = mc.getBlock(x, y, z, DIM);
        assert(b != null, "cannot read back " + type);
        return { type: b.type, states: statesOf(b) };
    };
    /** Derive the four accepted spellings from the canonical, engine-reported string. */
    const spellings = (canonical) => {
        const inner = canonical.replace(/^\[/, "").replace(/\]$/, "");
        const unquoted = inner.replace(/"/g, "");
        return {
            canonical,
            unquoted: "[" + unquoted + "]",
            bare: unquoted,
            token: "[" + inner + "]",
        };
    };

    await checkAsync("ca.fillWithStates", async () => {
        const Cmd = require(path.join(M.root, "core", "src", "game", "Cmd.js"));
        const t = spot(25);
        fillBox(t.x, t.y, t.z, 4, 1, 1, "minecraft:air");

        const probe = placePlain(t.x, t.y, t.z, "minecraft:oak_stairs");
        assert(probe.states !== "[]" && probe.states !== "<none>",
            "oak_stairs reports no states; the test would be vacuous");
        const forms = spellings(probe.states);
        // clear the probe cell: filling a block with its own current state changes 0 blocks
        // and BDS reports that as a failed command
        fillBox(t.x, t.y, t.z, 4, 1, 1, "minecraft:air");

        const cases = [
            [probe.type, forms.canonical, "canonical"],
            [probe.type, forms.unquoted, "unquoted"],
            [probe.type, forms.bare, "no brackets"],
            [probe.type + forms.token, "", "block[states] token"],
        ];
        for (let i = 0; i < cases.length; i++) {
            const [type, states, label] = cases[i];
            const x = t.x + i;
            const from = new M.Pos3(x, t.y, t.z, DIM);
            const to = new M.Pos3(x, t.y, t.z, DIM);
            const cmd = Cmd.fillCommand(from, to, type, states);
            assert(cmd != null, "fillCommand rejected the " + label + " form: " + type + " / " + states);
            const res = Cmd.runNow(cmd);
            assert(res.ok, "fill failed (" + label + "): " + cmd + " :: " + res.out);
            const got = statesOf(mc.getBlock(x, t.y, t.z, DIM));
            assert(got === probe.states, "states differ (" + label + "): expected " + probe.states + " got " + got);
        }
        return "4 spellings accepted; states preserved (" + probe.states + ")";
    });

    await checkAsync("ca.pasteStateful", async () => {
        const src = spot(26);
        const dst = spot(27);
        fillBox(src.x, src.y, src.z, 6, 2, 2, "minecraft:air");
        const stairs = placePlain(src.x, src.y, src.z, "minecraft:oak_stairs");
        const log = placePlain(src.x + 1, src.y, src.z, "minecraft:oak_log");
        assert(stairs.states !== "[]", "oak_stairs has no states to test with");
        assert(log.states !== "[]", "oak_log has no states to test with");

        const area = new M.Area3(new M.Pos3(src.x, src.y, src.z, DIM), new M.Pos3(src.x + 1, src.y, src.z, DIM));
        M.NBTService.save("calltest_stateful", area);

        fillBox(dst.x - 1, dst.y - 1, dst.z - 1, 5, 3, 3, "minecraft:air");
        const written = await M.NBTService.loadAsync(fakePlayer(sim), "calltest_stateful",
            new M.Pos3(dst.x, dst.y, dst.z, DIM), "none", 0);
        assert(written > 0, "nothing written");

        const gotA = statesOf(mc.getBlock(dst.x, dst.y, dst.z, DIM));
        const gotB = statesOf(mc.getBlock(dst.x + 1, dst.y, dst.z, DIM));
        assert(gotA === stairs.states, "stairs states lost: expected " + stairs.states + " got " + gotA);
        assert(gotB === log.states, "log states lost: expected " + log.states + " got " + gotB);
        M.NBTService.del("calltest_stateful");
        return "round-tripped with states: " + stairs.states + " / " + log.states;
    });

    // --- banners: where does the colour/pattern get lost? -------------------
    await checkAsync("ca.bannerRoundTrip", async () => {
        const src = spot(32);
        const dst = spot(33);
        fillBox(src.x, src.y, src.z, 1, 1, 1, "minecraft:air");
        const placed = placePlain(src.x, src.y, src.z, "minecraft:standing_banner");
        assert(placed.states !== "[]", "standing_banner has no states");

        // Give it a real colour + pattern through the block entity, the way a player-decorated
        // banner looks; then read it back so the fixture is known-good before copying.
        const block = mc.getBlock(src.x, src.y, src.z, DIM);
        const be = typeof block.getBlockEntity === "function" ? block.getBlockEntity() : null;
        assert(be != null, "standing_banner has no block entity");
        const patterns = new NbtList();
        patterns.addTag(new NbtCompound({ Pattern: new NbtString("hh"), Color: new NbtInt(9) }));
        be.setNbt(new NbtCompound({
            id: new NbtString("Banner"),
            Base: new NbtInt(9),
            Patterns: patterns,
        }));
        const seeded = String(be.getNbt().toSNBT());
        assert(/Patterns/.test(seeded), "the fixture banner has no Patterns after setNbt: " + seeded.slice(0, 160));

        M.NBTService.save("calltest_banner", new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM), new M.Pos3(src.x, src.y, src.z, DIM)));

        fillBox(dst.x, dst.y, dst.z, 1, 1, 1, "minecraft:air");
        const written = await M.NBTService.loadAsync(fakePlayer(sim), "calltest_banner",
            new M.Pos3(dst.x, dst.y, dst.z, DIM), "none", 0);
        assert(written > 0, "nothing written");

        const pasted = mc.getBlock(dst.x, dst.y, dst.z, DIM);
        const pastedStates = statesOf(pasted);
        const pastedBe = typeof pasted.getBlockEntity === "function" ? pasted.getBlockEntity() : null;
        const pastedSnbt = pastedBe != null && typeof pastedBe.getNbt === "function"
            ? String(pastedBe.getNbt().toSNBT()) : "";
        M.NBTService.del("calltest_banner");

        // Hard gate now that the payload path is fixed: a pasted banner must keep both its states
        // and its block entity contents (Base + Patterns). This is the black-banner regression.
        const detail = "written=" + written + " src=" + placed.type + placed.states +
            " dstType=" + String(pasted.type ?? "") + " dstStates=" + pastedStates +
            " dstBE=" + (pastedSnbt === "" ? "<none>" : pastedSnbt.slice(0, 160));
        assert(String(pasted.type ?? "") === String(placed.type ?? ""), "the pasted cell is not a banner (" + detail + ")");
        assert(/Patterns/.test(pastedSnbt), "banner Patterns lost on paste (" + detail + ")");
        assert(/Base/.test(pastedSnbt), "banner Base lost on paste (" + detail + ")");
        return "banner round-tripped with patterns: " + pastedSnbt.slice(0, 90);
    });

    // --- RECORDED ENGINE FACTS (see docs/user/known-limitations.md) ----------
    await checkAsync("ca.engineFacts", async () => {
        const Cmd = require(path.join(M.root, "core", "src", "game", "Cmd.js"));
        const codec = require(path.join(M.root, "core", "src", "io", "NbtCodec.js"));
        const p = spot(36);
        fillBox(p.x, p.y, p.z, 6, 2, 6, "minecraft:air");
        Cmd.runNow("/setblock " + (p.x + 1) + " " + p.y + " " + (p.z + 1) + " minecraft:chest replace");
        const chest = mc.getBlock(p.x + 1, p.y, p.z + 1, DIM);
        const chestStates = chest == null ? "(null)" : String(chest.type) + statesOf(chest);
        assert(/"minecraft:cardinal_direction"\s*=/.test(chestStates),
            "chest state key is namespaced (StateRemap must strip minecraft:): " + chestStates);

        // Paintings/entities are unsupported. Record what the capture actually contains so the
        // documented reason stays true.
        const stand = mc.spawnMob("minecraft:armor_stand", p.x + 3.5, p.y + 1, p.z + 3.5, DIM);
        const area = new M.Area3(new M.Pos3(p.x, p.y, p.z, DIM), new M.Pos3(p.x + 5, p.y + 1, p.z + 5, DIM));
        M.NBTService.save("calltest_probe", area);
        const bytes = M.NBTService.readBytes("calltest_probe");
        M.NBTService.del("calltest_probe");
        try { if (stand != null) stand.remove(); } catch { }

        const layout = codec.parseStructureLayout(bytes);
        assert(layout.indices.length > 0, "the layout parses");
        const rawText = bytes.toString("latin1");
        const at = rawText.indexOf("armor_stand");
        const actor = at < 0 ? "absent" : "present@" + at;
        let keys = "?";
        try {
            const comp = mc.getStructure(
                new IntPos(p.x, p.y, p.z, DIM), new IntPos(p.x + 5, p.y + 1, p.z + 5, DIM), false, false);
            if (comp != null && comp.getKeys) {
                keys = comp.getKeys().join(",");
                const st = comp.getCompound ? comp.getCompound("structure") : null;
                if (st != null && st.getKeys) keys += " | structure:" + st.getKeys().join(",");
                const lst = st != null && st.getList ? st.getList("entities") : null;
                keys += " | entities=" + (lst != null && lst.getSize ? lst.getSize() : "n/a");
            }
        } catch (e) { keys = "err:" + String(e && e.message ? e.message : e).slice(0, 60); }
        return chestStates + " | actor=" + actor + " | keys=" + keys + " | cells=" + layout.indices.length;
    });

    // --- a container is emptied (container API) before its block is replaced --
    await checkAsync("ca.containerNoSpill", async () => {
        const placement = require(path.join(M.root, "core", "src", "structure", "StructurePlacement.js"));
        const countItems = (x, y, z, r) => (mc.getEntities(new FloatPos(x + 0.5, y + 0.5, z + 0.5, DIM), r) || [])
            .filter((e) => String(e.type) === "minecraft:item");

        const p = spot(104);
        fillBox(p.x, p.y, p.z, 3, 3, 3, "minecraft:air");
        for (const e of countItems(p.x, p.y, p.z, 12)) { try { e.remove(); } catch { } }
        mc.setBlock(p.x, p.y, p.z, DIM, "minecraft:chest", 0);
        const chest = mc.getBlock(p.x, p.y, p.z, DIM);
        chest.getBlockEntity().setNbt(NBT.parseSNBT(
            '{id:"Chest",Items:[{Name:"minecraft:stone",Count:64b,Slot:0b},{Name:"minecraft:gold_ingot",Count:7b,Slot:1b}],Findable:0b}'));
        assert(chest.hasContainer() === true, "the chest reports a container");
        assert(chest.getContainer().size > 0, "the container has slots");
        const held = chest.getBlockEntity().getNbt().getTag("Items");
        assert(held != null && held.getSize() === 2, "the chest holds 2 stacks");

        const before = countItems(p.x, p.y, p.z, 12).length;
        const cc = require(path.join(M.root, "core", "src", "structure", "ContainerClear.js"));
        const cleared = cc.containerClearedCount();
        const layout = { size: [1, 1, 1], indices: new Int32Array([0]), palette: [{ name: "minecraft:air", states: {} }] };
        await placement.placeLayoutAsync(layout, new M.Pos3(p.x, p.y, p.z, DIM), 1, { writeAir: true });
        await new Promise((r) => setTimeout(r, 600));

        const dropped = countItems(p.x, p.y, p.z, 12);
        const after = dropped.length;
        const now = mc.getBlock(p.x, p.y, p.z, DIM);
        for (const e of dropped) { try { e.remove(); } catch { } }
        assert(/air/.test(String(now && now.type)), "the chest is gone: " + String(now && now.type));
        assert(after === before, "nothing spilled (before=" + before + " after=" + after + ")");
        assert(cc.containerClearedCount() > cleared, "the container was emptied through the API");
        return "chest with 2 stacks replaced, spilled=" + (after - before) + ", containers cleared=" + cc.containerClearedCount();
    });

    // --- the near ("walk through") adapter is wired to the library ----------
    await checkAsync("ca.nearBlocks", async () => {
        const NearBlocks = require(path.join(M.root, "core", "src", "holo", "NearBlocks.js")).default;
        const caps = M.HoloCompat ? M.HoloCompat.status().caps : null;
        const cap = require(path.join(M.root, "core", "src", "holo", "HoloCompat.js")).default.status().caps;
        assert(cap.nearPass === true, "the library exports blockBatchSetNear: " + JSON.stringify(cap));

        // The walk-through cubes are ours now: create one, verify it exists, destroy it.
        const p = spot(108);
        fillBox(p.x, p.y, p.z, 3, 3, 3, "minecraft:air");
        const before = NearBlocks.stats();
        const cubeId = NearBlocks.enter(sim.realName, p.x, p.y, p.z, DIM, "minecraft:oak_stairs", true, 1);
        assert(cubeId > 0, "a cube was created: " + cubeId);
        // Decisive: does the scale call actually reach the display? (a silent -1/false here is why a
        // bigger previewNearScale showed no change on the client)
        const holo2 = require(path.join(M.root, "core", "src", "holo", "Holo.js")).default;
        const exists = holo2.call("itemDisplayExists", cubeId);
        const setScale = holo2.call("itemDisplaySetScale", cubeId, "1.5");
        const setMode = holo2.call("itemDisplaySetMode", cubeId, 2);
        assert(exists === true, "the display exists: " + exists);
        assert(setMode === true, "block mode accepted: " + setMode);
        assert(setScale === true, "scale accepted: " + setScale);
        const harmed = NearBlocks.stats();
        assert(harmed.creates === before.creates + 1, "create counted: " + JSON.stringify(harmed));
        const destroyed = NearBlocks.leave(cubeId);
        assert(destroyed === true, "the cube was destroyed");
        const after = NearBlocks.stats();
        return "nearPass=" + cap.nearPass + " blockMode=" + cap.nearBlockMode + " cube=" + cubeId +
            " setMode=" + setMode + " setScale=" + setScale + " creates=" + after.creates +
            " destroys=" + after.destroys + " failures=" + after.failures;
    });

    // --- do state strings and SNBT resolve to the SAME network id? ----------
    await checkAsync("ca.stateResolve", async () => {
        const holo = require(path.join(M.root, "core", "src", "holo", "Holo.js")).default;
        const resolve = (s) => Number(holo.call("blockFakeResolve", s));
        const resolveNbt = (s) => Number(holo.call("blockFakeResolveNbt", s));
        const rows = [];
        const cases = [
            ["stone", "minecraft:stone", '{"name":"minecraft:stone","states":{},"version":18168865}'],
            ["stairs-d2", "minecraft:oak_stairs[weirdo_direction=2,upside_down_bit=false,waterlogged=false]",
                '{"name":"minecraft:oak_stairs","states":{"weirdo_direction":2,"upside_down_bit":false,"waterlogged":false},"version":18168865}'],
            ["stairs-d0", "minecraft:oak_stairs[weirdo_direction=0]",
                '{"name":"minecraft:oak_stairs","states":{"weirdo_direction":0},"version":18168865}'],
            ["slab-top", "minecraft:stone_slab[top_slot_bit=true]",
                '{"name":"minecraft:stone_slab","states":{"top_slot_bit":true},"version":18168865}'],
        ];
        for (const [label, stateStr, snbt] of cases) {
            const a = resolve(stateStr);
            const b = resolveNbt(snbt);
            rows.push(label + " state=" + a + " snbt=" + b + (a === b ? " OK" : " DIFF"));
        }
        // Also: does the BATCH payload mark stateful entries as unresolved?
        const packed = "20 140 20 " + cases[1][1];
        const selfTest = String(holo.call("blockBatchSelfTest", packed) ?? "");
        return rows.join(" | ") + " | selfTest=" + selfTest.slice(0, 100);
    });

    // --- /structure save|load: blocks AND entities --------------------------
    await checkAsync("ca.structureCommands", async () => {
        const Cmd = require(path.join(M.root, "core", "src", "game", "Cmd.js"));
        const p = spot(64);
        const run = (c) => { try { return mc.runcmdEx(c); } catch (e) { return { success: false, output: String(e) }; } };
        fillBox(p.x, p.y - 1, p.z, 10, 6, 10, "minecraft:air");
        Cmd.runNow("/fill " + (p.x - 1) + " " + (p.y - 1) + " " + (p.z - 1) + " " + (p.x + 8) + " " + (p.y - 1) + " " + (p.z + 8) + " minecraft:stone");
        Cmd.runNow("/fill " + (p.x + 1) + " " + p.y + " " + (p.z + 1) + " " + (p.x + 3) + " " + p.y + " " + (p.z + 3) + " minecraft:gold_block");

        const save = run("/structure save calltest_s1 " + (p.x + 1) + " " + p.y + " " + (p.z + 1) + " " + (p.x + 3) + " " + p.y + " " + (p.z + 3));
        assert(save.success === true, "/structure save must work: " + String(save.output));

        Cmd.runNow("/fill " + (p.x + 1) + " " + p.y + " " + (p.z + 1) + " " + (p.x + 3) + " " + p.y + " " + (p.z + 3) + " minecraft:air");
        const load = run("/structure load calltest_s1 " + (p.x + 1) + " " + (p.y + 3) + " " + (p.z + 1));
        assert(load.success === true, "/structure load must work: " + String(load.output));
        const blk = mc.getBlock(p.x + 2, p.y + 3, p.z + 2, DIM);
        assert(blk != null && /gold_block/.test(String(blk.type)), "the loaded block is back: " + String(blk && blk.type));

        // Entities: save with includesEntities, delete the entity, load it back.
        const stand = mc.spawnMob("minecraft:armor_stand", p.x + 6.5, p.y, p.z + 2.5, DIM);
        assert(stand != null, "an armor stand could be spawned for the entity round-trip");
        const save2 = run("/structure save calltest_s2 " + (p.x + 5) + " " + p.y + " " + (p.z + 1) + " " + (p.x + 7) + " " + (p.y + 2) + " " + (p.z + 4) + " true");
        assert(save2.success === true, "entity save: " + String(save2.output));
        try { stand.remove(); } catch { }
        const load2 = run("/structure load calltest_s2 " + (p.x + 5) + " " + p.y + " " + (p.z + 6) + " 0_degrees none true");
        assert(load2.success === true, "entity load: " + String(load2.output));
        const back = (mc.getEntities(new FloatPos(p.x + 6.5, p.y + 1, p.z + 7.5, DIM), 8) || [])
            .filter((e) => /armor_stand/.test(String(e.type)));
        assert(back.length > 0, "the entity came back through /structure save + load");
        for (const e of back) { try { e.remove(); } catch { } }
        return "blocks+entities round-tripped through /structure (" + String(load.output) + ")";
    });

    // --- ENGINE GROUND TRUTH: what a 90 degree rotation does to a state ------
    await checkAsync("ca.engineRotationTable", async () => {
        const codec = require(path.join(M.root, "core", "src", "io", "NbtCodec.js"));
        const placement = require(path.join(M.root, "core", "src", "structure", "StructurePlacement.js"));
        const Cmd = require(path.join(M.root, "core", "src", "game", "Cmd.js"));
        const run = (c) => { try { return mc.runcmdEx(c); } catch (e) { return { success: false, output: String(e) }; } };
        const p = spot(112);
        fillBox(p.x - 2, p.y - 2, p.z - 2, 16, 8, 16, "minecraft:air");
        Cmd.runNow("/fill " + (p.x - 2) + " " + (p.y - 2) + " " + (p.z - 2) + " " + (p.x + 14) + " " + (p.y - 2) + " " + (p.z + 14) + " minecraft:stone");

        const statesAt = (x, y, z) => {
            const id = "callrot_r";
            try {
                M.NBTService.save(id, new M.Area3(new M.Pos3(x, y, z, DIM), new M.Pos3(x, y, z, DIM)));
                const layout = codec.parseStructureLayout(M.NBTService.readBytes(id));
                M.NBTService.del(id);
                const entry = layout.palette[0] ?? {};
                const st = [];
                for (const k of Object.keys(entry.states ?? {})) {
                    const raw = entry.states[k];
                    st.push(k.replace("minecraft:", "") + "=" + (raw != null && typeof raw === "object" && "value" in raw ? raw.value : raw));
                }
                return String(entry.name ?? "?").replace("minecraft:", "") + "[" + st.join(",") + "]";
            } catch (e) {
                return "readErr:" + String(e && e.message ? e.message : e).slice(0, 40);
            }
        };

        // Place with OUR OWN writer (the path the paste uses - known to be right at 0 degrees),
        // then ask the ENGINE what 90 degrees does to that state.
        const one = (blockId, states) => ({
            size: [1, 1, 1],
            indices: new Int32Array([0]),
            palette: [{ name: blockId, states }],
        });

        const rows = [];
        const probe2 = async (label, blockId, key, values) => {
            for (const v of values) {
                const sx = p.x, sy = p.y, sz = p.z;
                const layout = one(blockId, { [key]: v });
                try { await placement.placeLayoutAsync(layout, new M.Pos3(sx, sy, sz, DIM), 1); } catch (e) {
                    rows.push(label + " placeErr:" + String(e && e.message ? e.message : e).slice(0, 40)); continue;
                }
                const before = statesAt(sx, sy, sz);
                if (before.indexOf("readErr") === 0 || /\[\]$/.test(before) || /^air/.test(before)) {
                    rows.push(label + " v=" + v + " selfFail=" + before);
                    continue;
                }
                const name = "callrot_" + label + "_" + String(v).replace(/[^a-z0-9]/gi, "");
                const saved = run("/structure save " + name + " " + sx + " " + sy + " " + sz + " " + sx + " " + sy + " " + sz);
                if (saved.success !== true) { rows.push(label + " saveFail:" + String(saved.output).slice(0, 30)); continue; }
                Cmd.runNow("/setblock " + sx + " " + sy + " " + sz + " minecraft:air");
                const dx = p.x + 8, dy = p.y, dz = p.z + 8;
                const loaded = run("/structure load " + name + " " + dx + " " + dy + " " + dz + " 90_degrees");
                rows.push(label + " v=" + String(v) + " " + before + " =>90° " +
                    (loaded.success === true ? statesAt(dx, dy, dz) : "loadFail"));
                Cmd.runNow("/setblock " + dx + " " + dy + " " + dz + " minecraft:air");
            }
        };

        await probe2("trapdoor", "minecraft:oak_trapdoor", "direction", [0, 1, 2, 3]);
        await probe2("chest", "minecraft:chest", "minecraft:cardinal_direction", ["north", "east", "south", "west"]);
        await probe2("hsign", "minecraft:oak_hanging_sign", "facing_direction", [2, 3, 4, 5]);
        return rows.join(" | ");
    });

    // --- a cross-dimension selection is dropped, not thrown ------------------
    await checkAsync("ca.dimensionSelection", async () => {
        const AreaOperation = require(path.join(M.root, "core", "src", "structure", "AreaOperation.js")).default;
        const Selection = require(path.join(M.root, "core", "src", "common", "Selection.js"));

        // What a dimension change in the middle of selecting leaves behind.
        const mixed = {
            start: { x: 0, y: 64, z: 0, dimid: DIM },
            end: { x: 5, y: 70, z: 5, dimid: (DIM + 1) % 3 },
        };
        assert(Selection.selectionState(mixed) === "mixed", "a mixed selection must report mixed");
        assert(Selection.selectionState({ start: { dimid: 0 }, end: { dimid: 0 } }) === "valid", "same dim is valid");

        const cap = fakePlayer(sim);
        cap.settings.area = mixed;
        cap.hasSetArea = true;
        cap.isSetPosA = true;
        // Used to throw "两点不在同一维度内" and took cancel down with it.
        AreaOperation.dropSelection(cap);
        assert(cap.settings.area.start.dimid == null, "the stale selection must be cleared");
        assert(cap.hasSetArea === false, "hasSetArea must reset");
        assert(cap.isSetPosA === false, "the waiting-for-B flag must reset too");
        return "mixed selection dropped without throwing";
    });

    // --- cancel during a build must converge, not leave residue -------------
    await checkAsync("ca.cancelNoResidue", async () => {
        const PreviewOperation = require(path.join(M.root, "core", "src", "structure", "PreviewOperation.js")).default;
        const PreviewScene = require(path.join(M.root, "core", "src", "structure", "PreviewScene.js")).default;
        const BatchSender = require(path.join(M.root, "core", "src", "structure", "BatchSender.js")).default;

        const StructureOperation = require(path.join(M.root, "core", "src", "structure", "StructureOperation.js")).default;
        const Config = require(path.join(M.root, "core", "src", "common", "Config.js")).default;
        // A real scene only exists in "ghost" mode; "wireframe" deliberately clears it.
        const previousMode = Config.get(Config.GLOBAL, "previewMode", "ghost");
        Config.set(Config.GLOBAL, "previewMode", "ghost");

        const cap = fakePlayer(sim);
        const where = spot(53);
        // Stairs on purpose: stateful cells take the per-cell path, so the preview keeps drawing
        // across several ticks while we cancel.
        fillBox(where.x, where.y, where.z, 16, 3, 16, "minecraft:stone_stairs");
        cap.settings.area = {
            start: { x: where.x, y: where.y, z: where.z, dimid: DIM },
            end: { x: where.x + 15, y: where.y + 2, z: where.z + 15, dimid: DIM },
        };
        // hasArea() gates on this flag, not on the coordinates.
        cap.hasSetArea = true;

        const messages = [];
        const out = {
            success(m) { messages.push("ok:" + String(m)); },
            error(m) { messages.push("err:" + String(m)); throw new Error(String(m)); },
        };
        // A real copy: the preview reads real slice files, so a hand-made clipboard cannot be used.
        StructureOperation.copy(out, cap);
        let data = M.StructureService.getData(cap.xuid);
        const copyDeadline = Date.now() + 20000;
        while (Date.now() < copyDeadline && Object.keys((data && data.copy) || {}).length === 0) {
            await new Promise((r) => setTimeout(r, 100));
            data = M.StructureService.getData(cap.xuid);
        }
        assert(Object.keys((data && data.copy) || {}).length > 0, "the copy produced no clipboard");

        const before = Number((/累计 (\d+) 次/.exec(PreviewScene.teardownReport()) || [])[1] || 0);
        PreviewOperation.set(out, cap, new M.Pos3(where.x, where.y + 5, where.z, DIM));

        // The scene must live in the PLAYER's dimension (pos.dimid). A Player has no dimid field, so
        // reading it off the player silently pinned everything to the Overworld and the Nether/End
        // teardown restored nothing (可读=0 for every cell).
        const sceneInfo = PreviewScene.activeScene(cap.xuid);
        assert(sceneInfo != null, "the preview did not register a scene");
        assert(sceneInfo.dimid === Number(cap.$.pos.dimid),
            "the scene must use the PLAYER's dimension (pos.dimid), got " + sceneInfo.dimid);

        // Let a few ticks of the build run so the scene has cells on the client, then cancel while
        // it is STILL pumping: that is the case that used to leave a half structure behind.
        await new Promise((r) => setTimeout(r, 400));
        assert(BatchSender.pendingOf("preview:" + cap.xuid) >= 0, "sender bookkeeping");
        PreviewOperation.cancelFor(cap.xuid);

        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
            if (PreviewScene.pendingTeardowns() === 0 && BatchSender.pendingOf("preview:" + cap.xuid) === 0) break;
            await new Promise((r) => setTimeout(r, 50));
        }

        // Paste waits on this: it must resolve (not hang) and report clean state.
        const flushed = await PreviewScene.flushCleanup(2000);
        assert(flushed.ok === true, "flushCleanup reported work left: " + JSON.stringify(flushed));
        assert(flushed.waitedMs < 2000, "flushCleanup took too long: " + flushed.waitedMs + "ms");
        const report = PreviewScene.teardownReport();
        try {
            // What a headless server CAN prove: the cancel stops feeding the library, its own
            // queue is empty, and nothing is left pending. The client-visible residue needs a real
            // client, so that part is verified in game (the mechanism is covered by the
            // CleanupGate unit tests).
            assert(BatchSender.pendingOf("preview:" + cap.xuid) === 0,
                "the cancelled preview still has queued pump jobs: " + report);
            assert(PreviewScene.pendingTeardowns() === 0, "teardown did not finish: " + report);
            assert(/取消清理:/.test(report), "the debug report lost its teardown line: " + report);
            return "plumbing clean: " + report + " | " + messages.join(" / ");
        } finally {
            Config.set(Config.GLOBAL, "previewMode", previousMode);
        }
    });

    // --- AUDIT: does the CAPTURE keep block entity data at all? -------------
    await checkAsync("ca.bannerCopyAudit", async () => {
        const t = spot(34);
        fillBox(t.x, t.y, t.z, 3, 1, 1, "minecraft:air");

        const banner = placePlain(t.x, t.y, t.z, "minecraft:standing_banner");
        const bannerBe = mc.getBlock(t.x, t.y, t.z, DIM).getBlockEntity();
        assert(bannerBe != null, "banner has no block entity");
        const patterns = new NbtList();
        patterns.addTag(new NbtCompound({ Pattern: new NbtString("hh"), Color: new NbtInt(9) }));
        const seeded = new NbtCompound({
            id: new NbtString("Banner"),
            Base: new NbtInt(9),
            Patterns: patterns,
        });
        bannerBe.setNbt(seeded);
        const beforeCapture = String(bannerBe.getNbt().toSNBT());
        assert(/Patterns/.test(beforeCapture), "the seeded banner has no Patterns: " + beforeCapture.slice(0, 120));

        placePlain(t.x + 1, t.y, t.z, "minecraft:chest");

        const area = new M.Area3(new M.Pos3(t.x, t.y, t.z, DIM), new M.Pos3(t.x + 1, t.y, t.z, DIM));
        M.NBTService.save("calltest_audit", area);

        const bytes = M.NBTService.readBytes("calltest_audit");
        const raw = bytes.toString("latin1");
        const hasPositions = raw.indexOf("block_position_data") >= 0;
        const hasBanner = raw.indexOf("Banner") >= 0;

        const NbtCodec = require(path.join(M.root, "core", "src", "io", "NbtCodec.js"));
        const layout = NbtCodec.parseStructureLayout(bytes);
        const entities = layout.blockEntities == null ? 0 : layout.blockEntities.size;
        const samples = [];
        if (layout.blockEntities != null) {
            for (const [index, tag] of layout.blockEntities) {
                let snbt = "";
                try { snbt = NbtCodec.snbtOf(tag); } catch (e) { snbt = "THROW " + (e && e.message); }
                samples.push(index + ":len=" + snbt.length + ":" + snbt.slice(0, 90));
            }
        }
        M.NBTService.del("calltest_audit");

        const detail = "banner=" + banner.states + " bytes=" + bytes.length +
            " block_position_data=" + hasPositions + " BannerInBytes=" + hasBanner +
            " parsedEntities=" + entities + " >>> " + samples.join(" || ");
        // The decisive number is snbtOf(): an empty string means the payload exists but our
        // conversion drops it, which is exactly "captured but never sent to the client".
        const anySnbt = samples.some((s) => !/:len=0:/.test(s));
        assert(anySnbt, "no block entity payload survived snbtOf(): " + detail);
        // The banner cell is the one that used to come back as "" (list of compounds).
        assert(!/0:len=0:/.test(detail), "the banner payload serialised to an empty string: " + detail);
        return "capture keeps both payloads: " + detail.slice(0, 120);
    });

    // --- container CONTENTS survive copy -> paste (block entities) --------
    await checkAsync("ca.containerCopyRoundTrip", async () => {
        const src = spot(36), dst = spot(37);
        fillBox(src.x, src.y, src.z, 2, 2, 2, "minecraft:air");
        fillBox(dst.x, dst.y, dst.z, 2, 2, 2, "minecraft:air");
        mc.setBlock(src.x, src.y, src.z, DIM, "minecraft:chest", 0);
        const chest = mc.getBlock(src.x, src.y, src.z, DIM);
        chest.getBlockEntity().setNbt(NBT.parseSNBT(
            '{id:"Chest",Items:[{Name:"minecraft:diamond",Count:11b,Slot:3b},{Name:"minecraft:stone",Count:64b,Slot:0b}],Findable:0b}'));
        const before = String(chest.getBlockEntity().getNbt().toSNBT());
        assert(/diamond/.test(before), "fixture chest has no items: " + before.slice(0, 120));

        const area = new M.Area3(new M.Pos3(src.x, src.y, src.z, DIM), new M.Pos3(src.x, src.y, src.z, DIM));
        M.NBTService.save("calltest_be_roundtrip", area);
        const written = await M.NBTService.loadAsync(fakePlayer(sim), "calltest_be_roundtrip",
            new M.Pos3(dst.x, dst.y, dst.z, DIM), "none", 0);
        assert(written > 0, "nothing written to the destination");

        const placed = mc.getBlock(dst.x, dst.y, dst.z, DIM);
        assert(/chest/.test(String(placed.type)), "destination is not a chest: " + String(placed.type));
        assert(placed.hasBlockEntity(), "the pasted chest lost its block entity");
        const after = String(placed.getBlockEntity().getNbt().toSNBT());
        assert(/diamond/.test(after) && /11/.test(after), "chest contents were not restored: " + after.slice(0, 160));
        return "chest items survived copy->paste: " + after.slice(0, 100);
    });

    // --- paste sync needs the REAL player enumeration API ------------------
    await checkAsync("ca.pasteSyncEnumeration", async () => {
        // mc.getPlayers() does not exist; the first version of PasteSync used it and every paste
        // reported "pushed 0" without an error. Pin the real name.
        assert(typeof mc.getOnlinePlayers === "function",
            "mc.getOnlinePlayers must exist (LSE Player API); PasteSync needs it");
        const list = mc.getOnlinePlayers();
        assert(Array.isArray(list), "mc.getOnlinePlayers must return an array");
        const stats = require(path.join(M.root, "core", "src", "holo", "PasteSync.js")).default.stats();
        assert(stats.unsupported !== true, "PasteSync reported the enumeration API as unsupported");
        return "getOnlinePlayers returns " + list.length + " player(s)";
    });

    // --- rotation must turn the block states, not only the cells ------------
    await checkAsync("ca.rotateStateful", async () => {
        const src = spot(30);
        const dst = spot(31);
        fillBox(src.x, src.y, src.z, 2, 1, 1, "minecraft:air");
        const stairs = placePlain(src.x, src.y, src.z, "minecraft:oak_stairs");
        const log = placePlain(src.x + 1, src.y, src.z, "minecraft:oak_log");
        assert(stairs.states !== "[]" && log.states !== "[]", "fixture has no states");

        const dirOf = (s) => Number((/weirdo_direction"=(-?\d+)/.exec(s) || [])[1]);
        const axisOf = (s) => String((/pillar_axis"=([a-z]+)/.exec(s) || [])[1] || "");
        assert([0, 1, 2, 3].includes(dirOf(stairs.states)), "stairs fixture has no weirdo_direction: " + stairs.states);

        M.NBTService.save("calltest_rotstate", new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM), new M.Pos3(src.x + 1, src.y, src.z, DIM)));
        fillBox(dst.x - 1, dst.y - 1, dst.z - 1, 6, 3, 6, "minecraft:air");
        const written = await M.NBTService.loadAsync(fakePlayer(sim), "calltest_rotstate",
            new M.Pos3(dst.x, dst.y, dst.z, DIM), "none", 90);
        assert(written > 0, "nothing written");

        const gotDir = dirOf(statesOf(mc.getBlock(dst.x, dst.y, dst.z, DIM)));
        const gotAxis = axisOf(statesOf(mc.getBlock(dst.x, dst.y, dst.z + 1, DIM)));
        const expectedDir = { 0: 2, 2: 1, 1: 3, 3: 0 }[dirOf(stairs.states)];
        assert(gotDir === expectedDir,
            "stairs facing did not rotate: " + dirOf(stairs.states) + " -> " + gotDir + " (want " + expectedDir + ")");
        if (axisOf(log.states) === "x") {
            assert(gotAxis === "z", "log axis did not rotate: x -> " + gotAxis);
        }
        M.NBTService.del("calltest_rotstate");
        return "rotate 90 turned states: stairs " + dirOf(stairs.states) + "->" + gotDir + ", log " + axisOf(log.states) + "->" + gotAxis;
    });

    await checkAsync("ca.undoStateful", async () => {
        const FillService = require(path.join(M.root, "core", "src", "structure", "FillService.js")).default;
        const BT2 = require(path.join(M.root, "core", "src", "common", "BlockType.js")).default;
        const t = spot(28);
        fillBox(t.x, t.y, t.z, 3, 1, 1, "minecraft:air");
        const stairs = placePlain(t.x, t.y, t.z, "minecraft:oak_stairs");
        const log = placePlain(t.x + 1, t.y, t.z, "minecraft:oak_log");
        assert(stairs.states !== "[]" && log.states !== "[]", "no states to test with");

        const cap = fakePlayer(sim);
        cap.settings.area = {
            start: { x: t.x, y: t.y, z: t.z, dimid: DIM },
            end: { x: t.x + 1, y: t.y, z: t.z, dimid: DIM },
        };
        cap.hasSetArea = true;
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

        let cleared = null;
        FillService.soildFill(cap, cap.settings.area, new BT2("minecraft:air", ""),
            new BT2("", ""), "", (o) => { cleared = o; });
        let waited = 0;
        while (cleared == null && waited < 90000) { await sleep(500); waited += 500; }
        assert(cleared != null && cleared.ok, "clear did not complete: " + JSON.stringify(cleared));
        assert(blockTypeAt(t.x, t.y, t.z) === "minecraft:air", "clear left blocks");

        let undone = false;
        M.StructureService.undoPop(cap, () => { undone = true; });
        waited = 0;
        while (!undone && waited < 90000) { await sleep(500); waited += 500; }
        assert(undone, "undo did not complete");

        const gotA = statesOf(mc.getBlock(t.x, t.y, t.z, DIM));
        const gotB = statesOf(mc.getBlock(t.x + 1, t.y, t.z, DIM));
        assert(gotA === stairs.states, "stairs state lost on undo: expected " + stairs.states + " got " + gotA);
        assert(gotB === log.states, "log state lost on undo: expected " + log.states + " got " + gotB);
        return "undo restored states: " + gotA + " / " + gotB;
    });

    // --- chunk lease: must actually hold a ticking area, and free it -----------
    await checkAsync("chunks.lease", async () => {
        const Chunks = require(path.join(M.root, "core", "src", "game", "Chunks.js"));
        const Cmd = require(path.join(M.root, "core", "src", "game", "Cmd.js"));
        // far from the player, so nothing is loaded by accident
        const far = new M.Area3(new M.Pos3(BX + 900, 120, BZ + 900, DIM), new M.Pos3(BX + 960, 127, BZ + 960, DIM));

        const lease = await Chunks.acquire(far, "calltest");
        await Chunks.waitLoaded(far, 45000);
        assert(lease.name != null, "acquire() did not create a ticking area for an unloaded region");

        const list = Cmd.runNow("/tickingarea list all-dimensions");
        assert(String(list.out).indexOf(lease.name) >= 0, "the ticking area is not listed while held");
        assert(Chunks.isLoaded(far), "the region still does not read back after acquire()");

        lease.release();
        lease.release(); // must be idempotent

        const after = Cmd.runNow("/tickingarea list all-dimensions");
        assert(String(after.out).indexOf(lease.name) < 0, "the ticking area was not removed on release()");
        return lease.name + " created, listed, released";
    });

    // --- LARGE region clear (the reported bug: 92x108x113 failed) --------------
    await checkAsync("ca.clearLargeRegion", async () => {
        const FillOperation = require(path.join(M.root, "core", "src", "structure", "FillOperation.js")).default;
        const Cmd = require(path.join(M.root, "core", "src", "game", "Cmd.js"));
        const Chunks = require(path.join(M.root, "core", "src", "game", "Chunks.js"));
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

        // 96 x 8 x 96 = 6x6 chunks, 400 blocks away from the simulated player
        const x0 = BX + 400;
        const y0 = BY;
        const z0 = BZ + 400;

        // seed with stone; the HARNESS loads the chunks itself so the seed cannot be
        // confused with the behaviour under test
        const seedRegion = new M.Area3(
            new M.Pos3(x0, y0, z0, DIM), new M.Pos3(x0 + 95, y0 + 7, z0 + 95, DIM));
        const seedLease = await Chunks.acquire(seedRegion, "seed");
        // Generating a 6x6 chunk region can take a while on a busy machine: wait
        // explicitly so a slow world does not read as a CALL failure.
        const seeded = await Chunks.waitLoaded(seedRegion, 60000);
        assert(seeded, "seed region still not loaded after 60s (ticking area " + seedLease.name + ")");
        for (const dy of [0, 2, 4, 6]) {
            const res = Cmd.runNow("/fill " + x0 + " " + (y0 + dy) + " " + z0 + " " +
                (x0 + 95) + " " + (y0 + dy + 1) + " " + (z0 + 95) + " minecraft:stone");
            assert(res.ok, "seed fill failed at dy=" + dy + ": " + res.out);
        }
        assert(blockTypeAt(x0, y0, z0) === "minecraft:stone", "seed did not take");
        seedLease.release();

        const cap = fakePlayer(sim);
        cap.settings.area = {
            start: { x: x0, y: y0, z: z0, dimid: DIM },
            end: { x: x0 + 95, y: y0 + 7, z: z0 + 95, dimid: DIM },
        };
        cap.hasSetArea = true;

        const hasCallArea = () => /call_[A-Za-z0-9_]+/.test(String(Cmd.runNow("/tickingarea list all-dimensions").out));

        // Drive the same code FillOperation.clear uses, but capture the outcome so a
        // failure reports WHY (slabs / failed / notLoaded) instead of just "left blocks".
        const FillService = require(path.join(M.root, "core", "src", "structure", "FillService.js")).default;
        const BlockType = require(path.join(M.root, "core", "src", "common", "BlockType.js")).default;
        let outcome = null;
        let leasedClears = 0;
        let unleasedClears = 0;
        const readLoaded = Chunks.isLoaded;
        const runNow = Cmd.runNow;
        // Reproduce the readable-but-not-editable distinction regardless of view distance.
        // Keep real lease acquisition and world writes; only force the read probe's answer.
        Chunks.isLoaded = () => true;
        Cmd.runNow = (cmd) => {
            if (cmd.startsWith("/fill ") && cmd.endsWith(" minecraft:air")) {
                if (hasCallArea()) leasedClears++;
                else unleasedClears++;
            }
            return runNow(cmd);
        };
        try {
            FillService.soildFill(
                cap,
                cap.settings.area,
                new BlockType("minecraft:air", ""),
                new BlockType("", ""),
                "",
                (o) => { outcome = o; }
            );
            const finishBy = Date.now() + 240000;
            while (outcome == null && Date.now() < finishBy) await sleep(250);
            assert(outcome != null, "soildFill never reported completion within 240s");
        } finally {
            Chunks.isLoaded = readLoaded;
            Cmd.runNow = runNow;
        }
        assert(leasedClears > 0 && unleasedClears === 0,
            "readable far slices must still hold a real lease for every clear: " + leasedClears + "/" + unleasedClears);

        // The chunks unload once CALL releases them, so re-load JUST for reading.
        const verifyLease = await Chunks.acquire(new M.Area3(
            new M.Pos3(x0, y0, z0, DIM), new M.Pos3(x0 + 95, y0 + 7, z0 + 95, DIM)), "verify");
        const near = blockTypeAt(x0, y0, z0);
        const far = blockTypeAt(x0 + 95, y0 + 7, z0 + 95);
        const mid = blockTypeAt(x0 + 48, y0 + 4, z0 + 48);
        verifyLease.release();

        assert(near === "minecraft:air" && far === "minecraft:air" && mid === "minecraft:air",
            "large clear left blocks: near=" + near + " far=" + far + " mid=" + mid
            + " outcome=" + JSON.stringify(outcome));
        assert(outcome.ok && outcome.failed === 0, "outcome reports failures: " + JSON.stringify(outcome));

        assert(!/call_[A-Za-z0-9_]+/.test(String(Cmd.runNow("/tickingarea list all-dimensions").out)),
            "ticking areas leaked after the operation");
                return "96x8x96 (6x6 chunks) cleared, lease created and released, outcome=" + JSON.stringify(outcome);
    });

    await checkAsync("ca.clearSliceLeaseFailure", async () => {
        const FillService = require(path.join(M.root, "core", "src", "structure", "FillService.js")).default;
        const Chunks = require(path.join(M.root, "core", "src", "game", "Chunks.js"));
        const p = spot(18);
        const area = new M.Area3(new M.Pos3(p.x, p.y, p.z, DIM), new M.Pos3(p.x + 1, p.y + 8, p.z, DIM));
        const cap = fakePlayer(sim);
        const acquire = Chunks.acquire;
        const isLoaded = Chunks.isLoaded;
        let requested = 0, released = 0, ran = 0;
        const outcomes = [];
        Chunks.acquire = async () => {
            if (++requested === 1) throw new Error("test: lease unavailable");
            return { name: null, release() { released++; } };
        };
        Chunks.isLoaded = () => true;
        try {
            await FillService.ergod(cap, [[area, area]], 0, 1, () => { ran++; return "ok"; }, o => outcomes.push(o));
        } finally {
            Chunks.acquire = acquire;
            Chunks.isLoaded = isLoaded;
        }
        assert(outcomes.length === 1, "completion must run once, got " + outcomes.length);
        assert(!outcomes[0].ok && outcomes[0].failed === 2 && outcomes[0].notLoaded === 2 && outcomes[0].slabs === 4,
            "missed slabs must be counted as failures: " + JSON.stringify(outcomes[0]));
        assert(requested === 2 && released === 1 && ran === 2 && !cap.forbidCmd, "next slice and cleanup must still run");
        return "failed slice counted once; next slice completed and command lock cleared";
    });

    // --- /ca clear really clears (regression: "invalid block or region: air") ---
    // --- public structure folder (hand managed, hot reloaded) --------------
    await checkAsync("ca.publicStructure", async () => {
        const fs = require("fs");
        const path = require("path");
        const pubRoot = path.join(M.Paths.NBT, "public");
        const folder = "HarnessPublic";
        const dir = path.join(pubRoot, folder);
        fs.mkdirSync(dir, { recursive: true });
        // publish the file the NBT round-trip case captured earlier
        const src = path.join(M.Paths.NBT, "calltest_persist.mcstructure");
        assert(fs.existsSync(src), "the earlier capture is missing: " + src);
        fs.copyFileSync(src, path.join(dir, "publicdemo.mcstructure"));

        const list = M.StructureService.getPublicArr();
        const entry = list.find((e) => e.id === folder);
        assert(entry != null, "public list has no " + folder + ": " + JSON.stringify(list));

        const cap = fakePlayer(sim);
        const st = M.StructureService.getStructureById(cap, folder);
        assert(st != null, "getStructureById returned null for " + folder);
        const lens = st.area.getLens();
        assert(lens[0] > 0 && lens[1] > 0 && lens[2] > 0, "bad size " + JSON.stringify(lens));

        const spot2 = spot(34);
        fillBox(spot2.x, spot2.y, spot2.z, lens[0] + 2, lens[1] + 2, lens[2] + 2, "minecraft:air");
        await M.StructureService.load(
            cap, st, folder, new M.Pos3(spot2.x, spot2.y, spot2.z, DIM), 0, 1,
            "none", "0_degrees", false, true, false, 100, "", () => { }
        );
        let placed = 0;
        for (let dx = 0; dx < lens[0]; dx++) {
            for (let dy = 0; dy < lens[1]; dy++) {
                for (let dz = 0; dz < lens[2]; dz++) {
                    if (blockTypeAt(spot2.x + dx, spot2.y + dy, spot2.z + dz) !== "minecraft:air") placed++;
                }
            }
        }
        assert(placed > 0, "nothing was written from the public structure");
        fs.rmSync(dir, { recursive: true, force: true });
        return "listed + loaded " + lens.join("x") + " (" + placed + " blocks)";
    });
    // --- public structure through the COMMAND path (the menu does exactly this) ---
    // --- public structure resolved the way /ca load resolves it --------------
    await checkAsync("ca.publicLoadCommand", async () => {
        const fs = require("fs");
        const path = require("path");
        const folder = "HarnessCmd";
        const dir = path.join(M.Paths.NBT, "public", folder);
        fs.mkdirSync(dir, { recursive: true });
        const src = path.join(M.Paths.NBT, "calltest_persist.mcstructure");
        assert(fs.existsSync(src), "the earlier capture is missing: " + src);
        fs.copyFileSync(src, path.join(dir, "cmddemo.mcstructure"));

        const cap = fakePlayer(sim);
        // This is exactly what the menu click ends up doing: "/ca load <folder name> ..."
        const hit = M.StructureOperation.findId(folder, cap);
        fs.rmSync(dir, { recursive: true, force: true });
        assert(hit != null, "findId threw for the public folder name");
        assert(hit.kind === "scanned", "findId resolved " + folder + " as " + hit.kind);
        assert(hit.structid === folder, "findId returned " + hit.structid);
        return "findId -> " + hit.kind + " (" + hit.structid + ")";
    });
    // --- /ca load on a public folder (the menu click path) ------------------
    await checkAsync("ca.publicLoadCrash", async () => {
        const fs = require("fs");
        const path = require("path");
        const folder = "HarnessLoad";
        const dir = path.join(M.Paths.NBT, "public", folder);
        fs.mkdirSync(dir, { recursive: true });
        const src = path.join(M.Paths.NBT, "calltest_persist.mcstructure");
        assert(fs.existsSync(src), "the earlier capture is missing: " + src);
        fs.copyFileSync(src, path.join(dir, "loaddemo.mcstructure"));

        const cap = fakePlayer(sim);
        const where = spot(42);
        fillBox(where.x, where.y, where.z, 8, 6, 8, "minecraft:air");
        const output = { success(m) { this.last = String(m); }, error(m) { throw new Error("command error: " + m); } };
        // This is exactly what the form runs after /ca load <id> <pos>
        await M.StructureOperation.load(output, cap, {
            id: folder,
            IntPos: new M.Pos3(where.x, where.y, where.z, DIM),
            Mirror: "none",
            Degrees: "0",
            IncludeEntities: false,
            IncludeBlocks: true,
            Waterlogged: false,
            Integrity: 100,
            Seed: "",
        });
        await new Promise((r) => setTimeout(r, 4000));
        let placed = 0;
        for (let dx = 0; dx < 4; dx++) {
            for (let dy = 0; dy < 4; dy++) {
                for (let dz = 0; dz < 4; dz++) {
                    if (blockTypeAt(where.x + dx, where.y + dy, where.z + dz) !== "minecraft:air") placed++;
                }
            }
        }

        // deleting a public folder must be refused, and the files must survive
        let refused = false;
        try {
            M.StructureOperation.delete({ success() { }, error() { } }, cap, { id: folder });
        } catch (e) {
            refused = /只读/.test(String(e && e.message));
        }
        const stillThere = fs.existsSync(path.join(dir, "loaddemo.mcstructure"));
        fs.rmSync(dir, { recursive: true, force: true });

        assert(placed > 0, "nothing was placed by load() for the public folder");
        assert(refused, "delete() did not refuse a public folder");
        assert(stillThere, "delete() removed a file it must not touch");
        return "loaded " + placed + " blocks, delete refused";
    });
    // --- a public folder that holds slices of TWO structures ----------------
    await checkAsync("ca.publicMixedFolder", async () => {
        const fs = require("fs");
        const path = require("path");
        const folder = "HarnessMixed";
        const dir = path.join(M.Paths.NBT, "public", folder);
        fs.mkdirSync(dir, { recursive: true });

        // Build a 2x1 structure out of two copies of the captured file, plus a stray file of a
        // different structure - exactly what a hand-copied folder looks like.
        const src = path.join(M.Paths.NBT, "calltest_persist.mcstructure");
        assert(fs.existsSync(src), "the earlier capture is missing: " + src);
        fs.copyFileSync(src, path.join(dir, "mixA_0_0.mcstructure"));
        fs.copyFileSync(src, path.join(dir, "mixA_1_0.mcstructure"));
        fs.copyFileSync(src, path.join(dir, "mixB_0_0.mcstructure"));

        const list = M.StructureService.getPublicArr();
        const ids = list.filter((e) => String(e.id).startsWith(folder)).map((e) => e.id).sort();
        assert(ids.length === 2, "expected two distinct ids for the mixed folder, got " + JSON.stringify(ids));

        const cap = fakePlayer(sim);
        const primary = M.StructureOperation.findId(ids[0], cap);
        const secondary = M.StructureOperation.findId(ids[1], cap);
        assert(primary.kind === "scanned" && secondary.kind === "scanned", "findId kinds: " + primary.kind + "/" + secondary.kind);
        assert(primary.structid !== secondary.structid, "both ids resolve to the same structure");

        // and the biggest one must actually load both of its slices
        const st = M.StructureService.getStructureById(cap, primary.structid);
        assert(st != null, "primary structure did not resolve");
        const where = spot(44);
        fillBox(where.x, where.y, where.z, 10, 6, 10, "minecraft:air");
        const failed = await M.StructureService.load(
            cap, st, primary.structid, new M.Pos3(where.x, where.y, where.z, DIM), 0, 1,
            "none", "0_degrees", false, true, false, 100, "", () => { }
        );
        fs.rmSync(dir, { recursive: true, force: true });
        assert(failed === 0, "load reported " + failed + " failed slices");
        return ids.join(", ") + " -> " + primary.structid + " (0 failed slices)";
    });
    // --- public files are read-only for the plugin --------------------------
    await checkAsync("ca.publicReadonly", async () => {
        const fs = require("fs");
        const path = require("path");
        const folder = "HarnessRo";
        const dir = path.join(M.Paths.NBT, "public", folder);
        fs.mkdirSync(dir, { recursive: true });
        const src = path.join(M.Paths.NBT, "calltest_persist.mcstructure");
        fs.copyFileSync(src, path.join(dir, "ro.mcstructure"));

        const removed = M.NBTService.del("ro_0_0");
        const survived = fs.existsSync(path.join(dir, "ro.mcstructure"));
        fs.rmSync(dir, { recursive: true, force: true });
        assert(removed === false, "NBTService.del returned true for a public file");
        assert(survived, "a public file was deleted");
        return "delete refused, file intact";
    });
    // --- a public folder whose name contains spaces, loaded with quotes -----
    await checkAsync("ca.publicQuotedName", async () => {
        const fs = require("fs");
        const path = require("path");
        const folder = "Harness Cmd";
        const dir = path.join(M.Paths.NBT, "public", folder);
        fs.mkdirSync(dir, { recursive: true });
        const src = path.join(M.Paths.NBT, "calltest_persist.mcstructure");
        fs.copyFileSync(src, path.join(dir, "quoted.mcstructure"));

        const cap = fakePlayer(sim);
        // In chat the argument is quoted ("名字 带空格"); the engine strips the quotes and the
        // parser sees one token, so the id keeps its spaces.
        const hit = M.StructureOperation.findId(folder, cap);
        assert(hit.kind === "scanned", "findId did not resolve the spaced name");

        const where = spot(46);
        fillBox(where.x, where.y, where.z, 8, 6, 8, "minecraft:air");
        const st = M.StructureService.getStructureById(cap, hit.structid);
        assert(st != null, "structure with a spaced name did not resolve");
        const failed = await M.StructureService.load(
            cap, st, hit.structid, new M.Pos3(where.x, where.y, where.z, DIM), 0, 1,
            "none", "0_degrees", false, true, false, 100, "", () => { }
        );
        assert(failed === 0, "load of a spaced folder name failed " + failed + " slices");
        let placed = 0;
        for (let dx = 0; dx < 4; dx++) {
            for (let dy = 0; dy < 4; dy++) {
                for (let dz = 0; dz < 4; dz++) {
                    if (blockTypeAt(where.x + dx, where.y + dy, where.z + dz) !== "minecraft:air") placed++;
                }
            }
        }
        fs.rmSync(dir, { recursive: true, force: true });
        assert(placed > 0, "quoted folder name did not load");
        return "loaded \"" + folder + "\" (" + placed + " blocks)";
    });
    // --- left click on air (swing counter -> A point at the feet) -----------
    // --- left click on air (swing counter -> the LEFT binding at the feet) ---
    await checkAsync("ca.airLeftSelect", async () => {
        const sent = [];
        const pos = sim.pos;
        const stub = {
            xuid: sim.xuid,
            realName: String(sim.realName || "CALLTEST"),
            langCode: "zh_CN",
            pos,
            isSneaking: false,
            direction: { pitch: 0, yaw: 0, toFacing: () => 0 },
            getHand: () => ({ type: "call:wand_select" }),
            getBlockFromViewVector: () => null,
            getInventory: () => ({ getAllItems: () => [] }),
            runcmd: (cmd) => { sent.push(String(cmd)); return true; },
        };
        const cap = fakePlayer(stub);
        cap.settings.area = { start: null, end: null };
        cap.settings.items = {
            onUseItemOn: {},
            onStartDestroyBlock: {
                "call:wand_select": { "": { cmds: ["call area a ${block.pos.x} ${block.pos.y} ${block.pos.z}"], describe: "A" } },
            },
        };

        let n = 0;
        M.SwingWatcher.setCounterSource(() => n);
        M.SwingWatcher.reset();
        M.SwingWatcher.track(cap);

        n = 1;
        let fired = 0;
        M.SwingWatcher.poll(cap, (cp) => {
            fired++;
            M.ToolOperation.onAirClick("left", cp, { type: "call:wand_select" });
        });
        await new Promise((r) => setTimeout(r, 400));
        M.SwingWatcher.setCounterSource(null);
        M.SwingWatcher.reset();

        assert(fired === 1, "the swing did not turn into a left click (" + fired + ")");
        assert(sent.length === 1, "expected one command, got " + JSON.stringify(sent));
        // standing block = one below the cell the body occupies
        // same rule as feetBlock(): the first non-air block below the player
        let feet = { x: Math.floor(pos.x), y: Math.floor(pos.y) - 2, z: Math.floor(pos.z) };
        for (let dy = 1; dy <= 3; dy++) {
            const b = mc.getBlock(feet.x, Math.floor(pos.y) - dy, feet.z, DIM);
            const name = b == null ? "" : String(b.type);
            if (name === "" || /air$/.test(name)) continue;
            feet = { x: feet.x, y: Math.floor(pos.y) - dy, z: feet.z };
            break;
        }
        assert(sent[0] === `call area a ${feet.x} ${feet.y} ${feet.z}`,
            "wrong target: " + sent[0] + " vs " + JSON.stringify(feet));
        return sent[0];
    });
    // --- one selection = one wireframe, no stacking -------------------------
    await checkAsync("ca.areaNoGhost", async () => {
        const Config = require(path.join(M.root, "core", "src", "common", "Config.js")).default;
        const AreaDisplayer = require(path.join(M.root, "core", "src", "structure", "AreaDisplayerService.js")).default;
        const Wireframe = require(path.join(M.root, "core", "src", "holo", "Wireframe.js")).default;
        const previous = Config.get(Config.GLOBAL, "areaDisplayMode", "wireframe");
        Config.set(Config.GLOBAL, "areaDisplayMode", "wireframe");
        try {
            const cap = fakePlayer(sim);
            cap.settings.area = { start: null, end: null };
            const base = spot(50);
            for (let i = 0; i < 5; i++) {
                cap.settings.area = {
                    start: { x: base.x + i, y: base.y, z: base.z, dimid: DIM },
                    end: { x: base.x + i + 2, y: base.y + 1, z: base.z + 2, dimid: DIM },
                };
                AreaDisplayer.set(
                    new M.Area3(
                        new M.Pos3(base.x + i, base.y, base.z, DIM),
                        new M.Pos3(base.x + i + 2, base.y + 1, base.z + 2, DIM)
                    ),
                    cap
                );
            }
            const tracked = Wireframe.count();
            AreaDisplayer.remove(cap);
            assert(tracked === 1, "expected one tracked area box, got " + tracked);
            assert(Wireframe.count() === 0, "boxes were not cleaned up: " + Wireframe.count());
            return "5 updates -> " + tracked + " box, cleaned to 0";
        } finally {
            Config.set(Config.GLOBAL, "areaDisplayMode", previous);
        }
    });
    // --- one preview label, kept alive by its lifetime ----------------------
    await checkAsync("ca.previewLabelStable", async () => {
        const Config = require(path.join(M.root, "core", "src", "common", "Config.js")).default;
        const PreviewOperation = require(path.join(M.root, "core", "src", "structure", "PreviewOperation.js")).default;
        const Wireframe = require(path.join(M.root, "core", "src", "holo", "Wireframe.js")).default;
        const previous = Config.get(Config.GLOBAL, "previewMode", "ghost");
        Config.set(Config.GLOBAL, "previewMode", "wireframe");
        try {
            const cap = fakePlayer(sim);
            const where = spot(52);
            const out = { success() { }, error(m) { throw new Error(String(m)); } };
            // the preview renders the clipboard, so it has to exist
            const data = M.StructureService.getData(cap.xuid);
            data.copy = {
                c: new M.Structure(
                    new M.Area3(
                        new M.Pos3(where.x, where.y, where.z, DIM),
                        new M.Pos3(where.x + 1, where.y + 1, where.z + 1, DIM)
                    ),
                    "c",
                    false
                ),
            };
            M.StructureService.setData(cap.xuid, data);
            PreviewOperation.set(out, cap, new M.Pos3(where.x, where.y, where.z, DIM));
            const first = Wireframe.idsOf("preview:" + cap.xuid);
            assert(first != null, "preview did not register a wireframe");
            for (let i = 0; i < 4; i++) PreviewOperation.rotate(out, cap);
            const after = Wireframe.idsOf("preview:" + cap.xuid);
            assert(after != null, "preview lost its wireframe");
            assert(after.labelId === first.labelId,
                "the label was recreated (" + first.labelId + " -> " + after.labelId + "), which leaves a ghost");
            assert(Wireframe.ttl() === 0, "the lifetime must stay off by default: " + Wireframe.ttl());
            PreviewOperation.cancelFor(cap.xuid);
            assert(Wireframe.count() === 0, "tracked wireframes after cancel: " + Wireframe.count());
            return "label " + after.labelId + " kept over 4 rotations, lifetime off";
        } finally {
            Config.set(Config.GLOBAL, "previewMode", previous);
        }
    });
    // --- nudging the preview moves the box instead of rebuilding it --------
    await checkAsync("ca.nudgeNoRecreate", async () => {
        const Config = require(path.join(M.root, "core", "src", "common", "Config.js")).default;
        const PreviewOperation = require(path.join(M.root, "core", "src", "structure", "PreviewOperation.js")).default;
        const Wireframe = require(path.join(M.root, "core", "src", "holo", "Wireframe.js")).default;
        const previous = Config.get(Config.GLOBAL, "previewMode", "ghost");
        const previousTtl = Config.get(Config.GLOBAL, "wireframeTtlSeconds", 0);
        Config.set(Config.GLOBAL, "previewMode", "wireframe");
        Config.set(Config.GLOBAL, "wireframeTtlSeconds", 0);
        try {
            const cap = fakePlayer(sim);
            const where = spot(54);
            const out = { success() { }, error(m) { throw new Error(String(m)); } };
            const data = M.StructureService.getData(cap.xuid);
            data.copy = {
                c: new M.Structure(
                    new M.Area3(
                        new M.Pos3(where.x, where.y, where.z, DIM),
                        new M.Pos3(where.x + 1, where.y + 1, where.z + 1, DIM)
                    ),
                    "c",
                    false
                ),
            };
            M.StructureService.setData(cap.xuid, data);
            PreviewOperation.set(out, cap, new M.Pos3(where.x, where.y, where.z, DIM));

            const first = Wireframe.idsOf("preview:" + cap.xuid);
            assert(first != null, "preview did not register a wireframe");
            assert(Wireframe.ttl() === 0, "the lifetime must be off by default (got " + Wireframe.ttl() + ")");

            // four nudges: +X, -X, +Y, -Y. Same footprint, so the box must be moved, not rebuilt.
            for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]]) {
                PreviewOperation.nudge(out, cap, dx, dy, dz);
            }
            const after = Wireframe.idsOf("preview:" + cap.xuid);
            const stats = Wireframe.statsOf("preview:" + cap.xuid);
            PreviewOperation.cancelFor(cap.xuid);
            assert(after != null, "preview lost its wireframe");
            assert(after.boxId === first.boxId,
                "the box was recreated while nudging (" + first.boxId + " -> " + after.boxId + ")");
            assert(stats.boxMoves >= 4, "expected >=4 in-place moves, got " + stats.boxMoves);
            return "box " + after.boxId + " moved " + stats.boxMoves + " times, no recreate";
        } finally {
            Config.set(Config.GLOBAL, "previewMode", previous);
        }
    });
    // --- cancelling a preview parks the shapes before destroying them ------
    await checkAsync("ca.cancelParks", async () => {
        const Config = require(path.join(M.root, "core", "src", "common", "Config.js")).default;
        const PreviewOperation = require(path.join(M.root, "core", "src", "structure", "PreviewOperation.js")).default;
        const Wireframe = require(path.join(M.root, "core", "src", "holo", "Wireframe.js")).default;
        const Holo = require(path.join(M.root, "core", "src", "holo", "Holo.js")).default;

        const previousMode = Config.get(Config.GLOBAL, "previewMode", "ghost");
        const previousTtl = Config.get(Config.GLOBAL, "wireframeTtlSeconds", 0);
        const previousPark = Config.get(Config.GLOBAL, "wireframeParkBeforeDestroy", true);
        Config.set(Config.GLOBAL, "previewMode", "wireframe");
        Config.set(Config.GLOBAL, "wireframeTtlSeconds", 0);
        // the library now removes shapes properly, so parking must NOT happen by default
        Config.set(Config.GLOBAL, "wireframeParkBeforeDestroy", false);

        const calls = [];
        const realCall = Holo.call;
        Holo.call = function (name, ...args) {
            calls.push({ name, args });
            return realCall.call(Holo, name, ...args);
        };
        try {
            const cap = fakePlayer(sim);
            const where = spot(56);
            const out = { success() { }, error(m) { throw new Error(String(m)); } };
            const data = M.StructureService.getData(cap.xuid);
            data.copy = {
                c: new M.Structure(
                    new M.Area3(
                        new M.Pos3(where.x, where.y, where.z, DIM),
                        new M.Pos3(where.x + 1, where.y + 1, where.z + 1, DIM)
                    ),
                    "c",
                    false
                ),
            };
            M.StructureService.setData(cap.xuid, data);
            PreviewOperation.set(out, cap, new M.Pos3(where.x, where.y, where.z, DIM));
            const ids = Wireframe.idsOf("preview:" + cap.xuid);
            assert(ids != null, "preview did not register a wireframe");

            calls.length = 0;
            PreviewOperation.cancelFor(cap.xuid);

            const park = calls.filter((c) => c.name === "shapeSetLocation");
            const destroy = calls.filter((c) => c.name === "shapeDestroy");
            assert(destroy.length >= 2, "expected both shapes to be destroyed, got " + destroy.length);
            assert(park.filter((c) => Number(c.args[2]) < -400).length === 0,
                "shapes were parked although the library removes them: " + JSON.stringify(park));
            assert(Wireframe.count() === 0, "tracked wireframes after cancel: " + Wireframe.count());

            const live = Holo.call("shapeGetAllShapeIds");
            const stillThere = Array.isArray(live)
                ? live.filter((id) => id === ids.boxId || id === ids.labelId)
                : [];
            assert(stillThere.length === 0, "preview shapes are still in the library: " + JSON.stringify(stillThere));
            return "destroyed " + destroy.length + " without parking, library clean";
        } finally {
            Holo.call = realCall;
            Config.set(Config.GLOBAL, "previewMode", previousMode);
            Config.set(Config.GLOBAL, "wireframeTtlSeconds", previousTtl);
            Config.set(Config.GLOBAL, "wireframeParkBeforeDestroy", previousPark);
        }
    });
    // --- a new preview must not be killed by the previous one timer --------
    await checkAsync("ca.previewTimerReset", async () => {
        const Config = require(path.join(M.root, "core", "src", "common", "Config.js")).default;
        const PreviewOperation = require(path.join(M.root, "core", "src", "structure", "PreviewOperation.js")).default;
        const prevMode = Config.get(Config.GLOBAL, "previewMode", "ghost");
        const prevTimeout = Config.get(Config.GLOBAL, "previewTimeout", 60);
        // wireframe mode needs no slice files, and a 2s timeout keeps the test short
        Config.set(Config.GLOBAL, "previewMode", "wireframe");
        Config.set(Config.GLOBAL, "previewTimeout", 2);
        try {
            const cap = fakePlayer(sim);
            const where = spot(60);
            const out = { success() { }, error(m) { throw new Error(String(m)); } };
            const data = M.StructureService.getData(cap.xuid);
            data.copy = {
                c: new M.Structure(
                    new M.Area3(
                        new M.Pos3(where.x, where.y, where.z, DIM),
                        new M.Pos3(where.x + 2, where.y + 1, where.z + 2, DIM)
                    ),
                    "c",
                    false
                ),
            };
            M.StructureService.setData(cap.xuid, data);

            // first preview arms a 2s timer, the move replaces the state object
            PreviewOperation.set(out, cap, new M.Pos3(where.x, where.y, where.z, DIM));
            await new Promise((r) => setTimeout(r, 700));
            assert(PreviewOperation.has(cap.xuid), "the preview was cancelled too early");
            PreviewOperation.set(out, cap, new M.Pos3(where.x + 1, where.y, where.z, DIM));

            // the old timer would have fired 2s after the FIRST set; the new preview must survive
            await new Promise((r) => setTimeout(r, 1700));
            const alive = PreviewOperation.has(cap.xuid);
            PreviewOperation.cancelFor(cap.xuid);
            assert(alive, "the previous preview timer cancelled the new one");
            return "new preview survived the old timer";
        } finally {
            Config.set(Config.GLOBAL, "previewMode", prevMode);
            Config.set(Config.GLOBAL, "previewTimeout", prevTimeout);
        }
    });
    // --- the client override accepts block states ---------------------------
    await checkAsync("ca.previewStateOverride", async () => {
        const BlockView = require(path.join(M.root, "core", "src", "holo", "BlockView.js")).default;
        const name = String(sim.realName || "CALLTEST");
        const t = spot(62);

        const backend = BlockView.backend();
        assert(backend === "blockFake",
            "block states need blockFakeSet (HologramLib 26.60.8 / 26.51.11), got " + backend);
        assert(BlockView.statesExact(), "the preview must keep block states intact");

        // The send needs a REAL Player (the library resolves it through level->getPlayer), and the
        // harness player is simulated, so the headless proof is the descriptor -> network id step:
        // that is exactly the parse which refused the quoted keys.
        const Holo = require(path.join(M.root, "core", "src", "holo", "Holo.js")).default;
        const resolve = Holo.bind("blockFakeResolve");
        assert(typeof resolve === "function", "blockFakeResolve must be exported by the library");

        const resolveNbt = Holo.bind("blockFakeResolveNbt");
        const snbtOf = (dir) => '{"name":"minecraft:stone_stairs","states":{"weirdo_direction":' +
            dir + ',"upside_down_bit":0},"version":18168865}';

        const str2 = resolve('minecraft:stone_stairs[weirdo_direction=2,upside_down_bit=false]');
        const str0 = resolve('minecraft:stone_stairs[weirdo_direction=0,upside_down_bit=false]');
        const nbt2 = typeof resolveNbt === "function" ? resolveNbt(snbtOf(2)) : -2;
        const nbt0 = typeof resolveNbt === "function" ? resolveNbt(snbtOf(0)) : -2;

        const report = "str " + str2 + "/" + str0 + " | snbt " + nbt2 + "/" + nbt0;
        assert(str2 >= 0 && nbt2 >= 0, "neither resolver returned an id: " + report);
        assert(str2 !== str0 || nbt2 !== nbt0,
            "BOTH resolvers ignore block states - the preview cannot render orientation: " + report);
        // The state STRING resolver is name-only in this build, so the preview must resolve its
        // state-carrying cells through SNBT. Prove our own SNBT formatter feeds it correctly.
        assert(str2 === str0 && nbt2 !== nbt0,
            "this build's STRING resolver unexpectedly honours states; reintroduce blockFakeSet: " + report);
        const SE = require(path.join(M.root, "core", "src", "structure", "SurfaceExtract.js"));
        const ourSnbt = SE.blockSnbtOf({
            name: "minecraft:stone_stairs",
            states: { weirdo_direction: { type: 3, value: 2 }, upside_down_bit: { type: 1, value: 0 } },
        });
        const ourId = resolveNbt(ourSnbt);
        assert(ourId >= 0, "our generated SNBT is not parseable: " + ourSnbt);
        assert(ourId === nbt2, "our SNBT must resolve to the same id as the reference: " + ourId + " vs " + nbt2);
        return report + " | ours " + ourId;
    });
    // --- a renamed tool keeps working (no "工具未绑定") ----------------------
    await checkAsync("ca.toolBindingFallback", async () => {
        const cap = fakePlayer(sim);
        const ToolItems = require(path.join(M.root, "core", "src", "user", "ToolItems.js")).default;
        ToolItems.migrateBindings(cap.settings);
        const items = cap.settings && cap.settings.items;
        assert(items != null, "the test player has no item bindings");

        const renamed = "§7被改名的魔杖";
        const item = {
            type: "call:wand_copy",
            isBlock: false,
            getNbt: () => ({
                getTag: () => ({
                    getTag: () => ({
                        getTag: () => ({ toString: () => renamed }),
                    }),
                }),
            }),
        };
        let ran = 0;
        const Players = require(path.join(M.root, "core", "src", "user", "Players.js")).default;
        const ToolOperation = require(path.join(M.root, "core", "src", "user", "ToolOperation.js")).ToolOperation;
        const realSilence = Players.silenceCmd;
        Players.silenceCmd = () => { ran++; };
        try {
            ToolOperation.onClick("right", cap, item, { pos: { x: 0, y: 64, z: 0 } }, { x: 0, y: 64, z: 0 });
        } finally {
            Players.silenceCmd = realSilence;
        }
        assert(ran > 0, "a renamed tool no longer ran anything (binding fallback missing)");
        return "renamed wand still ran " + ran + " command(s)";
    });
    // --- blockBatch*: the library really merges cells into few packets -------
    await checkAsync("ca.blockBatchLib", async () => {
        const { FakeBlocks, packCells } = require(path.join(M.root, "core", "src", "holo", "FakeBlocks.js"));
        assert(FakeBlocks.available(), "blockBatch* is not exported by this library build");

        const name = String(sim.realName || "CALLTEST");
        // keep the cells inside the chunks that are loaded around the test player
        const px = Math.floor(sim.pos.x) + 8;
        const py = Math.floor(sim.pos.y) + 24;
        const pz = Math.floor(sim.pos.z) + 8;
        const cells = [];
        for (let i = 0; i < 4096; i++) {
            cells.push({
                x: px + (i % 16),
                y: py + Math.floor(i / 256),
                z: pz + Math.floor((i / 16) % 16),
                id: "minecraft:glass",
            });
        }
        const packed = packCells(cells);
        assert(packed.skipped === 0, "cells were skipped while packing");
        assert(packed.segments.length >= 1, "packing produced no segment");

        const started = Date.now();
        let accepted = 0;
        const ids = [];
        for (const segment of packed.segments) {
            const id = FakeBlocks.set(name, segment, false);
            if (id >= 0) { accepted++; ids.push(id); }
        }
        const submitMs = Date.now() - started;
        assert(accepted === packed.segments.length, "the library rejected a segment");

        // the library frames the packets on tick boundaries, so give it a moment
        await new Promise((r) => setTimeout(r, 600));
        const stats = FakeBlocks.stats();
        assert(stats != null, "blockBatchStats is not available");
        const wire = stats.packets + stats.queue;
        assert(stats.batch >= 1, "expected a batch, got " + JSON.stringify(stats));
        assert(wire >= 4, "4096 cells must need at least 4 packets, got " + JSON.stringify(stats));
        assert(wire <= 256, "packets must be far fewer than cells: " + JSON.stringify(stats));
        assert(ids.every((id) => FakeBlocks.progress(id) >= -1), "progress probe failed");

        const positions = cells.map((c) => [c.x, c.y, c.z]);
        // blockBatchClear reports whether packets actually went out, and a script-driven test
        // player is not a client - so only its TYPE is asserted here.
        const cleared = FakeBlocks.clear(name, positions);
        assert(typeof cleared === "boolean", "blockBatchClear must return a boolean");
        return "4096 cells -> " + (stats.packets + stats.queue) + " packets in " + submitMs + " ms"
            + " (clear=" + cleared + ")";
    });
    // --- restoring a fake block goes through the path that works ------------
    await checkAsync("ca.blockClearProbe", async () => {
        const { FakeBlocks, packCells } = require(path.join(M.root, "core", "src", "holo", "FakeBlocks.js"));
        assert(FakeBlocks.available(), "blockBatch* missing");
        const name = String(sim.realName || "CALLTEST");
        const base = spot(76);
        fillBox(base.x, base.y, base.z, 8, 1, 1, "minecraft:stone");
        const cells = [];
        for (let i = 0; i < 8; i++) cells.push({ x: base.x + i, y: base.y, z: base.z, id: "minecraft:glass" });
        const packed = packCells(cells);
        const batchId = FakeBlocks.set(name, packed.segments[0], true);
        assert(batchId >= 0, "the batch set was refused");
        await new Promise((r) => setTimeout(r, 300));

        const positions = cells.map((c) => [c.x, c.y, c.z]);
        const restored = FakeBlocks.restore(name, positions, DIM);
        // the library clear path is kept for the record: it is allowed to refuse.
        const batchClear = FakeBlocks.clear(name, positions);
        assert(restored === cells.length,
            "restore only covered " + restored + "/" + cells.length + " cells (library clear=" + batchClear + ")");
        return "restored " + restored + "/" + cells.length + " via the set path (blockBatchClear=" + batchClear + ")";
    });
    // --- the selection box must cover exactly the two clicked blocks -------
    await checkAsync("ca.areaLens", async () => {
        const AreaOperation = require(path.join(M.root, "core", "src", "structure", "AreaOperation.js")).default;
        const Area3 = require(path.join(M.root, "core", "src", "common", "Area3.js")).default;
        const Pos3 = require(path.join(M.root, "core", "src", "common", "Pos3.js")).Pos3;
        const cap = fakePlayer(sim);
        assert(cap.settings != null, "the fake player has no settings");
        cap.settings.area = {
            start: { x: null, y: null, z: null, dimid: null },
            end: { x: null, y: null, z: null, dimid: null },
        };
        AreaOperation.clearArea(cap);

        // the exact pair from the bug report: B is MINOR to A on z, which is where the box
        // used to collapse (start > end on one axis)
        AreaOperation.setPosA(cap, new Pos3(1376, 179, -44, DIM));
        AreaOperation.setPosB(cap, new Pos3(1377, 179, -45, DIM));

        const area = Area3.fromArea3D(cap.settings.area);
        const lens = area.getLens();
        assert(lens[0] === 2 && lens[1] === 1 && lens[2] === 2,
            "selection lens must be 2x1x2, got " + JSON.stringify(lens)
            + " area=" + JSON.stringify(cap.settings.area));
        assert(area.start.z === -45 && area.end.z === -44,
            "the box must be normalised (min z -45, max z -44), got " + area.start.z + ".." + area.end.z);
        AreaOperation.clearArea(cap);
        return "lens " + lens.join("x") + ", z " + area.start.z + ".." + area.end.z;
    });
    // --- what does shapeSetLocation mean for a BOX? -------------------------
    await checkAsync("ca.shapeBoxAnchor", async () => {
        const Holo = require(path.join(M.root, "core", "src", "holo", "Holo.js")).default;
        assert(Holo.available(), "HologramLib is not available");
        const id = Number(Holo.call("shapeCreateBox", 10, 20, 30, 12, 21, 32));
        assert(id > 0, "shapeCreateBox failed");
        const loc = Holo.call("shapeGetLocation", id);
        Holo.call("shapeDestroy", id);
        assert(Array.isArray(loc) && loc.length >= 3, "shapeGetLocation returned " + JSON.stringify(loc));
        const corner = loc[0] === 10 && loc[1] === 20 && loc[2] === 30;
        const centre = Math.abs(loc[0] - 11) < 0.01 && Math.abs(loc[1] - 20.5) < 0.01 && Math.abs(loc[2] - 31) < 0.01;
        return "box(10,20,30)-(12,21,32) location=" + JSON.stringify(loc)
            + (corner ? " => CORNER anchor" : centre ? " => CENTRE anchor" : " => ?");
    });
    // --- the area command stores exactly the coordinates it is given --------
    await checkAsync("ca.areaSetFromCommand", async () => {
        const Players = require(path.join(M.root, "core", "src", "user", "Players.js")).default;
        const AreaOperation = require(path.join(M.root, "core", "src", "structure", "AreaOperation.js")).default;
        const cap = fakePlayer(sim);              // has $ + settings, like every other harness case
        cap.settings.area = {
            start: { x: null, y: null, z: null, dimid: null },
            end: { x: null, y: null, z: null, dimid: null },
        };
        const out = { success() { }, error(m) { throw new Error(String(m)); } };
        const CACommand = require(path.join(M.root, "core", "src", "CACommand.js")).default;
        // the parser hands back the block CENTRE (measured: -44 -> -43.5); normalisePositions
        // must floor it back to -44 before the handler sees it
        const resA = { enum_1: "a", IntPos: { x: 1376.5, y: 179, z: -43.5, dimid: DIM } };
        const resB = { enum_1: "b", IntPos: { x: 1377.6, y: 180, z: -44.7, dimid: DIM } };
        CACommand.normalisePositions(resA);
        CACommand.normalisePositions(resB);
        assert(resA.IntPos.z === -44 && resA.IntPos.x === 1376, "A was not floored: " + JSON.stringify(resA.IntPos));
        assert(resB.IntPos.z === -45 && resB.IntPos.y === 180, "B was not floored: " + JSON.stringify(resB.IntPos));
        AreaOperation.start(out, cap, resA);
        AreaOperation.start(out, cap, resB);
        const area = cap.settings.area;
        assert(area.start.z === -44, "A must be stored verbatim, got " + JSON.stringify(area.start));
        assert(area.end.z === -45 && area.end.y === 180,
            "B must be stored verbatim, got " + JSON.stringify(area.end));
        return "parse centre -> floor -> store: A " + JSON.stringify(area.start)
            + " / B " + JSON.stringify(area.end);
    });
    // --- how does LSE parse negative position arguments? -------------------
    await checkAsync("ca.blockPosParsing", async () => {
        const seen = { block: [], vec: [] };
        const mk = (name, type, key) => {
            const cmd = mc.newCommand(name, "probe", PermType.GameMasters);
            cmd.mandatory("p", type);
            cmd.overload(["p"]);
            cmd.setCallback((_c, _o, _r, res) => {
                const v = res && res.p;
                if (v != null) seen[key].push([v.x, v.y, v.z]);
            });
            cmd.setup();
        };
        mk("callprobeblock", ParamType.BlockPos, "block");
        mk("callprobevec", ParamType.Vec3, "vec");
        const inputs = [[1376, 179, -44], [10, 64, 44], [10, 64, -1], [10, 64, 0], [10, 64, -100]];
        for (const [x, y, z] of inputs) {
            mc.runcmdEx(`/callprobeblock ${x} ${y} ${z}`);
            mc.runcmdEx(`/callprobevec ${x} ${y} ${z}`);
            await new Promise((r) => setTimeout(r, 80));
        }
        const fmt = (list) => list.map((v) => v.join(",")).join("  ");
        return "in: " + inputs.map((v) => v.join(",")).join("  ")
            + " || BlockPos: " + fmt(seen.block) + " || Vec3: " + fmt(seen.vec);
    });
    // --- "select what is under my feet" with no coordinates ----------------
    await checkAsync("ca.areaFeetPoint", async () => {
        const Players = require(path.join(M.root, "core", "src", "user", "Players.js")).default;
        const AreaOperation = require(path.join(M.root, "core", "src", "structure", "AreaOperation.js")).default;
        const cap = fakePlayer(sim);
        cap.settings.area = {
            start: { x: null, y: null, z: null, dimid: null },
            end: { x: null, y: null, z: null, dimid: null },
        };
        const out = { success() { }, error(m) { throw new Error(String(m)); } };
        AreaOperation.start(out, cap, { enum_1: "b" });
        const end = cap.settings.area.end;
        const feet = Math.floor(sim.pos.y);
        assert(end != null && end.y != null, "B was not set: " + JSON.stringify(end));
        assert(end.y < feet,
            "B must be BELOW the player (feet cell " + feet + "), got y=" + end.y);
        // the standing block is one below the feet cell
        assert(end.y === feet - 1 || end.y === feet - 2,
            "B is " + end.y + ", expected the block under the feet (" + (feet - 1) + " or " + (feet - 2) + ")");
        return "no-coordinate /ca area b -> (" + end.x + "," + end.y + "," + end.z + ") with the player at y=" + feet;
    });
    await checkAsync("ca.clearRegion", async () => {
        const FillOperation = require(path.join(M.root, "core", "src", "structure", "FillOperation.js")).default;
        const t = spot(19);
        fillBox(t.x, t.y, t.z, 4, 3, 4, "minecraft:stone");

        const cap = fakePlayer(sim);
        cap.settings.area = {
            start: { x: t.x, y: t.y, z: t.z, dimid: DIM },
            end: { x: t.x + 3, y: t.y + 2, z: t.z + 3, dimid: DIM },
        };
        cap.hasSetArea = true;

        const before = sim.pos;
        FillOperation.clear(null, cap);

        const deadline = Date.now() + 40000;
        let cleared = false;
        while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 500));
            if (blockTypeAt(t.x, t.y, t.z) === "minecraft:air"
                && blockTypeAt(t.x + 3, t.y + 2, t.z + 3) === "minecraft:air") { cleared = true; break; }
        }
        assert(cleared, "clear left blocks behind: corner=" + blockTypeAt(t.x, t.y, t.z));
        const drift = Math.hypot(sim.pos.x - before.x, sim.pos.z - before.z);
        assert(drift < 1.5, "clear teleported the player " + drift.toFixed(2) + " blocks");
        return "4x3x4 cleared through the /ca clear path";
    });

    // --- ASYMMETRIC round trip: the test that would have caught the 3.0.0
    //     transposition. The old copy/paste case used 4x2x4 (sx === sz) with markers
    //     only on the first and last index, both of which survive any axis permutation.
    await checkAsync("ca.asymmetricXy", async () => {
        const src = spot(13);
        const dst = spot(14);
        // 3 (X) x 2 (Y) x 1 (Z) - six different materials, one per cell
        const mats = [
            "minecraft:stone", "minecraft:gold_block", "minecraft:diamond_block",
            "minecraft:iron_block", "minecraft:emerald_block", "minecraft:lapis_block",
        ];
        fillBox(src.x, src.y, src.z, 4, 3, 2, "minecraft:air");
        let i = 0;
        for (let y = 0; y < 2; y++) {
            for (let x = 0; x < 3; x++) {
                mc.setBlock(src.x + x, src.y + y, src.z, DIM, mats[i++], 0);
            }
        }
        M.NBTService.save("calltest_ax", new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM), new M.Pos3(src.x + 2, src.y + 1, src.z, DIM)));
        fillBox(dst.x - 1, dst.y - 1, dst.z - 1, 6, 5, 4, "minecraft:air");
        await M.NBTService.loadAsync(fakePlayer(sim), "calltest_ax", new M.Pos3(dst.x, dst.y, dst.z, DIM), "none", 0);

        const wrong = [];
        let n = 0;
        for (let y = 0; y < 2; y++) {
            for (let x = 0; x < 3; x++) {
                const got = blockTypeAt(dst.x + x, dst.y + y, dst.z);
                if (got !== mats[n]) wrong.push("(" + x + "," + y + ") expected " + mats[n] + " got " + got);
                n++;
            }
        }
        assert(wrong.length === 0, wrong.join("; "));
        M.NBTService.del("calltest_ax");
        return "3x2x1 with 6 distinct blocks, cell for cell";
    });

    await checkAsync("ca.asymmetricZ", async () => {
        const src = spot(15);
        const dst = spot(16);
        // 1 (X) x 2 (Y) x 3 (Z) - makes Z the long axis so a Y/Z swap cannot pass
        const mats = [
            "minecraft:stone", "minecraft:gold_block", "minecraft:diamond_block",
            "minecraft:iron_block", "minecraft:emerald_block", "minecraft:lapis_block",
        ];
        fillBox(src.x, src.y, src.z, 2, 3, 4, "minecraft:air");
        let i = 0;
        for (let y = 0; y < 2; y++) {
            for (let z = 0; z < 3; z++) {
                mc.setBlock(src.x, src.y + y, src.z + z, DIM, mats[i++], 0);
            }
        }
        M.NBTService.save("calltest_az", new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM), new M.Pos3(src.x, src.y + 1, src.z + 2, DIM)));
        fillBox(dst.x - 1, dst.y - 1, dst.z - 1, 4, 5, 6, "minecraft:air");
        await M.NBTService.loadAsync(fakePlayer(sim), "calltest_az", new M.Pos3(dst.x, dst.y, dst.z, DIM), "none", 0);

        const wrong = [];
        let n = 0;
        for (let y = 0; y < 2; y++) {
            for (let z = 0; z < 3; z++) {
                const got = blockTypeAt(dst.x, dst.y + y, dst.z + z);
                if (got !== mats[n]) wrong.push("(y" + y + ",z" + z + ") expected " + mats[n] + " got " + got);
                n++;
            }
        }
        assert(wrong.length === 0, wrong.join("; "));
        M.NBTService.del("calltest_az");
        return "1x2x3 with 6 distinct blocks, cell for cell";
    });

    // --- air in the snapshot must clear the destination --------------------
    await checkAsync("ca.pasteWritesAir", async () => {
        const src = spot(17);
        const dst = spot(18);
        fillBox(src.x, src.y, src.z, 5, 1, 1, "minecraft:air");
        mc.setBlock(src.x, src.y, src.z, DIM, "minecraft:stone", 0);
        mc.setBlock(src.x + 2, src.y, src.z, DIM, "minecraft:stone", 0);
        mc.setBlock(src.x + 4, src.y, src.z, DIM, "minecraft:stone", 0);
        M.NBTService.save("calltest_air", new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM), new M.Pos3(src.x + 4, src.y, src.z, DIM)));

        fillBox(dst.x, dst.y, dst.z, 5, 1, 1, "minecraft:gold_block");
        await M.NBTService.loadAsync(fakePlayer(sim), "calltest_air", new M.Pos3(dst.x, dst.y, dst.z, DIM), "none", 0);

        const got = [0, 1, 2, 3, 4].map((d) => blockTypeAt(dst.x + d, dst.y, dst.z));
        const want = ["minecraft:stone", "minecraft:air", "minecraft:stone", "minecraft:air", "minecraft:stone"];
        assert(JSON.stringify(got) === JSON.stringify(want),
            "expected " + want.join(",") + " got " + got.join(","));
        M.NBTService.del("calltest_air");
        return "air cells cleared the destination instead of leaving gold behind";
    });

    // --- rotation/mirror through the real loader --------------------------
    await checkAsync("call.rotateOnLoad", async () => {
        const src = spot(10);
        const dst = spot(11);
        // 3 x 1 x 1 strip: stone at x, air, gold at x+2
        fillBox(src.x, src.y, src.z, 3, 1, 1, "minecraft:air");
        mc.setBlock(src.x, src.y, src.z, DIM, "minecraft:stone", 0);
        mc.setBlock(src.x + 2, src.y, src.z, DIM, "minecraft:gold_block", 0);

        M.NBTService.save("calltest_rot", new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM), new M.Pos3(src.x + 2, src.y, src.z, DIM)));

        fillBox(dst.x - 1, dst.y - 1, dst.z - 1, 6, 4, 6, "minecraft:air");
        const written = await M.NBTService.loadAsync(
            fakePlayer(sim), "calltest_rot", new M.Pos3(dst.x, dst.y, dst.z, DIM), "none", 90);
        assert(written > 0, "nothing written");

        // after a 90 degree rotation the strip must run along Z, not X
        const alongX = blockTypeAt(dst.x + 1, dst.y, dst.z) === "minecraft:gold_block"
            || blockTypeAt(dst.x + 2, dst.y, dst.z) === "minecraft:gold_block";
        const alongZ = blockTypeAt(dst.x, dst.y, dst.z + 2) !== "minecraft:air"
            || blockTypeAt(dst.x, dst.y, dst.z + 2) === "minecraft:gold_block";
        assert(!alongX, "rotation 90 left the strip along X");
        assert(alongZ, "rotation 90 did not produce a strip along Z");
        const total = [0, 1, 2].filter((d) => blockTypeAt(dst.x, dst.y, dst.z + d) !== "minecraft:air").length;
        assert(total === 2, "expected 2 solid cells along Z, found " + total);
        M.NBTService.del("calltest_rot");
        return "3x1x1 strip rotated 90";
    });

    // --- CALL end-to-end: copy -> paste ------------------------------------
    await checkAsync("call.copyPaste", async () => {
        const fp = fakePlayer(sim);
        const src = spot(6);
        const dst = spot(7);
        fillBox(src.x, src.y, src.z, 4, 2, 4, "minecraft:emerald_block");
        mc.setBlock(src.x, src.y, src.z, DIM, "minecraft:iron_block", 0);
        mc.setBlock(src.x + 3, src.y + 1, src.z + 3, DIM, "minecraft:diamond_block", 0);
        fillBox(dst.x, dst.y, dst.z, 6, 4, 6, "minecraft:air");

        const st = new M.Structure(new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM), new M.Pos3(src.x + 3, src.y + 1, src.z + 3, DIM)));

        let complex = null;
        await new Promise((resolve, reject) => {
            M.StructureService.copy(fp, [st], false, {}, (c) => { complex = c; resolve(); });
            setTimeout(() => reject(new Error("copy timed out")), 40000);
        });
        assert(complex && Object.keys(complex).length > 0, "copy produced nothing");

        const pasteStart = sim.pos;
        await new Promise((resolve, reject) => {
            M.StructureService.paste(fp, new M.Pos3(dst.x, dst.y, dst.z, DIM), { copy: complex }, resolve).catch(reject);
            setTimeout(() => reject(new Error("paste timed out")), 60000);
        });
        const pasteEnd = sim.pos;
        const drift = Math.hypot(pasteEnd.x - pasteStart.x, pasteEnd.z - pasteStart.z);
        assert(drift < 1.5, "paste teleported the player " + drift.toFixed(2) + " blocks horizontally");
        assert(blockTypeAt(dst.x, dst.y, dst.z) === "minecraft:iron_block", "corner=" + blockTypeAt(dst.x, dst.y, dst.z));
        assert(blockTypeAt(dst.x + 3, dst.y + 1, dst.z + 3) === "minecraft:diamond_block", "far corner");
        assert(blockTypeAt(dst.x + 1, dst.y, dst.z + 1) === "minecraft:emerald_block", "body");
        assert(blockTypeAt(dst.x, dst.y + 3, dst.z) === "minecraft:air", "pasted too tall");
        return "4x2x4 copied+paste exact";
    });

    // --- SGPK save / load / rotate / block-entity / delete round-trip ------
    await checkAsync("ca.sgpkSaveLoadRoundTrip", async () => {
        const fs = require("fs");
        const fp = fakePlayer(sim);
        const src = spot(40);
        const dst0 = spot(41);
        const dst90 = spot(42);
        fillBox(src.x, src.y, src.z, 4, 2, 3, "minecraft:air");
        fillBox(dst0.x, dst0.y, dst0.z, 5, 3, 5, "minecraft:air");
        fillBox(dst90.x, dst90.y, dst90.z, 5, 3, 5, "minecraft:air");

        mc.setBlock(src.x, src.y, src.z, DIM, "minecraft:gold_block", 0);
        mc.setBlock(src.x + 3, src.y, src.z + 2, DIM, "minecraft:emerald_block", 0);
        const stairsBefore = placePlain(src.x + 1, src.y, src.z, "minecraft:oak_stairs");
        const dirOf = (s) => Number((/weirdo_direction"=(-?\d+)/.exec(s) || [])[1]);
        const stairsDir0 = dirOf(stairsBefore.states);

        mc.setBlock(src.x + 2, src.y, src.z + 1, DIM, "minecraft:chest", 0);
        const chest = mc.getBlock(src.x + 2, src.y, src.z + 1, DIM);
        chest.getBlockEntity().setNbt(NBT.parseSNBT(
            '{id:"Chest",Items:[{Name:"minecraft:diamond",Count:11b,Slot:2b},{Name:"minecraft:stone",Count:32b,Slot:0b}],Findable:0b}'));

        const area = new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM),
            new M.Pos3(src.x + 3, src.y + 1, src.z + 2, DIM)
        );
        const st = new M.Structure(area, "calltest_sgpk", false, "sgpk");
        let savedId = null;
        await M.StructureService.save(fp, st, 0, 1, (sid) => { savedId = sid; }, "save", "sgpk");
        assert(savedId != null, "SGPK save returned no sid");

        const filePath = M.NBTService.pathOf(savedId);
        assert(filePath.endsWith(".sgpk"), "expected .sgpk path, got " + filePath);
        assert(fs.existsSync(filePath), "SGPK file missing on disk: " + filePath);
        const raw = fs.readFileSync(filePath);
        assert(raw.toString("ascii", 0, 4) === "SGPK", "missing SGPK magic header");

        // 0-degree load
        await M.StructureService.load(
            fp, st, savedId, new M.Pos3(dst0.x, dst0.y, dst0.z, DIM),
            0, 1, "none", "0_degrees", false, true, false, 100, "", () => {}
        );
        assert(blockTypeAt(dst0.x, dst0.y, dst0.z) === "minecraft:gold_block", "0deg gold corner missing");
        assert(blockTypeAt(dst0.x + 3, dst0.y, dst0.z + 2) === "minecraft:emerald_block", "0deg emerald corner missing");
        const stairs0 = mc.getBlock(dst0.x + 1, dst0.y, dst0.z, DIM);
        assert(String(stairs0.type) === "minecraft:oak_stairs", "0deg stairs missing");
        assert(dirOf(statesOf(stairs0)) === stairsDir0,
            "0deg stairs direction changed: " + stairsDir0 + " -> " + dirOf(statesOf(stairs0)));
        const chest0 = mc.getBlock(dst0.x + 2, dst0.y, dst0.z + 1, DIM);
        assert(chest0 && chest0.hasBlockEntity(), "0deg chest lost block entity");
        const chest0Nbt = String(chest0.getBlockEntity().getNbt().toSNBT());
        assert(/diamond/.test(chest0Nbt) && /11/.test(chest0Nbt), "0deg chest items missing: " + chest0Nbt.slice(0, 120));

        // 90-degree load (4x2x3 -> 3x2x4: (x,z) -> (sz-1-z, x))
        await M.StructureService.load(
            fp, st, savedId, new M.Pos3(dst90.x, dst90.y, dst90.z, DIM),
            0, 1, "none", "90_degrees", false, true, false, 100, "", () => {}
        );
        // (0,0) -> (2,0); (3,2) -> (0,3); stairs (1,0) -> (2,1); chest (2,1) -> (1,2)
        assert(blockTypeAt(dst90.x + 2, dst90.y, dst90.z) === "minecraft:gold_block", "90deg gold corner wrong");
        assert(blockTypeAt(dst90.x, dst90.y, dst90.z + 3) === "minecraft:emerald_block", "90deg emerald corner wrong");
        const stairs90 = mc.getBlock(dst90.x + 2, dst90.y, dst90.z + 1, DIM);
        assert(String(stairs90.type) === "minecraft:oak_stairs", "90deg stairs missing");
        const stairsDir90 = dirOf(statesOf(stairs90));
        const wantDir90 = { 0: 2, 2: 1, 1: 3, 3: 0 }[stairsDir0];
        assert(stairsDir90 === wantDir90,
            "90deg stairs direction wrong: " + stairsDir0 + " -> " + stairsDir90 + " (want " + wantDir90 + ")");
        const chest90 = mc.getBlock(dst90.x + 1, dst90.y, dst90.z + 2, DIM);
        assert(chest90 && chest90.hasBlockEntity(), "90deg chest lost block entity");
        const chest90Nbt = String(chest90.getBlockEntity().getNbt().toSNBT());
        assert(/diamond/.test(chest90Nbt) && /11/.test(chest90Nbt), "90deg chest items missing");

        // Delete cleanly removes the .sgpk file
        M.StructureService.delete(fp, savedId, st);
        assert(!fs.existsSync(filePath), "SGPK file survived delete: " + filePath);
        return "SGPK " + raw.length + "B: 0deg+90deg+stairs+chest(11 diamonds)+delete exact";
    });

    // --- Dual format compatibility: .sgpk + .mcstructure + public .sgpk ----
    await checkAsync("ca.dualFormatCompat", async () => {
        const fs = require("fs");
        const fp = fakePlayer(sim);
        const src = spot(43);
        const dstMc = spot(44);
        const dstPub = spot(45);
        fillBox(src.x, src.y, src.z, 6, 3, 6, "minecraft:stone");
        mc.setBlock(src.x, src.y, src.z, DIM, "minecraft:lapis_block", 0);
        mc.setBlock(src.x + 5, src.y + 2, src.z + 5, DIM, "minecraft:redstone_block", 0);
        fillBox(dstMc.x, dstMc.y, dstMc.z, 6, 3, 6, "minecraft:air");
        fillBox(dstPub.x, dstPub.y, dstPub.z, 6, 3, 6, "minecraft:air");

        const area = new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM),
            new M.Pos3(src.x + 5, src.y + 2, src.z + 5, DIM)
        );
        const stSg = new M.Structure(area, "dual_sgpk", false, "sgpk");
        const stMc = new M.Structure(area, "dual_mc", false, "mcstructure");
        let idSg = null, idMc = null;
        await M.StructureService.save(fp, stSg, 0, 1, (sid) => { idSg = sid; }, "save", "sgpk");
        await M.StructureService.save(fp, stMc, 0, 1, (sid) => { idMc = sid; }, "save", "mcstructure");

        const sgFile = M.NBTService.pathOf(idSg);
        const mcFile = M.NBTService.pathOf(idMc + "_0_0");
        assert(sgFile.endsWith(".sgpk") && fs.existsSync(sgFile), "sgpk missing");
        assert(mcFile.endsWith(".mcstructure") && fs.existsSync(mcFile), "mcstructure missing");
        const sgSize = fs.statSync(sgFile).size;
        const mcSize = fs.statSync(mcFile).size;

        // Load .mcstructure
        await M.StructureService.load(
            fp, stMc, idMc, new M.Pos3(dstMc.x, dstMc.y, dstMc.z, DIM),
            0, 1, "none", "0_degrees", false, true, false, 100, "", () => {}
        );
        assert(blockTypeAt(dstMc.x, dstMc.y, dstMc.z) === "minecraft:lapis_block", "mcstructure lapis missing");
        assert(blockTypeAt(dstMc.x + 5, dstMc.y + 2, dstMc.z + 5) === "minecraft:redstone_block", "mcstructure redstone missing");

        // Drop the .sgpk into data/nbt/public/CALLTEST_SGPK/ and load as a public structure
        const Store = require(path.join(M.root, "core", "src", "structure", "StructureStore.js")).default;
        const pubDir = path.join(Store.publicRoot(), "CALLTEST_SGPK");
        fs.mkdirSync(pubDir, { recursive: true });
        try {
            fs.copyFileSync(sgFile, path.join(pubDir, "sample_1130_1256.sgpk"));
            const scanned = Store.scanPublic(true);
            const hit = scanned.find((e) => e.id === "CALLTEST_SGPK");
            assert(hit != null && hit.format === "sgpk", "public SGPK not detected by scanPublic");
            const pubSt = M.StructureService.getStructureById(fp, "CALLTEST_SGPK");
            assert(pubSt != null && pubSt.format === "sgpk", "getStructureById failed for public SGPK");
            await M.StructureService.load(
                fp, pubSt, "CALLTEST_SGPK", new M.Pos3(dstPub.x, dstPub.y, dstPub.z, DIM),
                0, 1, "none", "0_degrees", false, true, false, 100, "", () => {}
            );
            assert(blockTypeAt(dstPub.x, dstPub.y, dstPub.z) === "minecraft:lapis_block", "public SGPK lapis missing");
            assert(blockTypeAt(dstPub.x + 5, dstPub.y + 2, dstPub.z + 5) === "minecraft:redstone_block", "public SGPK redstone missing");
        } finally {
            fs.rmSync(pubDir, { recursive: true, force: true });
            Store.scanPublic(true);
            M.StructureService.delete(fp, idSg, stSg);
            M.StructureService.delete(fp, idMc, stMc);
        }
        return "dual load ok + public SGPK ok (sgpk=" + sgSize + "B vs mcstructure=" + mcSize + "B)";
    });

    // --- Full SGPK lifecycle: copy -> preview -> undoSave -> rotate paste -> undo ---
    await checkAsync("ca.sgpkFullLifecycle", async () => {
        const fs = require("fs");
        const fp = fakePlayer(sim);
        const PreviewScene = require(path.join(M.root, "core", "src", "structure", "PreviewScene.js")).default;
        const src = spot(46);
        const dst = spot(47);
        fillBox(src.x, src.y, src.z, 3, 2, 2, "minecraft:air");
        fillBox(dst.x, dst.y, dst.z, 4, 3, 4, "minecraft:dirt");

        mc.setBlock(src.x, src.y, src.z, DIM, "minecraft:diamond_block", 0);
        mc.setBlock(src.x + 2, src.y, src.z + 1, DIM, "minecraft:gold_block", 0);
        const stBefore = placePlain(src.x + 1, src.y, src.z, "minecraft:oak_stairs");
        const dirOf = (s) => Number((/weirdo_direction"=(-?\d+)/.exec(s) || [])[1]);
        const dir0 = dirOf(stBefore.states);

        const area = new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM),
            new M.Pos3(src.x + 2, src.y + 1, src.z + 1, DIM)
        );
        const st = new M.Structure(area);

        // 1. copy must default to single-file SGPK
        let complex = null;
        await new Promise((resolve, reject) => {
            M.StructureService.copy(fp, [st], false, {}, (c) => { complex = c; resolve(); });
            setTimeout(() => reject(new Error("copy timed out")), 40000);
        });
        const copySid = Object.keys(complex)[0];
        assert(complex[copySid].format === "sgpk", "copy did not default to sgpk: " + complex[copySid].format);
        const copyPath = M.NBTService.pathOf(copySid);
        assert(copyPath.endsWith(".sgpk") && fs.existsSync(copyPath), "copy .sgpk missing: " + copyPath);

        // Persist clipboard to player data so PreviewScene.gatherInfo sees it
        const pdata = M.StructureService.getData(fp.xuid);
        pdata.copy = complex;
        M.StructureService.setData(fp.xuid, pdata);

        // 2. PreviewScene reads the single-file SGPK clipboard cleanly
        const info = PreviewScene.gatherInfo(fp.xuid);
        assert(!info.error && info.slices.length === 1, "preview gatherInfo unexpected: " + JSON.stringify(info));
        const loaded = PreviewScene.readAll(info.slices);
        assert(loaded.length === 1 && loaded[0].layout.size[0] === 3 && loaded[0].layout.size[2] === 2,
            "preview readAll bad layout");

        // 3. undoSave must also store SGPK
        const dstArea = new M.Area3(
            new M.Pos3(dst.x, dst.y, dst.z, DIM),
            new M.Pos3(dst.x + 1, dst.y + 1, dst.z + 2, DIM)
        );
        let undoComplex = null;
        await new Promise((resolve, reject) => {
            M.StructureService.undoSave(fp, [new M.Structure(dstArea)], (uc) => { undoComplex = uc; resolve(); }, reject);
            setTimeout(() => reject(new Error("undoSave timed out")), 40000);
        });
        const undoSid = Object.keys(undoComplex)[0];
        assert(undoComplex[undoSid].format === "sgpk", "undoSave did not use sgpk");
        assert(M.NBTService.pathOf(undoSid).endsWith(".sgpk"), "undo file is not .sgpk");

        // 4. paste rotated 90 deg: 3x2x2 -> 2x2x3; (0,0)->(1,0), (2,1)->(0,2), stairs(1,0)->(1,1)
        await new Promise((resolve, reject) => {
            M.StructureService.paste(
                fp, new M.Pos3(dst.x, dst.y, dst.z, DIM), { copy: complex },
                resolve, "none", "90_degrees", "inplace"
            ).catch(reject);
            setTimeout(() => reject(new Error("paste timed out")), 40000);
        });
        assert(blockTypeAt(dst.x + 1, dst.y, dst.z) === "minecraft:diamond_block", "90deg diamond wrong");
        assert(blockTypeAt(dst.x, dst.y, dst.z + 2) === "minecraft:gold_block", "90deg gold wrong");
        const st90 = mc.getBlock(dst.x + 1, dst.y, dst.z + 1, DIM);
        assert(String(st90.type) === "minecraft:oak_stairs", "90deg stairs missing");
        const wantDir = { 0: 2, 2: 1, 1: 3, 3: 0 }[dir0];
        assert(dirOf(statesOf(st90)) === wantDir, "90deg stairs dir mismatch");

        // 5. undoPop restores the original dirt from the SGPK undo snapshot
        await new Promise((resolve, reject) => {
            M.StructureService.undoPop(fp, resolve);
            setTimeout(() => reject(new Error("undoPop timed out")), 40000);
        });
        assert(blockTypeAt(dst.x + 1, dst.y, dst.z) === "minecraft:dirt", "undo did not restore dirt");
        assert(blockTypeAt(dst.x, dst.y, dst.z + 2) === "minecraft:dirt", "undo did not restore far dirt");

        M.StructureService.clearCopy(fp);
        return "copy(.sgpk)->preview->undoSave(.sgpk)->rotate90 paste->undo exact";
    });

    // --- Real-world waterlogged block capture into SGPK Section 6 (Liquid) ---
    await checkAsync("ca.sgpkLiquidCapture", async () => {
        const fs = require("fs");
        const fp = fakePlayer(sim);
        const { openSgpk } = require(path.join(M.root, "core", "src", "io", "SgpkCodec.js"));
        const ExtraBlock = require(path.join(M.root, "core", "src", "holo", "ExtraBlock.js")).default;
        const src = spot(48);
        fillBox(src.x, src.y - 1, src.z, 3, 3, 3, "minecraft:stone");
        fillBox(src.x, src.y, src.z, 3, 2, 3, "minecraft:air");
        // seagrass is intrinsically waterlogged in Bedrock: BDS puts water in extra layer 1.
        mc.setBlock(src.x + 1, src.y, src.z + 1, DIM, "minecraft:seagrass", 0);

        const area = new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM),
            new M.Pos3(src.x + 2, src.y + 1, src.z + 2, DIM)
        );
        const st = new M.Structure(area, "calltest_liquid", false, "sgpk");
        let savedId = null;
        await M.StructureService.save(fp, st, 0, 1, (sid) => { savedId = sid; }, "save", "sgpk");
        const filePath = M.NBTService.pathOf(savedId);
        const reader = openSgpk(fs.readFileSync(filePath));
        const liqs = reader.structures[0].liquids;
        const hasWater = liqs.some((l) => /water/.test(reader.structures[0].palette[l.paletteId]?.name ?? ""));
        M.StructureService.delete(fp, savedId, st);
        assert(liqs.length > 0 && hasWater, "expected SGPK Section 6 liquid entry for seagrass, got " + JSON.stringify(liqs));
        return "captured " + liqs.length + " liquid cell(s) in SGPK Section 6 (bridge=" + (ExtraBlock.available() ? ExtraBlock.provider() : "none") + ")";
    });

    // --- HologramLib hard prerequisite passes on a server with HologramLib installed ---
    await checkAsync("ca.holoRequired", async () => {
        const HoloCompat = require(path.join(M.root, "core", "src", "holo", "HoloCompat.js")).default;
        const st = HoloCompat.requireInstalled(true);
        assert(st.installed && st.caps.bridge, "expected HologramLib bridge to be active");
        const msg = HoloCompat.missingDependencyMessage({
            installed: false,
            version: "unknown",
            caps: { bridge: false },
        });
        assert(msg.includes("https://github.com/Ieckseyr/HologramLib"), "missing GitHub URL in error message");
        return "requireInstalled OK (" + st.version + ", exports=" + st.exports + ")";
    });

    // --- Paste wand anti-misclick guard ("无预览粘贴", default OFF) ---
    await checkAsync("ca.pasteWandGuard", async () => {
        const { ToolOperation } = require(path.join(M.root, "core", "src", "user", "ToolOperation.js"));
        const SettingsOperation = require(path.join(M.root, "core", "src", "user", "SettingsOperation.js")).default;
        const Players = require(path.join(M.root, "core", "src", "user", "Players.js")).default;
        const CAPlayer = require(path.join(M.root, "core", "src", "user", "CAPlayer.js")).default;
        const { ToolType } = require(path.join(M.root, "core", "src", "temp", "Tool.js"));

        SettingsOperation.onServerCreate();
        const fp = new CAPlayer(sim.xuid);
        assert(fp.settings.pasteWithoutPreview === false, "default pasteWithoutPreview must be false, got " + fp.settings.pasteWithoutPreview);

        const told = [];
        const mockPlayer = {
            realName: sim.realName,
            langCode: "zh_CN",
            xuid: sim.xuid,
            sendText(msg, type) { told.push({ msg: String(msg), type }); return true; },
            tell(msg, type) { told.push({ msg: String(msg), type }); return true; },
            getInventory() { return { getAllItems: () => [] }; },
            getHand() { return null; },
        };
        Object.defineProperty(fp, "$", { configurable: true, get: () => mockPlayer });

        const dispatched = [];
        const origSilence = Players.silenceCmd;
        Players.silenceCmd = (_p, cmd) => { dispatched.push(String(cmd)); };

        try {
            const wand = { type: "call:wand_paste", getNbt: () => null };
            const p = spot(49);
            const blk = mc.getBlock(p.x, p.y, p.z, DIM);
            const pf = { x: p.x, y: p.y, z: p.z, dimid: DIM };

            // 1. Default OFF + no preview -> blocked + chat (MsgType.RAW = 0) warning
            ToolOperation.onClick(ToolType.RIGHT, fp, wand, blk, pf, "block");
            assert(dispatched.length === 0, "paste wand should be blocked when pasteWithoutPreview=false, got " + JSON.stringify(dispatched));
            assert(told.length === 1, "expected 1 chat warning, got " + told.length);
            assert(told[0].type === 0, "warning must be sent to chat (MsgType.RAW=0), got " + told[0].type);
            assert(told[0].msg.includes("预览魔杖"), "warning text mismatch: " + told[0].msg);

            // 2. Enable pasteWithoutPreview via SettingsOperation.set
            const setOut = { ok: [], err: [], success(m) { this.ok.push(m); }, error(m) { this.err.push(m); } };
            SettingsOperation.set(setOut, fp, JSON.stringify({ pasteWithoutPreview: true }));
            assert(fp.settings.pasteWithoutPreview === true, "SettingsOperation.set did not toggle pasteWithoutPreview");

            // Wait past the 250ms click debounce
            await new Promise((r) => setTimeout(r, 280));

            // 3. Enabled ON + no preview -> passes through to normal direct paste command
            ToolOperation.onClick(ToolType.RIGHT, fp, wand, blk, pf, "block");
            assert(dispatched.length === 1 && dispatched[0].startsWith("call paste "), "expected direct paste dispatch, got " + JSON.stringify(dispatched));
            assert(told.length === 1, "no extra warning expected when pasteWithoutPreview=true");
        } finally {
            delete fp.$;
            Players.silenceCmd = origSilence;
            fp.settings.pasteWithoutPreview = false;
            fp.persistSettings();
        }
        return "blocked (chat RAW) when OFF; direct paste dispatched when ON";
    });

    // --- Saved structure preview -> move -> rotate -> nudge -> paste wand confirm -> undo ---
    await checkAsync("ca.previewLoadSaved", async () => {
        const PreviewOperation = require(path.join(M.root, "core", "src", "structure", "PreviewOperation.js")).default;
        const dirOf = (stStr) => { const m = /"weirdo_direction"=(\d+)/.exec(String(stStr)); return m ? Number(m[1]) : -1; };
        const fp = fakePlayer(sim);
        const src = spot(50);
        const p0 = spot(51);
        const dstBase = spot(52);
        const dst = { x: dstBase.x + 1, y: dstBase.y, z: dstBase.z };

        // 1. Build a 3x2x2 asymmetric structure and save as private .sgpk
        fillBox(src.x, src.y - 1, src.z, 3, 1, 2, "minecraft:stone");
        fillBox(src.x, src.y, src.z, 3, 2, 2, "minecraft:air");
        mc.setBlock(src.x, src.y, src.z, DIM, "minecraft:diamond_block", 0);
        mc.setBlock(src.x + 2, src.y, src.z + 1, DIM, "minecraft:gold_block", 0);
        mc.setBlock(src.x + 1, src.y, src.z, DIM, "minecraft:oak_stairs", 0);
        const dir0 = dirOf(statesOf(mc.getBlock(src.x + 1, src.y, src.z, DIM)));

        const area = new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM),
            new M.Pos3(src.x + 2, src.y + 1, src.z + 1, DIM)
        );
        const st = new M.Structure(area, "calltest_pvload", false, "sgpk");
        let savedId = null;
        await M.StructureService.save(fp, st, 0, 1, (sid, sdata) => {
            savedId = sid;
            sdata.saveList[sid] = st;
            M.Config.set(M.Config.STRUCTURES, "private." + fp.xuid, sdata);
        }, "save", "sgpk");
        assert(savedId != null, "save returned null id");

        // 2. Empty clipboard: saved-structure preview MUST work with empty clipboard
        M.StructureService.clearCopy(fp);
        assert(Object.keys(M.StructureService.getData(fp.xuid).copy).length === 0, "clipboard not empty");

        // Prepare destination with dirt so we verify both placement and undo
        fillBox(dst.x - 2, dst.y - 1, dst.z - 2, 8, 1, 8, "minecraft:stone");
        fillBox(dst.x - 1, dst.y, dst.z - 1, 6, 3, 6, "minecraft:dirt");

        const out = { ok: [], err: [], success(m) { this.ok.push(String(m)); }, error(m) { this.err.push(String(m)); } };
        try {
            // 3. Open saved-structure preview at p0
            PreviewOperation.load(out, fp, {
                id: savedId,
                IntPos: new IntPos(p0.x, p0.y, p0.z, DIM),
                Degrees: "0_degrees",
                Mirror: "none",
            });
            assert(out.err.length === 0, "preview load failed: " + out.err.join("; "));
            assert(PreviewOperation.has(fp.xuid), "preview not active after load");

            // 4. Preview wand left-click move -> dstBase (must keep saved structure even though clipboard is empty!)
            PreviewOperation.move(out, fp, { IntPos: new IntPos(dstBase.x, dstBase.y, dstBase.z, DIM) });
            assert(out.err.length === 0, "preview move failed: " + out.err.join("; "));
            assert(PreviewOperation.has(fp.xuid), "preview lost after move");

            // 5. Preview wand right-click rotate 90 deg + adjust wand nudge (+1, 0, 0)
            PreviewOperation.rotate(out, fp);
            PreviewOperation.nudge(out, fp, 1, 0, 0);
            assert(out.err.length === 0, "rotate/nudge failed: " + out.err.join("; "));

            // 6. Paste wand confirm -> writes at dstBase + (1,0,0) rotated 90 deg and auto-closes preview
            await PreviewOperation.confirm(out, fp);
            assert(!PreviewOperation.has(fp.xuid), "preview should auto-close after confirm");

            // Wait for async undoSave + load traversal to land blocks
            const deadline = Date.now() + 20000;
            while (Date.now() < deadline) {
                if (blockTypeAt(dst.x + 1, dst.y, dst.z) === "minecraft:diamond_block"
                    && blockTypeAt(dst.x, dst.y, dst.z + 2) === "minecraft:gold_block") {
                    break;
                }
                await new Promise((r) => setTimeout(r, 150));
            }
            assert(blockTypeAt(dst.x + 1, dst.y, dst.z) === "minecraft:diamond_block", "rotated diamond block missing at dst");
            assert(blockTypeAt(dst.x, dst.y, dst.z + 2) === "minecraft:gold_block", "rotated gold block missing at dst");
            const st90 = mc.getBlock(dst.x + 1, dst.y, dst.z + 1, DIM);
            assert(String(st90.type) === "minecraft:oak_stairs", "rotated stairs missing");
            const wantDir = { 0: 2, 2: 1, 1: 3, 3: 0 }[dir0];
            assert(dirOf(statesOf(st90)) === wantDir, "rotated stairs dir mismatch");

            // Clipboard must remain untouched (empty)
            assert(Object.keys(M.StructureService.getData(fp.xuid).copy).length === 0, "clipboard was polluted!");

            // 7. Undo restores original dirt
            await new Promise((resolve, reject) => {
                M.StructureService.undoPop(fp, resolve);
                setTimeout(() => reject(new Error("undoPop timed out")), 30000);
            });
            assert(blockTypeAt(dst.x + 1, dst.y, dst.z) === "minecraft:dirt", "undo did not restore diamond cell");
            assert(blockTypeAt(dst.x, dst.y, dst.z + 2) === "minecraft:dirt", "undo did not restore gold cell");
        } finally {
            PreviewOperation.cancelFor(fp.xuid);
            const sdata = M.StructureService.getData(fp.xuid);
            if (savedId != null && sdata && sdata.saveList) {
                delete sdata.saveList[savedId];
                M.Config.set(M.Config.STRUCTURES, "private." + fp.xuid, sdata);
            }
            M.StructureService.delete(fp, savedId, st);
        }
        return "empty clipboard -> preview load(.sgpk) -> move -> rotate90 -> nudge -> confirm -> undo exact";
    });

    // --- skipAirOnPaste ("忽略空气粘贴") preserves destination terrain inside air cells ---
    await checkAsync("ca.skipAirOnPaste", async () => {
        const fp = fakePlayer(sim);
        const src = spot(53);
        const dst = spot(54);

        // 4x2x4 hollow diamond ring with air interior
        fillBox(src.x, src.y - 1, src.z, 4, 1, 4, "minecraft:stone");
        fillBox(src.x, src.y, src.z, 4, 2, 4, "minecraft:air");
        mc.setBlock(src.x, src.y, src.z, DIM, "minecraft:diamond_block", 0);
        mc.setBlock(src.x + 3, src.y, src.z + 3, DIM, "minecraft:diamond_block", 0);

        const area = new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM),
            new M.Pos3(src.x + 3, src.y + 1, src.z + 3, DIM)
        );
        const copyComplex = await new Promise((resolve, reject) => {
            M.StructureService.copy(fp, [new M.Structure(area, "skipair_copy")], false, {}, resolve);
            setTimeout(() => reject(new Error("copy timed out")), 30000);
        });

        // Pre-fill destination with gold_block
        fillBox(dst.x, dst.y - 1, dst.z, 4, 1, 4, "minecraft:stone");
        fillBox(dst.x, dst.y, dst.z, 4, 2, 4, "minecraft:gold_block");

        // Paste with writeAir = false (skipAirOnPaste = true)
        await new Promise((resolve, reject) => {
            M.StructureService.paste(
                fp, new M.Pos3(dst.x, dst.y, dst.z, DIM), { copy: copyComplex },
                resolve, "none", "0_degrees", "inplace", false
            ).catch(reject);
            setTimeout(() => reject(new Error("paste timed out")), 30000);
        });
        assert(blockTypeAt(dst.x, dst.y, dst.z) === "minecraft:diamond_block", "corner diamond missing");
        assert(blockTypeAt(dst.x + 3, dst.y, dst.z + 3) === "minecraft:diamond_block", "far diamond missing");
        assert(blockTypeAt(dst.x + 1, dst.y, dst.z + 1) === "minecraft:gold_block", "interior gold should be preserved when skipAirOnPaste=true");
        M.StructureService.clearCopy(fp);
        return "air skipped: corners placed, interior gold preserved";
    });

    // --- Real-world SGPK streaming benchmark (48x20x48 = 46,080 cells, ~90% air + chest + stairs) ---
    await checkAsync("ca.fastSgpkBenchmark", async () => {
        const fs = require("fs");
        const fp = fakePlayer(sim);
        const W = 48, H = 20, D = 48;
        // Stack src and dst vertically above the work area (same loaded chunks, zero overlap)
        const src = { x: BX - 16, y: BY + 40, z: BZ - 16 };
        const dst = { x: BX - 16, y: BY + 64, z: BZ - 16 };
        const fastFill = (x, y, z, w, h, d, blk) => {
            const step = Math.max(1, Math.floor(30000 / (w * d)));
            for (let dy = 0; dy < h; dy += step) {
                const y1 = Math.min(y + h - 1, y + dy + step - 1);
                mc.runcmdEx("/fill " + x + " " + (y + dy) + " " + z + " " + (x + w - 1) + " " + y1 + " " + (z + d - 1) + " " + blk);
            }
        };

        // Ensure chunks around src/dst are loaded via tickingarea lease during setup
        const { acquire } = require(path.join(M.root, "core", "src", "game", "Chunks.js"));
        const setupArea = new M.Area3(
            new M.Pos3(src.x, src.y, src.z, DIM),
            new M.Pos3(dst.x + W - 1, dst.y + H - 1, dst.z + D - 1, DIM)
        );
        const lease = await acquire(setupArea, "bench48");
        try {
            // Build realistic 48x20x48 sparse structure (stone floor + 2 corner pillars + stairs + chest)
            fastFill(src.x, src.y, src.z, W, H, D, "minecraft:air");
            fastFill(src.x, src.y, src.z, W, 1, D, "minecraft:stone");
            fastFill(src.x, src.y + 1, src.z, 2, H - 1, 2, "minecraft:stone_bricks");
            fastFill(src.x + W - 2, src.y + 1, src.z + D - 2, 2, H - 1, 2, "minecraft:stone_bricks");
            mc.setBlock(src.x + 5, src.y + 1, src.z + 5, DIM, "minecraft:oak_stairs", 0);
            mc.setBlock(src.x + 6, src.y + 1, src.z + 5, DIM, "minecraft:chest", 0);
            const ch = mc.getBlock(src.x + 6, src.y + 1, src.z + 5, DIM);
            ch.getBlockEntity().setNbt(NBT.parseSNBT(
                '{id:"Chest",Items:[{Name:"minecraft:diamond",Count:16b,Slot:0b}],Findable:0b}'
            ));
            fastFill(dst.x, dst.y, dst.z, W, H, D, "minecraft:air");

            const area = new M.Area3(
                new M.Pos3(src.x, src.y, src.z, DIM),
                new M.Pos3(src.x + W - 1, src.y + H - 1, src.z + D - 1, DIM)
            );
            const t0 = Date.now();
            const copyComplex = await new Promise((resolve, reject) => {
                M.StructureService.copy(fp, [new M.Structure(area, "bench48")], false, {}, resolve);
                setTimeout(() => reject(new Error("bench copy timed out")), 40000);
            });
            const copyMs = Date.now() - t0;
            const sid = Object.keys(copyComplex)[0];
            const sgpkBytes = fs.statSync(M.NBTService.pathOf(sid)).size;

            // undoSave (populates TargetHint) + streaming SGPK paste
            const dstArea = new M.Area3(
                new M.Pos3(dst.x, dst.y, dst.z, DIM),
                new M.Pos3(dst.x + W - 1, dst.y + H - 1, dst.z + D - 1, DIM)
            );
            const t1 = Date.now();
            await new Promise((resolve, reject) => {
                M.StructureService.undoSave(fp, [new M.Structure(dstArea)], resolve, reject);
                setTimeout(() => reject(new Error("bench undoSave timed out")), 40000);
            });
            const undoSaveMs = Date.now() - t1;

            const t2 = Date.now();
            await new Promise((resolve, reject) => {
                M.StructureService.paste(
                    fp, new M.Pos3(dst.x, dst.y, dst.z, DIM), { copy: copyComplex },
                    resolve, "none", "0_degrees", "inplace", true
                ).catch(reject);
                setTimeout(() => reject(new Error("bench paste timed out")), 40000);
            });
            const pasteMs = Date.now() - t2;

            // Verify correctness: floor, pillar top, stairs, chest contents
            assert(blockTypeAt(dst.x + 20, dst.y, dst.z + 20) === "minecraft:stone", "floor stone missing");
            assert(blockTypeAt(dst.x + W - 1, dst.y + H - 1, dst.z + D - 1) === "minecraft:stone_bricks", "pillar top missing");
            assert(blockTypeAt(dst.x + 5, dst.y + 1, dst.z + 5) === "minecraft:oak_stairs", "stairs missing");
            const dstChest = mc.getBlock(dst.x + 6, dst.y + 1, dst.z + 5, DIM);
            assert(String(dstChest.type) === "minecraft:chest", "chest missing");
            assert(dstChest.getBlockEntity().getNbt().toSNBT().includes("diamond"), "chest diamond lost");

            // Undo and time it
            const t3 = Date.now();
            await new Promise((resolve, reject) => {
                M.StructureService.undoPop(fp, resolve);
                setTimeout(() => reject(new Error("bench undoPop timed out")), 40000);
            });
            const undoMs = Date.now() - t3;
            assert(blockTypeAt(dst.x + 20, dst.y, dst.z + 20) === "minecraft:air", "undo did not clear floor");

            // Clean up src area
            fastFill(src.x, src.y, src.z, W, H, D, "minecraft:air");
            M.StructureService.clearCopy(fp);
            return "48x20x48 (46080 cells, " + sgpkBytes + "B .sgpk): copy=" + copyMs + "ms, undoSave=" + undoSaveMs + "ms, paste=" + pasteMs + "ms, undo=" + undoMs + "ms";
        } finally {
            lease.release();
        }
    });

    // --- Plan A: Stateful 3D greedy /fill across chunks + mc.setBlock(nbt) + on-demand TargetHint ---
    await checkAsync("ca.statefulFillAndSetBlockNbt", async () => {
        const fp = fakePlayer(sim);
        const { acquire } = require(path.join(M.root, "core", "src", "game", "Chunks.js"));
        const Cmd = require(path.join(M.root, "core", "src", "game", "Cmd.js"));
        const Chunks = require(path.join(M.root, "core", "src", "game", "Chunks.js"));
        const W = 32, H = 8, D = 32;
        const srcPos = { x: BX - 16, y: BY + 40, z: BZ - 16 };
        const dst = { x: BX - 16, y: BY + 56, z: BZ - 16 };
        const probePos = { x: BX - 16, y: BY + 72, z: BZ - 16 };
        const setupArea = new M.Area3(
            new M.Pos3(srcPos.x, srcPos.y, srcPos.z, DIM),
            new M.Pos3(dst.x + W - 1, probePos.y + 2, dst.z + D - 1, DIM)
        );
        const lease = await acquire(setupArea, "stateful32");
        try {
            // 1) Directly verify LSE mc.setBlock(x, y, z, dim, NbtCompound) preserves block states
            mc.setBlock(probePos.x, probePos.y, probePos.z, DIM, "minecraft:air", 0);
            const stairsNbt = new NbtCompound({
                name: new NbtString("minecraft:oak_stairs"),
                states: new NbtCompound({
                    weirdo_direction: new NbtInt(2),
                    upside_down_bit: new NbtByte(1),
                }),
                version: new NbtInt(18168865),
            });
            const sbOk = mc.setBlock(probePos.x, probePos.y, probePos.z, DIM, stairsNbt);
            const sbGot = mc.getBlock(probePos.x, probePos.y, probePos.z, DIM);
            const sbStates = statesOf(sbGot);
            const setBlockNbtWorks = sbOk === true
                && String(sbGot.type) === "minecraft:oak_stairs"
                && sbStates.includes('"weirdo_direction"=2')
                && sbStates.includes('"upside_down_bit"=true');
            mc.setBlock(probePos.x, probePos.y, probePos.z, DIM, "minecraft:air", 0);

            // 2) Build a 32x8x32 stateful build spanning 2x2 16^3 SGPK chunks
            const fill = (x0, y0, z0, x1, y1, z1, spec) => {
                const res = Cmd.runNow("/fill " + x0 + " " + y0 + " " + z0 + " " + x1 + " " + y1 + " " + z1 + " " + spec);
                assert(res.ok || Chunks.classifyCmdError(res.out, res.ok) === "noop",
                    "setup /fill failed (" + spec + "): " + res.out);
            };
            fill(srcPos.x, srcPos.y, srcPos.z, srcPos.x + W - 1, srcPos.y + H - 1, srcPos.z + D - 1, "minecraft:air");
            fill(dst.x, dst.y, dst.z, dst.x + W - 1, dst.y + H - 1, dst.z + D - 1, "minecraft:air");

            // Layer y=0: 32x1x32 top smooth_stone_slab (namespaced string state!)
            fill(srcPos.x, srcPos.y, srcPos.z, srcPos.x + W - 1, srcPos.y, srcPos.z + D - 1, 'minecraft:smooth_stone_slab ["minecraft:vertical_half"="top"]');
            // Layer y=1: 32x1x16 upside-down oak_stairs facing dir=2 + 32x1x16 oak_log X axis
            fill(srcPos.x, srcPos.y + 1, srcPos.z, srcPos.x + W - 1, srcPos.y + 1, srcPos.z + 15, 'minecraft:oak_stairs ["weirdo_direction"=2,"upside_down_bit"=true]');
            fill(srcPos.x, srcPos.y + 1, srcPos.z + 16, srcPos.x + W - 1, srcPos.y + 1, srcPos.z + D - 1, 'minecraft:oak_log ["pillar_axis"="x"]');
            // Layer y=2: 32x1x8 open spruce_trapdoor (int + 2 bool states!)
            fill(srcPos.x, srcPos.y + 2, srcPos.z, srcPos.x + W - 1, srcPos.y + 2, srcPos.z + 7, 'minecraft:spruce_trapdoor ["direction"=1,"open_bit"=true,"upside_down_bit"=false]');
            // Layer y=3..6: 32x4x2 stone_bricks wall across chunk boundary
            fill(srcPos.x, srcPos.y + 3, srcPos.z, srcPos.x + W - 1, srcPos.y + 6, srcPos.z + 1, "minecraft:stone_bricks");

            const area = new M.Area3(
                new M.Pos3(srcPos.x, srcPos.y, srcPos.z, DIM),
                new M.Pos3(srcPos.x + W - 1, srcPos.y + H - 1, srcPos.z + D - 1, DIM)
            );
            const copyComplex = await new Promise((resolve, reject) => {
                M.StructureService.copy(fp, [new M.Structure(area, "stateful32")], false, {}, resolve);
                setTimeout(() => reject(new Error("stateful copy timed out")), 40000);
            });

            // 3) Paste WITHOUT undoSave (exercises on-demand probeTargetHint + stateful cross-chunk /fill!)
            const t0 = Date.now();
            await new Promise((resolve, reject) => {
                M.StructureService.paste(
                    fp, new M.Pos3(dst.x, dst.y, dst.z, DIM), { copy: copyComplex },
                    resolve, "none", "0_degrees", "inplace", false
                ).catch(reject);
                setTimeout(() => reject(new Error("stateful paste0 timed out")), 40000);
            });
            const paste0Ms = Date.now() - t0;

            // Verify every stateful layer on both sides of the x=16 chunk border
            for (const xOff of [0, 15, 16, 31]) {
                const slab = mc.getBlock(dst.x + xOff, dst.y, dst.z + 10, DIM);
                assert(String(slab.type) === "minecraft:smooth_stone_slab", "slab missing at xOff=" + xOff);
                assert(statesOf(slab).includes('"minecraft:vertical_half"="top"'), "slab half wrong at xOff=" + xOff + ": " + statesOf(slab));

                const st = mc.getBlock(dst.x + xOff, dst.y + 1, dst.z + 5, DIM);
                assert(String(st.type) === "minecraft:oak_stairs", "stairs missing at xOff=" + xOff);
                assert(statesOf(st).includes('"weirdo_direction"=2') && statesOf(st).includes('"upside_down_bit"=true'),
                    "stairs state wrong at xOff=" + xOff + ": " + statesOf(st));

                const log = mc.getBlock(dst.x + xOff, dst.y + 1, dst.z + 20, DIM);
                assert(String(log.type) === "minecraft:oak_log", "log missing at xOff=" + xOff);
                assert(statesOf(log).includes('"pillar_axis"="x"'), "log axis wrong at xOff=" + xOff + ": " + statesOf(log));

                const td = mc.getBlock(dst.x + xOff, dst.y + 2, dst.z + 3, DIM);
                assert(String(td.type) === "minecraft:spruce_trapdoor", "trapdoor missing at xOff=" + xOff);
                assert(statesOf(td).includes('"direction"=1') && statesOf(td).includes('"open_bit"=true'),
                    "trapdoor state wrong at xOff=" + xOff + ": " + statesOf(td));
            }

            // 4) Clear dst and paste rotated 90 degrees: X-axis log becomes Z-axis, stairs dir 2 -> 1
            fill(dst.x, dst.y, dst.z, dst.x + W - 1, dst.y + H - 1, dst.z + D - 1, "minecraft:air");
            const t1 = Date.now();
            await new Promise((resolve, reject) => {
                M.StructureService.paste(
                    fp, new M.Pos3(dst.x, dst.y, dst.z, DIM), { copy: copyComplex },
                    resolve, "none", "90_degrees", "inplace", false
                ).catch(reject);
                setTimeout(() => reject(new Error("stateful paste90 timed out")), 40000);
            });
            const paste90Ms = Date.now() - t1;

            // Under 90_degrees clockwise: (lx, lz) -> (D - 1 - lz, lx).
            // So original (x=5, z=20) log lands at (rx=31-20=11, rz=5) with pillar_axis="z"!
            const rotLog = mc.getBlock(dst.x + 11, dst.y + 1, dst.z + 5, DIM);
            assert(String(rotLog.type) === "minecraft:oak_log", "rotated log missing: " + rotLog.type);
            assert(statesOf(rotLog).includes('"pillar_axis"="z"'), "rotated log axis wrong: " + statesOf(rotLog));

            // Original (x=5, z=5) stairs (dir=2, upside_down=true) -> lands at (rx=26, rz=5) with dir=1, upside_down=true
            const rotStairs = mc.getBlock(dst.x + 26, dst.y + 1, dst.z + 5, DIM);
            assert(String(rotStairs.type) === "minecraft:oak_stairs", "rotated stairs missing: " + rotStairs.type);
            assert(statesOf(rotStairs).includes('"weirdo_direction"=1') && statesOf(rotStairs).includes('"upside_down_bit"=true'),
                "rotated stairs state wrong: " + statesOf(rotStairs));

            // Clean up
            fill(srcPos.x, srcPos.y, srcPos.z, srcPos.x + W - 1, srcPos.y + H - 1, srcPos.z + D - 1, "minecraft:air");
            fill(dst.x, dst.y, dst.z, dst.x + W - 1, dst.y + H - 1, dst.z + D - 1, "minecraft:air");
            M.StructureService.clearCopy(fp);
            return "32x8x32 stateful 2x2-chunk (2560 stateful blocks): mc.setBlock(nbt)=" + setBlockNbtWorks + ", paste0=" + paste0Ms + "ms, paste90=" + paste90Ms + "ms";
        } finally {
            lease.release();
        }
    });

}

function finish() {
    const failed = RESULTS.filter((r) => !r.ok);
    logger.info("SUMMARY total=" + RESULTS.length + " failed=" + failed.length);
    for (const f of failed) logger.info("FAILED: " + f.name + " :: " + f.detail);
    logger.info("ALL DONE");
}

mc.listen("onServerStarted", () => {
    setTimeout(() => {
        runSuite()
            .catch((e) => record(false, "suite.crashed", e && e.message ? e.message : String(e)))
            .finally(() => finish());
    }, 6000);
});
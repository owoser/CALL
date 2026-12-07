/**
 * Extra block layer (waterlogged / liquid layer 1) write bridge.
 *
 * LegacyScriptEngine exposes no API for Bedrock's secondary block layer
 * (`BlockSource::setExtraBlock`). SGPK files already capture and round-trip
 * every waterlogged cell in Section 6 (Liquid); this module binds an optional
 * C++ RemoteCall export when available so CALL restores waterlogged blocks
 * automatically without breaking servers that do not have the export yet.
 *
 * Supported RemoteCall signatures (checked in order):
 *   1. HologramLib :: worldSetExtraBlock(x, y, z, dimid, blockName, statesSnbt) -> boolean
 *   2. ExtraBlockBridge :: setExtraBlock(x, y, z, dimid, blockName, statesSnbt) -> boolean
 *   3. CALLNative :: setExtraBlock(x, y, z, dimid, blockName, statesSnbt) -> boolean
 *
 * Pass blockName = "minecraft:air", statesSnbt = "{}" to clear the extra layer.
 */

function debugLog(msg: string): void {
    try {
        // Lazy require so ExtraBlock and HoloCompat remain usable in offline unit tests
        // where LSE globals like JsonConfigFile do not exist.
        const { dbg } = require("../util/Log");
        dbg("extraBlock", msg);
    } catch {
        // headless / unit test
    }
}

/** Serialise palette states as compact SNBT for ExtraBlock.set(). */
export function statesSnbtOf(states: Record<string, { type: number; value: any }> | undefined): string {
    if (states == null) return "{}";
    const keys = Object.keys(states);
    if (keys.length === 0) return "{}";
    const parts: string[] = [];
    for (const key of keys) {
        const st = states[key];
        if (st == null) continue;
        const k = /^[A-Za-z0-9_]+$/.test(key) ? key : JSON.stringify(key);
        if (st.type === 1) parts.push(k + ":" + (Number(st.value) ? "1b" : "0b"));
        else if (st.type === 2) parts.push(k + ":" + (Number(st.value) | 0) + "s");
        else if (st.type === 3) parts.push(k + ":" + (Number(st.value) | 0));
        else if (st.type === 8) parts.push(k + ":" + JSON.stringify(String(st.value ?? "")));
        else parts.push(k + ":" + JSON.stringify(st.value));
    }
    return "{" + parts.join(",") + "}";
}

export type ExtraBlockWriter = (
    x: number,
    y: number,
    z: number,
    dimid: number,
    blockName: string,
    statesSnbt: string
) => boolean;

const CANDIDATES: Array<[string, string]> = [
    ["HologramLib", "worldSetExtraBlock"],
    ["ExtraBlockBridge", "setExtraBlock"],
    ["CALLNative", "setExtraBlock"],
];

let resolved = false;
let boundFn: ExtraBlockWriter | null = null;
let boundProvider = "";
let warnedUnavailable = false;

const counters = {
    written: 0,
    cleared: 0,
    failed: 0,
    skippedNoBridge: 0,
};

function resolve(): ExtraBlockWriter | null {
    if (resolved) return boundFn;
    resolved = true;
    try {
        if (typeof ll === "undefined") return null;
        const g: any = ll as any;
        const hasFn = g.hasExported;
        const importer = g.import ?? g.imports;
        // CRITICAL: LSE's ll.import() returns a stub wrapper even when an export does NOT exist.
        // Without ll.hasExported(ns, name) we would falsely treat a missing bridge as available.
        if (typeof hasFn !== "function" || typeof importer !== "function") return null;
        for (const [ns, name] of CANDIDATES) {
            try {
                if (hasFn.call(ll, ns, name) !== true) continue;
                const fn = importer.call(ll, ns, name);
                if (typeof fn === "function") {
                    boundFn = fn as ExtraBlockWriter;
                    boundProvider = ns + "." + name;
                    return boundFn;
                }
            } catch {
                // try next candidate
            }
        }
    } catch {
        // headless / unit test
    }
    return null;
}

export const ExtraBlock = {
    /** Is a native extra-block layer writer available in this server? */
    available(): boolean {
        return resolve() != null;
    },

    /** Provider label (e.g. "HologramLib.worldSetExtraBlock"), or "" when unavailable. */
    provider(): string {
        resolve();
        return boundProvider;
    },

    /** Write a block (e.g. minecraft:water) into the extra layer at (x, y, z, dimid). */
    set(x: number, y: number, z: number, dimid: number, blockName: string, statesSnbt = "{}"): boolean {
        const fn = resolve();
        if (fn == null) {
            counters.skippedNoBridge++;
            return false;
        }
        try {
            const ok = fn(x | 0, y | 0, z | 0, dimid | 0, String(blockName || "minecraft:air"), String(statesSnbt || "{}")) === true;
            if (ok) {
                if (blockName === "minecraft:air" || blockName === "") counters.cleared++;
                else counters.written++;
            } else {
                counters.failed++;
            }
            return ok;
        } catch {
            counters.failed++;
            return false;
        }
    },

    /** Clear any waterlogged / liquid block in the extra layer at (x, y, z, dimid). */
    clear(x: number, y: number, z: number, dimid: number): boolean {
        return ExtraBlock.set(x, y, z, dimid, "minecraft:air", "{}");
    },

    /** Record liquid cells skipped because no C++ bridge is loaded (logs once under debugMod). */
    noteSkipped(count: number): void {
        if (count <= 0) return;
        counters.skippedNoBridge += count;
        if (!warnedUnavailable) {
            warnedUnavailable = true;
            debugLog("结构含 " + count + " 格含水层（已无损保存在 .sgpk），但当前服务端未检测到 ExtraBlock 写入桥接（如 HologramLib.worldSetExtraBlock），已自动降级为仅写入主层");
        }
    },

    stats(): { available: boolean; provider: string; written: number; cleared: number; failed: number; skippedNoBridge: number } {
        return {
            available: ExtraBlock.available(),
            provider: ExtraBlock.provider(),
            ...counters,
        };
    },

    /** Test helper: inject or reset a mock extra-block writer. */
    _setTestWriter(fn: ExtraBlockWriter | null, label = "test"): void {
        resolved = true;
        boundFn = fn;
        boundProvider = fn != null ? label : "";
        warnedUnavailable = false;
        counters.written = 0;
        counters.cleared = 0;
        counters.failed = 0;
        counters.skippedNoBridge = 0;
    },

    /** Reset discovery cache (e.g. after reload). */
    reset(): void {
        resolved = false;
        boundFn = null;
        boundProvider = "";
        warnedUnavailable = false;
    },
};

export default ExtraBlock;

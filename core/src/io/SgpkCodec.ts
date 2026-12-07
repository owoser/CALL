/**
 * StructGenPack (SGPK) v1.1 pure TypeScript encoder & decoder.
 *
 * Format specification and reference algorithm adapted from Cascatelle/StructGenPack
 * (Copyright (c) 2026 Cascatelle, MIT License). Zero third-party dependencies — relies
 * solely on Node's built-in `zlib` (raw deflate / inflate).
 *
 * Wire layout (little-endian):
 *   +0     Header (64 B): magic "SGPK", major=1, minor=1, headerSize=64, flags,
 *          fileSize (u64), sectionCount (u32), reserved (u32), manifestOffset (u64),
 *          manifestStoredSize (u64), headerCrc (u32 @48), reserved (12 B)
 *   +64    Section Table (40 B * N): type (u32), flags (u32), offset (u64),
 *          storedSize (u64), rawSize (u64), crc32 (u32), reserved (u32)
 *   ...    Raw-deflated section payloads (Manifest=1, Palette=2, Pack=4, Liquid=6, BlockEntity=7)
 *
 * Grid linear index matches Bedrock .mcstructure: x * sizeY * sizeZ + y * sizeZ + z.
 * Palette entry 0 is reserved for the default block (minecraft:air); air cells are stored as -1.
 */

import * as zlib from "zlib";
import { cellIndex } from "./StructureOrder";
import {
    NbtTag,
    NbtTypedValue,
    StructureLayout,
    decodeCompoundTag,
    encodeCompoundTag,
} from "./NbtCodec";

const MAGIC = Buffer.from("SGPK", "ascii");
const VERSION_MAJOR = 1;
const VERSION_MINOR = 1;

/** Wire format version encoded in the SGPK header (major.minor). */
export const SGPK_FORMAT_VERSION = `${VERSION_MAJOR}.${VERSION_MINOR}`;
/** Upstream StructGenPack specification release aligned with this codec. */
export const SGPK_SPEC_RELEASE = "1.2.0";
const HEADER_SIZE = 64;
const SECTION_ENTRY_SIZE = 40;
const CHUNK_SIZE = 16;
const CHUNK_CELLS = CHUNK_SIZE * CHUNK_SIZE * CHUNK_SIZE;
const DEFAULT_PACK_TARGET = 1 << 20; // 1 MiB uncompressed per pack
const FLAT_TRY_LIMIT = 2_000_000;

const SECTION_MANIFEST = 1;
const SECTION_PALETTE = 2;
const SECTION_PACK = 4;
const SECTION_LIQUID = 6;
const SECTION_BLOCK_ENTITY = 7;

const MODE_UNIFORM = 0;
const MODE_BITPACK = 1;
const MODE_RLE = 2;
const MODE_COLUMNS = 3;
const MODE_DEDUP_REF = 4;
const MODE_FLAT = 5;
const MODE_SPARSE = 6;
const MODE_GLOBAL_IDS = 7;

export interface SgpkStateEntry {
    key: string;
    /** NBT scalar tag id: 1=Byte, 3=Int, 8=String (etc.) */
    type: number;
    value: string;
}

export interface SgpkPaletteItem {
    name: string;
    states: SgpkStateEntry[];
}

export interface SgpkLiquidEntry {
    cell: number;
    paletteId: number;
}

export interface SgpkBlockEntity {
    cell: number;
    nbt: Buffer;
}

export interface SgpkStructureInput {
    name: string;
    min: [number, number, number];
    size: [number, number, number];
    /** Entry 0 must be the default block (e.g. minecraft:air). */
    palette: SgpkPaletteItem[];
    /** Full grid in ZYX order (x*sy*sz + y*sz + z); -1 or 0 denotes default/air. */
    grid: Int32Array | number[];
    liquids?: SgpkLiquidEntry[];
    blockEntities?: SgpkBlockEntity[];
}

export interface SgpkStructureRecord {
    name: string;
    min: [number, number, number];
    size: [number, number, number];
    cells: number;
    flags: number;
    chunkCount: number;
    flat?: [number, number];
    chunks: Array<[number, number, number, number, number]>; // [cx, cy, cz, packId, offset]
    palette: SgpkPaletteItem[];
    liquids: SgpkLiquidEntry[];
    blockEntities: SgpkBlockEntity[];
}

export interface SgpkSummary {
    major: number;
    minor: number;
    packCount: number;
    structures: Array<{
        name: string;
        min: [number, number, number];
        size: [number, number, number];
        cells: number;
        chunks: number;
    }>;
    /** Unified bounding size across all structures in the file. */
    totalSize: [number, number, number];
}

export type SgpkEncodeProfile = "fast" | "balanced" | "compact";

export interface SgpkWriteOptions {
    packTarget?: number;
    /**
     * Encoding speed/size trade-off:
     *  - "fast": zlib level 1, O(1) chunk mode pick, skips trial flat compression (for copy/undo/redo)
     *  - "balanced" (default): zlib level 6, full chunk mode search + empty-chunk omission (for save/export)
     *  - "compact": zlib level 9, maximum compression
     */
    profile?: SgpkEncodeProfile;
}

// ------------------------------------------------------------------ CRC32 & FNV

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    CRC_TABLE[n] = c >>> 0;
}

export function crc32(buf: Uint8Array, start = 0, end = buf.length): number {
    let c = 0xffffffff;
    for (let i = start; i < end; i++) {
        c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function fnv1a64Bytes(buf: Uint8Array): bigint {
    let h = 1469598103934665603n;
    const prime = 1099511628211n;
    const mask = 0xffffffffffffffffn;
    for (let i = 0; i < buf.length; i++) {
        h ^= BigInt(buf[i]);
        h = (h * prime) & mask;
    }
    return h;
}

/** FNV-1a64 hash of an Int32 grid (matches StructGenPack conformance expected.json). */
export function fnv1a64Grid(grid: Int32Array | number[]): string {
    let h = 1469598103934665603n;
    const prime = 1099511628211n;
    const mask = 0xffffffffffffffffn;
    for (let i = 0; i < grid.length; i++) {
        const v = grid[i] | 0;
        h = ((h ^ BigInt(v & 0xff)) * prime) & mask;
        h = ((h ^ BigInt((v >>> 8) & 0xff)) * prime) & mask;
        h = ((h ^ BigInt((v >>> 16) & 0xff)) * prime) & mask;
        h = ((h ^ BigInt((v >>> 24) & 0xff)) * prime) & mask;
    }
    return "0x" + h.toString(16).padStart(16, "0");
}

// ------------------------------------------------------------------ primitives

function floorDiv16(v: number): number {
    return Math.floor(v / CHUNK_SIZE);
}

function ceilLog2(n: number): number {
    if (n <= 1) return 1;
    let bits = 0;
    let v = n - 1;
    while (v > 0) {
        bits++;
        v >>>= 1;
    }
    return bits;
}

class ByteWriter {
    private buf: Buffer;
    private len = 0;

    constructor(initial = 256) {
        this.buf = Buffer.allocUnsafe(initial);
    }

    private ensure(extra: number): void {
        const need = this.len + extra;
        if (need <= this.buf.length) return;
        let cap = this.buf.length * 2;
        while (cap < need) cap *= 2;
        const next = Buffer.allocUnsafe(cap);
        this.buf.copy(next, 0, 0, this.len);
        this.buf = next;
    }

    u8(v: number): void {
        this.ensure(1);
        this.buf[this.len++] = v & 0xff;
    }

    u16(v: number): void {
        this.ensure(2);
        this.buf.writeUInt16LE(v & 0xffff, this.len);
        this.len += 2;
    }

    u32(v: number): void {
        this.ensure(4);
        this.buf.writeUInt32LE(v >>> 0, this.len);
        this.len += 4;
    }

    i32(v: number): void {
        this.ensure(4);
        this.buf.writeInt32LE(v | 0, this.len);
        this.len += 4;
    }

    u64(v: number | bigint): void {
        this.ensure(8);
        this.buf.writeBigUInt64LE(typeof v === "bigint" ? v : BigInt(v), this.len);
        this.len += 8;
    }

    varint(v: number): void {
        if (v < 0) throw new Error("SGPK varint cannot be negative: " + v);
        if (v <= 0x7f) {
            this.u8(v);
            return;
        }
        if (v <= 0xffffffff) {
            let n = v >>> 0;
            while (n >= 0x80) {
                this.u8((n & 0x7f) | 0x80);
                n >>>= 7;
            }
            this.u8(n);
            return;
        }
        let bn = BigInt(Math.floor(v));
        while (bn >= 0x80n) {
            this.u8(Number((bn & 0x7fn) | 0x80n));
            bn >>= 7n;
        }
        this.u8(Number(bn));
    }

    str(s: string): void {
        const bytes = Buffer.from(s, "utf8");
        if (bytes.length > 0xffff) throw new Error("SGPK string exceeds 65535 bytes");
        this.u16(bytes.length);
        this.bytes(bytes);
    }

    bytes(b: Uint8Array): void {
        if (b.length === 0) return;
        this.ensure(b.length);
        Buffer.from(b.buffer, b.byteOffset, b.byteLength).copy(this.buf, this.len);
        this.len += b.length;
    }

    packBits(values: Uint16Array | Uint32Array | number[], width: number): void {
        if (width <= 0 || width > 16) throw new Error("SGPK packBits unsupported width: " + width);
        const totalBytes = Math.ceil((values.length * width) / 8);
        this.ensure(totalBytes);
        let acc = 0;
        let bits = 0;
        for (let i = 0; i < values.length; i++) {
            acc |= (values[i] & ((1 << width) - 1)) << bits;
            bits += width;
            while (bits >= 8) {
                this.buf[this.len++] = acc & 0xff;
                acc >>>= 8;
                bits -= 8;
            }
        }
        if (bits > 0) {
            this.buf[this.len++] = acc & 0xff;
        }
    }

    finish(): Buffer {
        return this.buf.subarray(0, this.len);
    }
}

class ByteCursor {
    public pos: number;

    constructor(public readonly buf: Buffer, pos = 0) {
        this.pos = pos;
    }

    remaining(): number {
        return this.buf.length - this.pos;
    }

    private need(n: number): void {
        if (this.pos + n > this.buf.length) throw new Error("SGPK truncated at offset " + this.pos);
    }

    u8(): number {
        this.need(1);
        return this.buf[this.pos++];
    }

    u16(): number {
        this.need(2);
        const v = this.buf.readUInt16LE(this.pos);
        this.pos += 2;
        return v;
    }

    u32(): number {
        this.need(4);
        const v = this.buf.readUInt32LE(this.pos);
        this.pos += 4;
        return v;
    }

    i32(): number {
        this.need(4);
        const v = this.buf.readInt32LE(this.pos);
        this.pos += 4;
        return v;
    }

    u64(): number {
        this.need(8);
        const v = this.buf.readBigUInt64LE(this.pos);
        this.pos += 8;
        return Number(v);
    }

    varint(): number {
        let value = 0;
        let mul = 1;
        for (let i = 0; i < 10; i++) {
            const byte = this.u8();
            value += (byte & 0x7f) * mul;
            if ((byte & 0x80) === 0) return value;
            mul *= 128;
        }
        throw new Error("SGPK varint overflow");
    }

    str(): string {
        const len = this.u16();
        this.need(len);
        const out = this.buf.toString("utf8", this.pos, this.pos + len);
        this.pos += len;
        return out;
    }

    slice(len: number): Buffer {
        this.need(len);
        const out = this.buf.subarray(this.pos, this.pos + len);
        this.pos += len;
        return out;
    }
}

// ------------------------------------------------------------------ detection

/** Fast magic check: does this buffer start with the 4-byte "SGPK" header? */
export function isSgpk(buf: Buffer | Uint8Array): boolean {
    return buf != null && buf.length >= 4
        && buf[0] === 0x53 && buf[1] === 0x47 && buf[2] === 0x50 && buf[3] === 0x4b;
}

// ------------------------------------------------------------------ chunk codec

function encodeChunk(ids: Uint32Array, dx: number, dy: number, dz: number, globalCount: number, fast = false): Buffer {
    const withDims = (mode: number, cap = 64): ByteWriter => {
        const w = new ByteWriter(cap);
        w.u8(mode);
        w.u8(dx);
        w.u8(dy);
        w.u8(dz);
        return w;
    };

    // Mode 0: uniform
    let uniform = true;
    const first = ids[0];
    for (let i = 1; i < ids.length; i++) {
        if (ids[i] !== first) {
            uniform = false;
            break;
        }
    }
    if (uniform) {
        const w = withDims(MODE_UNIFORM, 8);
        w.u32(first);
        return w.finish();
    }

    const local = new Map<number, number>();
    const order: number[] = [];
    const localIds = new Uint16Array(ids.length);
    let transitions = 0;
    let nonDefault = 0;
    for (let i = 0; i < ids.length; i++) {
        const g = ids[i];
        let l = local.get(g);
        if (l === undefined) {
            l = order.length;
            local.set(g, l);
            order.push(g);
        }
        localIds[i] = l;
        if (i !== 0 && l !== localIds[i - 1]) transitions++;
        if (g !== 0) nonDefault++;
    }

    const tableWriter = new ByteWriter(order.length * 3 + 4);
    tableWriter.u16(order.length);
    for (let i = 0; i < order.length; i++) tableWriter.varint(order[i]);
    const tableBytes = tableWriter.finish();

    const asMode = (mode: number, extraCap = 256): ByteWriter => {
        const w = withDims(mode, 4 + tableBytes.length + extraCap);
        w.bytes(tableBytes);
        return w;
    };

    if (fast && nonDefault > 0 && nonDefault <= 64) {
        const w = withDims(MODE_SPARSE, 6 + nonDefault * 4);
        w.u16(nonDefault);
        for (let i = 0; i < ids.length; i++) {
            const g = ids[i];
            if (g !== 0) {
                w.varint(i);
                w.varint(g);
            }
        }
        return w.finish();
    }

    // Mode 1: local palette bitpack (baseline)
    let best: Buffer;
    {
        const bits = ceilLog2(order.length);
        const w = asMode(MODE_BITPACK, Math.ceil((ids.length * bits) / 8) + 2);
        w.u8(bits);
        w.packBits(localIds, bits);
        best = w.finish();
    }
    if (fast) return best;

    // Mode 2: linear RLE
    if (transitions < ids.length / 2) {
        const w = asMode(MODE_RLE, transitions * 3 + 8);
        for (let i = 0; i < ids.length; ) {
            let j = i + 1;
            const cur = localIds[i];
            while (j < ids.length && localIds[j] === cur) j++;
            w.varint(j - i);
            w.varint(cur);
            i = j;
        }
        const cand = w.finish();
        if (cand.length < best.length) best = cand;
    }

    // Mode 3: column RLE
    if (order.length <= 32) {
        const w = asMode(MODE_COLUMNS, dx * dz * 4 + 8);
        for (let z = 0; z < dz; z++) {
            for (let x = 0; x < dx; x++) {
                let y = 0;
                while (y < dy) {
                    const id = localIds[(y * dz + z) * dx + x];
                    let run = 1;
                    while (y + run < dy && localIds[((y + run) * dz + z) * dx + x] === id) run++;
                    w.varint(run);
                    w.varint(id);
                    y += run;
                }
            }
        }
        const cand = w.finish();
        if (cand.length < best.length) best = cand;
    }

    // Mode 6: sparse list
    if (nonDefault <= 16 && nonDefault < ids.length / 8) {
        const w = withDims(MODE_SPARSE, nonDefault * 5 + 8);
        w.u16(nonDefault);
        for (let i = 0; i < ids.length; i++) {
            if (ids[i] === 0) continue;
            w.varint(i);
            w.varint(ids[i]);
        }
        const cand = w.finish();
        if (cand.length < best.length) best = cand;
    }

    // Mode 7: global palette bitpack
    if (order.length >= 8 && globalCount > 1 && globalCount <= 65535 && order.length * 2 >= globalCount) {
        const bits = ceilLog2(globalCount);
        const w = withDims(MODE_GLOBAL_IDS, Math.ceil((ids.length * bits) / 8) + 4);
        w.u8(bits);
        w.packBits(ids, bits);
        const cand = w.finish();
        if (cand.length < best.length) best = cand;
    }

    return best;
}

function encodeFlat(grid: Int32Array | number[], paletteCount: number): Buffer {
    const bits = ceilLog2(paletteCount <= 0 ? 1 : paletteCount);
    const w = new ByteWriter(2 + Math.ceil((grid.length * bits) / 8));
    w.u8(MODE_FLAT);
    w.u8(bits);
    const ids = new Uint16Array(grid.length);
    for (let i = 0; i < grid.length; i++) {
        const v = grid[i];
        ids[i] = v < 0 ? 0 : v & 0xffff;
    }
    w.packBits(ids, bits);
    return w.finish();
}

export type DecodedChunkFast =
    | { uniform: true; uniformId: number; dx: number; dy: number; dz: number }
    | { uniform: false; ids: Uint32Array; dx: number; dy: number; dz: number };

function decodeChunkFastAt(pack: Buffer, offset: number): DecodedChunkFast {
    let pos = offset;
    if (pos >= pack.length) throw new Error("SGPK chunk offset out of range");
    if (pack[pos] === MODE_DEDUP_REF) {
        const c = new ByteCursor(pack, pos + 1);
        pos = c.varint();
        if (pos >= pack.length) throw new Error("SGPK dedup reference out of range");
    }
    const c = new ByteCursor(pack, pos);
    const mode = c.u8();
    const dx = c.u8();
    const dy = c.u8();
    const dz = c.u8();
    if (dx === 0 || dy === 0 || dz === 0 || dx > 16 || dy > 16 || dz > 16) {
        throw new Error("SGPK invalid chunk dims: " + dx + "x" + dy + "x" + dz);
    }
    if (mode === MODE_UNIFORM) {
        return { uniform: true, uniformId: c.u32(), dx, dy, dz };
    }
    const full = decodeChunkAt(pack, pos);
    return { uniform: false, ids: full.ids, dx: full.dx, dy: full.dy, dz: full.dz };
}

function decodeChunkAt(pack: Buffer, offset: number): { ids: Uint32Array; dx: number; dy: number; dz: number } {
    let pos = offset;
    if (pos >= pack.length) throw new Error("SGPK chunk offset out of range");
    if (pack[pos] === MODE_DEDUP_REF) {
        const c = new ByteCursor(pack, pos + 1);
        pos = c.varint();
    }
    const c = new ByteCursor(pack, pos);
    const mode = c.u8();
    const dx = c.u8();
    const dy = c.u8();
    const dz = c.u8();
    if (dx === 0 || dy === 0 || dz === 0 || dx > 16 || dy > 16 || dz > 16) {
        throw new Error("SGPK invalid chunk dims: " + dx + "x" + dy + "x" + dz);
    }
    const cells = dx * dy * dz;
    const ids = new Uint32Array(cells);

    if (mode === MODE_UNIFORM) {
        ids.fill(c.u32());
        return { ids, dx, dy, dz };
    }
    if (mode === MODE_SPARSE) {
        const count = c.u16();
        for (let i = 0; i < count; i++) {
            const idx = c.varint();
            const id = c.varint();
            if (idx >= cells) throw new Error("SGPK sparse cell out of range");
            ids[idx] = id;
        }
        return { ids, dx, dy, dz };
    }
    if (mode === MODE_GLOBAL_IDS) {
        const width = c.u8();
        if (width === 0 || width > 16) throw new Error("SGPK invalid global width " + width);
        const mask = (1 << width) - 1;
        let acc = 0;
        let bits = 0;
        for (let i = 0; i < cells; i++) {
            while (bits < width) {
                acc |= c.u8() << bits;
                bits += 8;
            }
            ids[i] = acc & mask;
            acc >>>= width;
            bits -= width;
        }
        return { ids, dx, dy, dz };
    }

    const tableCount = c.u16();
    if (tableCount === 0) throw new Error("SGPK empty chunk palette");
    const table = new Uint32Array(tableCount);
    for (let i = 0; i < tableCount; i++) table[i] = c.varint();

    if (mode === MODE_BITPACK) {
        const width = c.u8();
        if (width === 0 || width > 32) throw new Error("SGPK invalid bitpack width " + width);
        if (width <= 16) {
            const mask = (1 << width) - 1;
            let acc = 0;
            let bits = 0;
            for (let i = 0; i < cells; i++) {
                while (bits < width) {
                    acc |= c.u8() << bits;
                    bits += 8;
                }
                const idx = acc & mask;
                if (idx >= tableCount) throw new Error("SGPK bitpack index out of range");
                ids[i] = table[idx];
                acc >>>= width;
                bits -= width;
            }
        } else {
            const mask = (1n << BigInt(width)) - 1n;
            const wBig = BigInt(width);
            let acc = 0n;
            let bits = 0n;
            for (let i = 0; i < cells; i++) {
                while (bits < wBig) {
                    acc |= BigInt(c.u8()) << bits;
                    bits += 8n;
                }
                const idx = Number(acc & mask);
                if (idx >= tableCount) throw new Error("SGPK bitpack index out of range");
                ids[i] = table[idx];
                acc >>= wBig;
                bits -= wBig;
            }
        }
        return { ids, dx, dy, dz };
    }

    if (mode === MODE_RLE) {
        let index = 0;
        while (index < cells) {
            const run = c.varint();
            const local = c.varint();
            if (run === 0 || local >= tableCount || index + run > cells) {
                throw new Error("SGPK invalid RLE run");
            }
            ids.fill(table[local], index, index + run);
            index += run;
        }
        return { ids, dx, dy, dz };
    }

    if (mode === MODE_COLUMNS) {
        for (let z = 0; z < dz; z++) {
            for (let x = 0; x < dx; x++) {
                let y = 0;
                while (y < dy) {
                    const run = c.varint();
                    const local = c.varint();
                    if (run === 0 || local >= tableCount || y + run > dy) {
                        throw new Error("SGPK invalid column RLE run");
                    }
                    const val = table[local];
                    for (let k = 0; k < run; k++) {
                        ids[((y + k) * dz + z) * dx + x] = val;
                    }
                    y += run;
                }
            }
        }
        return { ids, dx, dy, dz };
    }

    throw new Error("SGPK unknown chunk mode " + mode);
}

function decodeFlatAt(pack: Buffer, offset: number, volume: number): Int32Array {
    let pos = offset;
    if (pack[pos] === MODE_DEDUP_REF) {
        const c = new ByteCursor(pack, pos + 1);
        pos = c.varint();
    }
    const c = new ByteCursor(pack, pos);
    const mode = c.u8();
    if (mode !== MODE_FLAT) throw new Error("SGPK expected flat mode (5), got " + mode);
    const width = c.u8();
    if (width === 0 || width > 16) throw new Error("SGPK invalid flat width " + width);
    const grid = new Int32Array(volume);
    grid.fill(-1);
    const mask = (1 << width) - 1;
    let acc = 0;
    let bits = 0;
    for (let i = 0; i < volume; i++) {
        while (bits < width) {
            acc |= c.u8() << bits;
            bits += 8;
        }
        const v = acc & mask;
        grid[i] = v === 0 ? -1 : v;
        acc >>>= width;
        bits -= width;
    }
    return grid;
}

// ------------------------------------------------------------------ encoder

function encodePaletteSection(structures: SgpkStructureInput[]): Buffer {
    const w = new ByteWriter(512);
    for (const s of structures) {
        w.u32(s.palette.length);
        let prev: Buffer = Buffer.alloc(0);
        for (const item of s.palette) {
            const ew = new ByteWriter(64);
            ew.str(item.name);
            ew.u16(item.states.length);
            for (const st of item.states) {
                ew.str(st.key);
                ew.u8(st.type & 0xff);
                ew.str(st.value);
            }
            const entry = ew.finish();
            let common = 0;
            const limit = Math.min(prev.length, entry.length);
            while (common < limit && prev[common] === entry[common]) common++;
            w.varint(common);
            w.varint(entry.length - common);
            w.bytes(entry.subarray(common));
            prev = entry;
        }
    }
    return w.finish();
}

function estimateCompressedSize(bodies: Buffer[]): number {
    const all = Buffer.concat(bodies);
    try {
        return zlib.deflateRawSync(all, { level: 1 }).length;
    } catch {
        return all.length;
    }
}

/** Encode one or more structures into a standard SGPK v1.1 binary buffer. */
export function encodeSgpk(structures: SgpkStructureInput[], options: SgpkWriteOptions = {}): Buffer {
    if (structures.length === 0) throw new Error("SGPK: no structures to encode");
    const packTarget = options.packTarget ?? DEFAULT_PACK_TARGET;
    if (packTarget <= 0) throw new Error("SGPK: packTarget must be positive");
    const profile: SgpkEncodeProfile = options.profile ?? "balanced";
    const fast = profile === "fast";
    const zlibLevel = profile === "fast" ? 1 : profile === "compact" ? 9 : 6;

    const packs: Buffer[] = [];
    let currentPackChunks: Buffer[] = [];
    let currentPackLen = 0;
    // Hash -> list of { offset, body } inside current pack for O(1) dedup
    let dedup = new Map<bigint, Array<{ offset: number; body: Buffer }>>();

    const flushPack = () => {
        if (currentPackLen === 0) return;
        packs.push(Buffer.concat(currentPackChunks, currentPackLen));
        currentPackChunks = [];
        currentPackLen = 0;
        dedup = new Map();
    };

    const emitBody = (body: Buffer): [number, number] => {
        const hash = fnv1a64Bytes(body);
        const bucket = dedup.get(hash);
        let foundOffset = -1;
        if (bucket != null) {
            for (const entry of bucket) {
                if (entry.body.length === body.length && entry.body.equals(body)) {
                    foundOffset = entry.offset;
                    break;
                }
            }
        }
        let inlineNow = foundOffset < 0;
        let emit: Buffer;
        if (inlineNow) {
            emit = body;
        } else {
            const rw = new ByteWriter(8);
            rw.u8(MODE_DEDUP_REF);
            rw.varint(foundOffset);
            emit = rw.finish();
        }
        if (currentPackLen > 0 && currentPackLen + emit.length > packTarget) {
            flushPack();
            inlineNow = true;
            emit = body;
        }
        const packId = packs.length;
        const offset = currentPackLen;
        if (inlineNow) {
            const list = dedup.get(hash);
            if (list != null) list.push({ offset, body });
            else dedup.set(hash, [{ offset, body }]);
        }
        currentPackChunks.push(emit);
        currentPackLen += emit.length;
        return [packId, offset];
    };

    interface EncodedStruct {
        flags: number;
        flat?: [number, number];
        chunks: Array<{ bitIndex: number; ref: [number, number] }>;
        nonDefault: number;
    }
    const outputs: EncodedStruct[] = [];

    for (const s of structures) {
        if (s.palette.length === 0) throw new Error("SGPK: empty palette in " + s.name);
        if (s.palette.length > 65535) throw new Error("SGPK: palette exceeds 65535 entries in " + s.name);
        const [sx, sy, sz] = s.size;
        if (sx <= 0 || sy <= 0 || sz <= 0) throw new Error("SGPK: invalid size in " + s.name);
        const vol = sx * sy * sz;
        if (s.grid.length !== vol) throw new Error("SGPK: grid length mismatch in " + s.name);

        let nonDefault = 0;
        for (let i = 0; i < vol; i++) {
            if (s.grid[i] >= 0) nonDefault++;
        }

        const cx0 = floorDiv16(s.min[0]);
        const cy0 = floorDiv16(s.min[1]);
        const cz0 = floorDiv16(s.min[2]);
        const cx1 = floorDiv16(s.min[0] + sx - 1);
        const cy1 = floorDiv16(s.min[1] + sy - 1);
        const cz1 = floorDiv16(s.min[2] + sz - 1);
        const gx = cx1 - cx0 + 1;
        const gy = cy1 - cy0 + 1;
        const gz = cz1 - cz0 + 1;
        const chunkCount = gx * gy * gz;
        const padded = chunkCount * CHUNK_CELLS;

        const smallPalette = s.palette.length <= 1024;
        const preferFlatOnly = !fast && nonDefault > 0 && smallPalette && padded > vol * 2 && vol > FLAT_TRY_LIMIT;
        const computeChunks = !preferFlatOnly;

        const chunkBodies: Array<{ bitIndex: number; body: Buffer }> = [];
        let flatBody: Buffer | null = null;

        if (computeChunks && nonDefault > 0) {
            const sySz = sy * sz;
            for (let cy = cy0; cy <= cy1; cy++) {
                const baseY = cy * CHUNK_SIZE - s.min[1];
                const ys = Math.max(0, -baseY);
                const ye = Math.min(CHUNK_SIZE, sy - baseY);
                if (ys >= ye) continue;
                const dy = ye - ys;
                const cyBit = (cy - cy0) * gz;
                for (let cz = cz0; cz <= cz1; cz++) {
                    const baseZ = cz * CHUNK_SIZE - s.min[2];
                    const zs = Math.max(0, -baseZ);
                    const ze = Math.min(CHUNK_SIZE, sz - baseZ);
                    if (zs >= ze) continue;
                    const dz = ze - zs;
                    const czBit = (cyBit + (cz - cz0)) * gx;
                    for (let cx = cx0; cx <= cx1; cx++) {
                        const baseX = cx * CHUNK_SIZE - s.min[0];
                        const xs = Math.max(0, -baseX);
                        const xe = Math.min(CHUNK_SIZE, sx - baseX);
                        if (xs >= xe) continue;
                        const dx = xe - xs;
                        const ids = new Uint32Array(dx * dy * dz);
                        let cell = 0;
                        let anyNonZero = false;
                        for (let y = ys; y < ye; y++) {
                            const wy = baseY + y;
                            const wyOff = wy * sz;
                            for (let z = zs; z < ze; z++) {
                                const wz = baseZ + z;
                                for (let x = xs; x < xe; x++) {
                                    const wx = baseX + x;
                                    const v = s.grid[wx * sySz + wyOff + wz];
                                    const u = v < 0 ? 0 : v >>> 0;
                                    if (u !== 0) anyNonZero = true;
                                    ids[cell++] = u;
                                }
                            }
                        }
                        // SGPK v1.1: omit all-air chunks from both packs and manifest bitmap!
                        if (!anyNonZero) continue;
                        chunkBodies.push({
                            bitIndex: czBit + (cx - cx0),
                            body: encodeChunk(ids, dx, dy, dz, s.palette.length, fast),
                        });
                    }
                }
            }
        }

        let useFlat = false;
        if (preferFlatOnly) {
            flatBody = encodeFlat(s.grid, s.palette.length);
            useFlat = true;
        } else if (!fast && nonDefault > 0 && smallPalette && chunkBodies.length > 0) {
            const rawChunkBufs = chunkBodies.map((e) => e.body);
            const chunkCompressed = estimateCompressedSize(rawChunkBufs);
            const bits = ceilLog2(s.palette.length);
            const flatRawEstimate = 2 + Math.ceil((vol * bits) / 8);
            const tryFlat = vol <= FLAT_TRY_LIMIT || flatRawEstimate <= chunkCompressed * 4;
            if (tryFlat) {
                flatBody = encodeFlat(s.grid, s.palette.length);
                useFlat = estimateCompressedSize([flatBody]) < chunkCompressed;
            }
        }

        if (useFlat && flatBody != null) {
            outputs.push({ flags: 1, flat: emitBody(flatBody), chunks: [], nonDefault });
        } else {
            const refs: Array<{ bitIndex: number; ref: [number, number] }> = [];
            for (const entry of chunkBodies) {
                refs.push({ bitIndex: entry.bitIndex, ref: emitBody(entry.body) });
            }
            outputs.push({ flags: 0, chunks: refs, nonDefault });
        }
    }
    flushPack();

    // Manifest section
    const mw = new ByteWriter(512);
    mw.u16(VERSION_MAJOR);
    mw.u16(VERSION_MINOR);
    mw.u16(structures.length);
    for (let i = 0; i < structures.length; i++) {
        const s = structures[i];
        const out = outputs[i];
        mw.str(s.name);
        mw.i32(s.min[0]);
        mw.i32(s.min[1]);
        mw.i32(s.min[2]);
        mw.i32(s.size[0]);
        mw.i32(s.size[1]);
        mw.i32(s.size[2]);
        mw.u64(out.nonDefault);
        mw.u8(out.flags);
        mw.u32(out.chunks.length);
        if ((out.flags & 1) !== 0 && out.flat != null) {
            mw.varint(out.flat[0]);
            mw.varint(out.flat[1]);
            continue;
        }
        const cx0 = floorDiv16(s.min[0]);
        const cy0 = floorDiv16(s.min[1]);
        const cz0 = floorDiv16(s.min[2]);
        const cx1 = floorDiv16(s.min[0] + s.size[0] - 1);
        const cy1 = floorDiv16(s.min[1] + s.size[1] - 1);
        const cz1 = floorDiv16(s.min[2] + s.size[2] - 1);
        const gx = cx1 - cx0 + 1;
        const gy = cy1 - cy0 + 1;
        const gz = cz1 - cz0 + 1;
        const bitmap = Buffer.alloc(Math.ceil((gx * gy * gz) / 8));
        for (const ch of out.chunks) {
            bitmap[ch.bitIndex >> 3] |= 1 << (ch.bitIndex & 7);
        }
        mw.bytes(bitmap);
        let prevPack = 0;
        let prevOff = 0;
        for (const ch of out.chunks) {
            const [packId, offset] = ch.ref;
            if (packId === prevPack) {
                mw.varint(0);
                mw.varint(offset - prevOff);
            } else {
                mw.varint(packId - prevPack);
                mw.varint(offset);
            }
            prevPack = packId;
            prevOff = offset;
        }
    }
    const manifestRaw = mw.finish();
    const paletteRaw = encodePaletteSection(structures);

    // Extra sections (Liquid=6, BlockEntity=7)
    let anyLiquid = false;
    let anyBlockEntity = false;
    const lw = new ByteWriter(64);
    const bw = new ByteWriter(256);
    for (const s of structures) {
        const vol = s.size[0] * s.size[1] * s.size[2];
        const liqs = s.liquids ?? [];
        const bes = s.blockEntities ?? [];
        lw.u32(liqs.length);
        for (const liq of liqs) {
            if (liq.cell < 0 || liq.cell >= vol || liq.paletteId < 0 || liq.paletteId >= s.palette.length) {
                throw new Error("SGPK: liquid entry out of range in " + s.name);
            }
            lw.varint(liq.cell);
            lw.varint(liq.paletteId);
        }
        bw.u32(bes.length);
        for (const be of bes) {
            if (be.cell < 0 || be.cell >= vol) {
                throw new Error("SGPK: block entity cell out of range in " + s.name);
            }
            bw.varint(be.cell);
            bw.varint(be.nbt.length);
            bw.bytes(be.nbt);
        }
        if (liqs.length > 0) anyLiquid = true;
        if (bes.length > 0) anyBlockEntity = true;
    }

    interface SectionBlob {
        type: number;
        rawSize: number;
        stored: Buffer;
    }
    const deflateSection = (type: number, raw: Buffer): SectionBlob => ({
        type,
        rawSize: raw.length,
        stored: zlib.deflateRawSync(raw, { level: zlibLevel }),
    });

    const sections: SectionBlob[] = [
        deflateSection(SECTION_MANIFEST, manifestRaw),
        deflateSection(SECTION_PALETTE, paletteRaw),
    ];
    if (anyLiquid) sections.push(deflateSection(SECTION_LIQUID, lw.finish()));
    if (anyBlockEntity) sections.push(deflateSection(SECTION_BLOCK_ENTITY, bw.finish()));
    for (const p of packs) sections.push(deflateSection(SECTION_PACK, p));

    const tableBytes = SECTION_ENTRY_SIZE * sections.length;
    let bodyBytes = 0;
    for (const sec of sections) bodyBytes += sec.stored.length;
    const fileSize = HEADER_SIZE + tableBytes + bodyBytes;

    const header = Buffer.alloc(HEADER_SIZE);
    MAGIC.copy(header, 0);
    header.writeUInt16LE(VERSION_MAJOR, 4);
    header.writeUInt16LE(VERSION_MINOR, 6);
    header.writeUInt32LE(HEADER_SIZE, 8);
    header.writeUInt32LE(0, 12);
    header.writeBigUInt64LE(BigInt(fileSize), 16);
    header.writeUInt32LE(sections.length, 24);
    header.writeUInt32LE(0, 28);
    header.writeBigUInt64LE(BigInt(HEADER_SIZE + tableBytes), 32);
    header.writeBigUInt64LE(BigInt(sections[0].stored.length), 40);
    // bytes 48..51 are zero while computing headerCrc over 0..60
    const headerCrc = crc32(header, 0, 60);
    header.writeUInt32LE(headerCrc, 48);

    const table = Buffer.alloc(tableBytes);
    let offset = HEADER_SIZE + tableBytes;
    for (let i = 0; i < sections.length; i++) {
        const sec = sections[i];
        const base = i * SECTION_ENTRY_SIZE;
        table.writeUInt32LE(sec.type, base);
        table.writeUInt32LE(0, base + 4);
        table.writeBigUInt64LE(BigInt(offset), base + 8);
        table.writeBigUInt64LE(BigInt(sec.stored.length), base + 16);
        table.writeBigUInt64LE(BigInt(sec.rawSize), base + 24);
        table.writeUInt32LE(crc32(sec.stored), base + 32);
        table.writeUInt32LE(0, base + 36);
        offset += sec.stored.length;
    }

    return Buffer.concat([header, table, ...sections.map((s) => s.stored)], fileSize);
}

// ------------------------------------------------------------------ decoder

interface ParsedSections {
    major: number;
    minor: number;
    manifest: Buffer;
    palette?: Buffer;
    liquid?: Buffer;
    blockEntity?: Buffer;
    packs: Buffer[];
}

function readSections(buf: Buffer, manifestOnly: boolean): ParsedSections {
    if (!isSgpk(buf) || buf.length < HEADER_SIZE) {
        throw new Error("not a valid SGPK file");
    }
    const c = new ByteCursor(buf, 4);
    const major = c.u16();
    const minor = c.u16();
    const headerSize = c.u32();
    c.u32(); // flags
    const fileSize = c.u64();
    const sectionCount = c.u32();
    c.u32(); // reserved
    c.u64(); // manifestOffset
    c.u64(); // manifestStoredSize
    const headerCrc = c.u32();

    if (major !== VERSION_MAJOR) throw new Error("unsupported SGPK major version: " + major);
    if (headerSize !== HEADER_SIZE) throw new Error("unexpected SGPK header size: " + headerSize);
    if (fileSize !== buf.length) {
        throw new Error("SGPK truncated: expected " + fileSize + " bytes, got " + buf.length);
    }

    const headCopy = Buffer.from(buf.subarray(0, 60));
    headCopy.writeUInt32LE(0, 48);
    if (crc32(headCopy) !== headerCrc) {
        throw new Error("SGPK header CRC32 mismatch");
    }

    let manifest: Buffer | null = null;
    let palette: Buffer | undefined;
    let liquid: Buffer | undefined;
    let blockEntity: Buffer | undefined;
    const packs: Buffer[] = [];

    for (let i = 0; i < sectionCount; i++) {
        const s = new ByteCursor(buf, HEADER_SIZE + i * SECTION_ENTRY_SIZE);
        const type = s.u32();
        s.u32(); // flags
        const offset = s.u64();
        const storedSize = s.u64();
        const rawSize = s.u64();
        const checksum = s.u32();
        if (manifestOnly && type !== SECTION_MANIFEST) {
            if (type === SECTION_PACK) packs.push(Buffer.alloc(0));
            continue;
        }
        if (offset + storedSize > buf.length) {
            throw new Error("SGPK section " + i + " out of bounds");
        }
        const blob = buf.subarray(offset, offset + storedSize);
        if (crc32(blob) !== checksum) {
            throw new Error("SGPK section " + i + " (type " + type + ") CRC32 mismatch");
        }
        const decoded = zlib.inflateRawSync(blob);
        if (decoded.length !== rawSize) {
            throw new Error("SGPK section " + i + " decompressed size mismatch");
        }
        if (type === SECTION_MANIFEST) manifest = decoded;
        else if (type === SECTION_PALETTE) palette = decoded;
        else if (type === SECTION_LIQUID) liquid = decoded;
        else if (type === SECTION_BLOCK_ENTITY) blockEntity = decoded;
        else if (type === SECTION_PACK) packs.push(decoded);
    }

    if (manifest == null) throw new Error("SGPK missing manifest section");
    return { major, minor, manifest, palette, liquid, blockEntity, packs };
}

function parsePaletteBuf(buf: Buffer): SgpkPaletteItem[][] {
    const c = new ByteCursor(buf);
    const out: SgpkPaletteItem[][] = [];
    while (c.remaining() > 0) {
        const count = c.u32();
        const items: SgpkPaletteItem[] = [];
        let prev: Buffer = Buffer.alloc(0);
        for (let i = 0; i < count; i++) {
            const common = c.varint();
            const suffix = c.varint();
            if (common > prev.length) throw new Error("SGPK palette prefix out of bounds");
            const tail = c.slice(suffix);
            const entry = Buffer.concat([prev.subarray(0, common), tail], common + suffix);
            const ec = new ByteCursor(entry);
            const name = ec.str();
            const stateCount = ec.u16();
            const states: SgpkStateEntry[] = [];
            for (let s = 0; s < stateCount; s++) {
                const key = ec.str();
                const type = ec.u8();
                const value = ec.str();
                states.push({ key, type, value });
            }
            if (ec.remaining() !== 0) throw new Error("SGPK palette entry has trailing bytes");
            items.push({ name, states });
            prev = entry;
        }
        out.push(items);
    }
    return out;
}

function parseManifestBuf(buf: Buffer): Omit<SgpkStructureRecord, "palette" | "liquids" | "blockEntities">[] {
    const c = new ByteCursor(buf);
    const major = c.u16();
    c.u16(); // minor
    const count = c.u16();
    if (major !== VERSION_MAJOR) throw new Error("SGPK manifest major version mismatch: " + major);
    const out: Omit<SgpkStructureRecord, "palette" | "liquids" | "blockEntities">[] = [];
    for (let n = 0; n < count; n++) {
        const name = c.str();
        const min: [number, number, number] = [c.i32(), c.i32(), c.i32()];
        const size: [number, number, number] = [c.i32(), c.i32(), c.i32()];
        const cells = c.u64();
        const flags = c.u8();
        const chunkCount = c.u32();
        if ((flags & 1) !== 0) {
            const packId = c.varint();
            const offset = c.varint();
            out.push({ name, min, size, cells, flags, chunkCount, flat: [packId, offset], chunks: [] });
            continue;
        }
        const cx0 = floorDiv16(min[0]);
        const cy0 = floorDiv16(min[1]);
        const cz0 = floorDiv16(min[2]);
        const cx1 = floorDiv16(min[0] + size[0] - 1);
        const cy1 = floorDiv16(min[1] + size[1] - 1);
        const cz1 = floorDiv16(min[2] + size[2] - 1);
        if (cx1 < cx0 || cy1 < cy0 || cz1 < cz0) throw new Error("SGPK invalid chunk bounds");
        const gx = cx1 - cx0 + 1;
        const gy = cy1 - cy0 + 1;
        const gz = cz1 - cz0 + 1;
        const totalBits = gx * gy * gz;
        const bitmap = c.slice(Math.ceil(totalBits / 8));
        const chunks: Array<[number, number, number, number, number]> = [];
        let prevPack = 0;
        let prevOff = 0;
        for (let bit = 0; bit < totalBits; bit++) {
            if (((bitmap[bit >> 3] >> (bit & 7)) & 1) === 0) continue;
            const packDelta = c.varint();
            const offset = c.varint();
            const packId = prevPack + packDelta;
            const resolvedOff = packDelta === 0 ? prevOff + offset : offset;
            const rest = Math.floor(bit / gx);
            const cx = (bit % gx) + cx0;
            const cz = (rest % gz) + cz0;
            const cy = Math.floor(rest / gz) + cy0;
            chunks.push([cx, cy, cz, packId, resolvedOff]);
            prevPack = packId;
            prevOff = resolvedOff;
        }
        if (chunks.length !== chunkCount) {
            throw new Error("SGPK manifest chunk count mismatch: " + chunks.length + " vs " + chunkCount);
        }
        out.push({ name, min, size, cells, flags, chunkCount, chunks });
    }
    if (c.remaining() !== 0) throw new Error("SGPK manifest trailing bytes");
    return out;
}

export interface SgpkReader {
    major: number;
    minor: number;
    packs: Buffer[];
    structures: SgpkStructureRecord[];
    decodeGrid(index: number): Int32Array;
}

/** Open and validate an SGPK buffer, allowing per-structure random-access decoding. */
export function openSgpk(buf: Buffer): SgpkReader {
    const sec = readSections(buf, false);
    if (sec.palette == null) throw new Error("SGPK missing palette section");
    const manifestStructs = parseManifestBuf(sec.manifest);
    const palettes = parsePaletteBuf(sec.palette);
    if (palettes.length !== manifestStructs.length) {
        throw new Error("SGPK palette/manifest structure count mismatch");
    }

    const structures: SgpkStructureRecord[] = manifestStructs.map((m, i) => ({
        ...m,
        palette: palettes[i],
        liquids: [],
        blockEntities: [],
    }));

    if (sec.liquid != null) {
        const c = new ByteCursor(sec.liquid);
        for (const s of structures) {
            const count = c.u32();
            const vol = s.size[0] * s.size[1] * s.size[2];
            for (let i = 0; i < count; i++) {
                const cell = c.varint();
                const paletteId = c.varint();
                if (cell >= vol || paletteId >= s.palette.length) {
                    throw new Error("SGPK liquid index out of range");
                }
                s.liquids.push({ cell, paletteId });
            }
        }
        if (c.remaining() !== 0) throw new Error("SGPK liquid trailing bytes");
    }

    if (sec.blockEntity != null) {
        const c = new ByteCursor(sec.blockEntity);
        for (const s of structures) {
            const count = c.u32();
            const vol = s.size[0] * s.size[1] * s.size[2];
            for (let i = 0; i < count; i++) {
                const cell = c.varint();
                const length = c.varint();
                const nbt = Buffer.from(c.slice(length));
                if (cell >= vol) throw new Error("SGPK block entity cell out of range");
                s.blockEntities.push({ cell, nbt });
            }
        }
        if (c.remaining() !== 0) throw new Error("SGPK block entity trailing bytes");
    }

    const decodeGrid = (index: number): Int32Array => {
        const s = structures[index];
        if (s == null) throw new Error("SGPK structure index out of range: " + index);
        const [sx, sy, sz] = s.size;
        const volume = sx * sy * sz;
        if ((s.flags & 1) !== 0 && s.flat != null) {
            const pack = sec.packs[s.flat[0]];
            if (pack == null) throw new Error("SGPK missing pack " + s.flat[0]);
            return decodeFlatAt(pack, s.flat[1], volume);
        }
        const grid = new Int32Array(volume);
        grid.fill(-1);
        const sySz = sy * sz;
        for (const [cx, cy, cz, packId, offset] of s.chunks) {
            const pack = sec.packs[packId];
            if (pack == null) throw new Error("SGPK missing pack " + packId);
            const { ids, dx, dy, dz } = decodeChunkAt(pack, offset);
            const baseX = cx * CHUNK_SIZE - s.min[0];
            const baseY = cy * CHUNK_SIZE - s.min[1];
            const baseZ = cz * CHUNK_SIZE - s.min[2];
            const xs = Math.max(0, -baseX);
            const ys = Math.max(0, -baseY);
            const zs = Math.max(0, -baseZ);
            let cell = 0;
            for (let y = ys; y < ys + dy; y++) {
                const wy = baseY + y;
                const wyOff = wy * sz;
                for (let z = zs; z < zs + dz; z++) {
                    const wz = baseZ + z;
                    for (let x = xs; x < xs + dx; x++) {
                        const value = ids[cell++];
                        if (value === 0) continue;
                        const wx = baseX + x;
                        if (wx < 0 || wx >= sx || wy < 0 || wy >= sy || wz < 0 || wz >= sz) {
                            throw new Error("SGPK chunk cell out of bounds");
                        }
                        grid[wx * sySz + wyOff + wz] = value;
                    }
                }
            }
        }
        return grid;
    };

    return {
        major: sec.major,
        minor: sec.minor,
        packs: sec.packs,
        structures,
        decodeGrid,
    };
}

export interface SgpkStreamChunk {
    cx: number;
    cy: number;
    cz: number;
    /** Local structure-relative origin [0..size-1]. */
    x0: number;
    y0: number;
    z0: number;
    dx: number;
    dy: number;
    dz: number;
    uniform: boolean;
    /** Valid when uniform === true. */
    uniformId: number;
    /** Valid when uniform === false; YZX order ((y*dz + z)*dx + x). */
    ids?: Uint32Array;
}

export interface SgpkEmptyChunk {
    cx: number;
    cy: number;
    cz: number;
    x0: number;
    y0: number;
    z0: number;
    dx: number;
    dy: number;
    dz: number;
}

export interface SgpkStreamReader {
    major: number;
    minor: number;
    packCount: number;
    structures: SgpkStructureRecord[];
    /** Inflate and CRC-verify a single Pack section on demand. */
    readPack(packId: number): Buffer;
    /** Decode a single chunk at byte offset inside an inflated Pack buffer. */
    decodeChunk(packBuf: Buffer, offset: number): DecodedChunkFast;
    /**
     * Stream one structure Pack-by-Pack and Chunk-by-Chunk (16x16x16), never holding more than
     * one inflated Pack in memory at a time. Also reports omitted all-air chunks via onEmptyChunk.
     */
    streamStructure(
        index: number,
        handler: {
            onChunk: (chunk: SgpkStreamChunk) => void | Promise<void>;
            onEmptyChunk?: (chunk: SgpkEmptyChunk) => void | Promise<void>;
        }
    ): Promise<void>;
}

/**
 * Lazy-pack streaming SGPK reader: validates header and inflates ONLY Manifest, Palette, Liquid,
 * and BlockEntity upfront. Pack sections stay compressed until streamed one by one.
 */
export function openSgpkStreaming(buf: Buffer): SgpkStreamReader {
    if (buf.length < HEADER_SIZE) throw new Error("SGPK truncated header");
    if (!buf.subarray(0, 4).equals(MAGIC)) throw new Error("not an SGPK file (invalid magic)");
    const c = new ByteCursor(buf, 4);
    const major = c.u16();
    const minor = c.u16();
    const headerSize = c.u32();
    c.u32(); // flags
    const fileSize = c.u64();
    const sectionCount = c.u32();
    c.u32(); // reserved
    c.u64(); // manifestOffset
    c.u64(); // manifestStoredSize
    const headerCrc = c.u32();

    if (major !== VERSION_MAJOR) throw new Error("unsupported SGPK major version: " + major);
    if (headerSize !== HEADER_SIZE) throw new Error("unexpected SGPK header size: " + headerSize);
    if (fileSize !== buf.length) throw new Error("SGPK truncated: expected " + fileSize + " bytes, got " + buf.length);
    const headCopy = Buffer.from(buf.subarray(0, 60));
    headCopy.writeUInt32LE(0, 48);
    if (crc32(headCopy) !== headerCrc) throw new Error("SGPK header CRC32 mismatch");

    let manifest: Buffer | null = null;
    let palette: Buffer | undefined;
    let liquid: Buffer | undefined;
    let blockEntity: Buffer | undefined;
    const packMeta: Array<{ offset: number; storedSize: number; rawSize: number; checksum: number }> = [];

    for (let i = 0; i < sectionCount; i++) {
        const sc = new ByteCursor(buf, HEADER_SIZE + i * SECTION_ENTRY_SIZE);
        const type = sc.u32();
        sc.u32(); // flags
        const offset = sc.u64();
        const storedSize = sc.u64();
        const rawSize = sc.u64();
        const checksum = sc.u32();
        if (offset + storedSize > buf.length) throw new Error("SGPK section " + i + " out of bounds");
        if (type === SECTION_PACK) {
            packMeta.push({ offset, storedSize, rawSize, checksum });
            continue;
        }
        const blob = buf.subarray(offset, offset + storedSize);
        if (crc32(blob) !== checksum) throw new Error("SGPK section " + i + " (type " + type + ") CRC32 mismatch");
        const decoded = zlib.inflateRawSync(blob);
        if (decoded.length !== rawSize) throw new Error("SGPK section " + i + " decompressed size mismatch");
        if (type === SECTION_MANIFEST) manifest = decoded;
        else if (type === SECTION_PALETTE) palette = decoded;
        else if (type === SECTION_LIQUID) liquid = decoded;
        else if (type === SECTION_BLOCK_ENTITY) blockEntity = decoded;
    }

    if (manifest == null) throw new Error("SGPK missing manifest section");
    if (palette == null) throw new Error("SGPK missing palette section");
    const manifestStructs = parseManifestBuf(manifest);
    const palettes = parsePaletteBuf(palette);
    if (palettes.length !== manifestStructs.length) {
        throw new Error("SGPK palette/manifest structure count mismatch");
    }
    const structures: SgpkStructureRecord[] = manifestStructs.map((m, i) => ({
        ...m,
        palette: palettes[i],
        liquids: [],
        blockEntities: [],
    }));
    if (liquid != null) {
        const lc = new ByteCursor(liquid);
        for (const st of structures) {
            const count = lc.u32();
            const vol = st.size[0] * st.size[1] * st.size[2];
            for (let i = 0; i < count; i++) {
                const cell = lc.varint();
                const paletteId = lc.varint();
                if (cell >= vol || paletteId >= st.palette.length) throw new Error("SGPK liquid index out of range");
                st.liquids.push({ cell, paletteId });
            }
        }
        if (lc.remaining() !== 0) throw new Error("SGPK liquid trailing bytes");
    }
    if (blockEntity != null) {
        const bc = new ByteCursor(blockEntity);
        for (const st of structures) {
            const count = bc.u32();
            const vol = st.size[0] * st.size[1] * st.size[2];
            for (let i = 0; i < count; i++) {
                const cell = bc.varint();
                const length = bc.varint();
                const nbt = Buffer.from(bc.slice(length));
                if (cell >= vol) throw new Error("SGPK block entity cell out of range");
                st.blockEntities.push({ cell, nbt });
            }
        }
        if (bc.remaining() !== 0) throw new Error("SGPK block entity trailing bytes");
    }

    const readPack = (packId: number): Buffer => {
        const meta = packMeta[packId];
        if (meta == null) throw new Error("SGPK missing pack " + packId);
        const blob = buf.subarray(meta.offset, meta.offset + meta.storedSize);
        if (crc32(blob) !== meta.checksum) throw new Error("SGPK pack " + packId + " CRC32 mismatch");
        const decoded = zlib.inflateRawSync(blob);
        if (decoded.length !== meta.rawSize) throw new Error("SGPK pack " + packId + " decompressed size mismatch");
        return decoded;
    };

    const streamStructure = async (
        index: number,
        handler: {
            onChunk: (chunk: SgpkStreamChunk) => void | Promise<void>;
            onEmptyChunk?: (chunk: SgpkEmptyChunk) => void | Promise<void>;
        }
    ): Promise<void> => {
        const st = structures[index];
        if (st == null) throw new Error("SGPK structure index out of range: " + index);
        const [sx, sy, sz] = st.size;
        const cx0 = floorDiv16(st.min[0]);
        const cy0 = floorDiv16(st.min[1]);
        const cz0 = floorDiv16(st.min[2]);
        const cx1 = floorDiv16(st.min[0] + sx - 1);
        const cy1 = floorDiv16(st.min[1] + sy - 1);
        const cz1 = floorDiv16(st.min[2] + sz - 1);

        if ((st.flags & 1) !== 0 && st.flat != null) {
            const pack = readPack(st.flat[0]);
            const grid = decodeFlatAt(pack, st.flat[1], sx * sy * sz);
            const sySz = sy * sz;
            for (let cy = cy0; cy <= cy1; cy++) {
                const baseY = cy * CHUNK_SIZE - st.min[1];
                const ys = Math.max(0, -baseY);
                const ye = Math.min(CHUNK_SIZE, sy - baseY);
                if (ys >= ye) continue;
                const dy = ye - ys;
                for (let cz = cz0; cz <= cz1; cz++) {
                    const baseZ = cz * CHUNK_SIZE - st.min[2];
                    const zs = Math.max(0, -baseZ);
                    const ze = Math.min(CHUNK_SIZE, sz - baseZ);
                    if (zs >= ze) continue;
                    const dz = ze - zs;
                    for (let cx = cx0; cx <= cx1; cx++) {
                        const baseX = cx * CHUNK_SIZE - st.min[0];
                        const xs = Math.max(0, -baseX);
                        const xe = Math.min(CHUNK_SIZE, sx - baseX);
                        if (xs >= xe) continue;
                        const dx = xe - xs;
                        const ids = new Uint32Array(dx * dy * dz);
                        let cell = 0;
                        let uniform = true;
                        let first = -1;
                        for (let y = ys; y < ye; y++) {
                            const wyOff = (baseY + y) * sz;
                            for (let z = zs; z < ze; z++) {
                                const wz = baseZ + z;
                                for (let x = xs; x < xe; x++) {
                                    const raw = grid[(baseX + x) * sySz + wyOff + wz];
                                    const v = raw < 0 ? 0 : raw >>> 0;
                                    if (first < 0) first = v;
                                    else if (v !== first) uniform = false;
                                    ids[cell++] = v;
                                }
                            }
                        }
                        if (uniform && first === 0) {
                            if (handler.onEmptyChunk != null) {
                                await handler.onEmptyChunk({
                                    cx, cy, cz, x0: baseX + xs, y0: baseY + ys, z0: baseZ + zs, dx, dy, dz,
                                });
                            }
                        } else if (uniform) {
                            await handler.onChunk({
                                cx, cy, cz, x0: baseX + xs, y0: baseY + ys, z0: baseZ + zs, dx, dy, dz,
                                uniform: true, uniformId: first,
                            });
                        } else {
                            await handler.onChunk({
                                cx, cy, cz, x0: baseX + xs, y0: baseY + ys, z0: baseZ + zs, dx, dy, dz,
                                uniform: false, uniformId: 0, ids,
                            });
                        }
                    }
                }
            }
            return;
        }

        const presentSet = new Set<string>();
        const byPack = new Map<number, Array<[number, number, number, number]>>();
        for (const [cx, cy, cz, packId, offset] of st.chunks) {
            presentSet.add(cx + "," + cy + "," + cz);
            let list = byPack.get(packId);
            if (list == null) {
                list = [];
                byPack.set(packId, list);
            }
            list.push([cx, cy, cz, offset]);
        }

        const packIds = Array.from(byPack.keys()).sort((a, b) => a - b);
        for (const packId of packIds) {
            const packBuf = readPack(packId);
            const list = byPack.get(packId)!;
            for (const [cx, cy, cz, offset] of list) {
                const decoded = decodeChunkFastAt(packBuf, offset);
                const baseX = cx * CHUNK_SIZE - st.min[0];
                const baseY = cy * CHUNK_SIZE - st.min[1];
                const baseZ = cz * CHUNK_SIZE - st.min[2];
                const x0 = baseX + Math.max(0, -baseX);
                const y0 = baseY + Math.max(0, -baseY);
                const z0 = baseZ + Math.max(0, -baseZ);
                if (!("ids" in decoded)) {
                    if (decoded.uniformId === 0) {
                        if (handler.onEmptyChunk != null) {
                            await handler.onEmptyChunk({
                                cx, cy, cz, x0, y0, z0, dx: decoded.dx, dy: decoded.dy, dz: decoded.dz,
                            });
                        }
                    } else {
                        await handler.onChunk({
                            cx, cy, cz, x0, y0, z0, dx: decoded.dx, dy: decoded.dy, dz: decoded.dz,
                            uniform: true, uniformId: decoded.uniformId,
                        });
                    }
                } else {
                    await handler.onChunk({
                        cx, cy, cz, x0, y0, z0, dx: decoded.dx, dy: decoded.dy, dz: decoded.dz,
                        uniform: false, uniformId: 0, ids: decoded.ids,
                    });
                }
            }
        }

        if (handler.onEmptyChunk != null) {
            for (let cy = cy0; cy <= cy1; cy++) {
                const baseY = cy * CHUNK_SIZE - st.min[1];
                const ys = Math.max(0, -baseY);
                const ye = Math.min(CHUNK_SIZE, sy - baseY);
                if (ys >= ye) continue;
                const dy = ye - ys;
                for (let cz = cz0; cz <= cz1; cz++) {
                    const baseZ = cz * CHUNK_SIZE - st.min[2];
                    const zs = Math.max(0, -baseZ);
                    const ze = Math.min(CHUNK_SIZE, sz - baseZ);
                    if (zs >= ze) continue;
                    const dz = ze - zs;
                    for (let cx = cx0; cx <= cx1; cx++) {
                        const baseX = cx * CHUNK_SIZE - st.min[0];
                        const xs = Math.max(0, -baseX);
                        const xe = Math.min(CHUNK_SIZE, sx - baseX);
                        if (xs >= xe) continue;
                        if (presentSet.has(cx + "," + cy + "," + cz)) continue;
                        const dx = xe - xs;
                        await handler.onEmptyChunk({
                            cx, cy, cz, x0: baseX + xs, y0: baseY + ys, z0: baseZ + zs, dx, dy, dz,
                        });
                    }
                }
            }
        }
    };

    return {
        major,
        minor,
        packCount: packMeta.length,
        structures,
        readPack,
        decodeChunk: decodeChunkFastAt,
        streamStructure,
    };
}

/** Fast metadata-only read (inflates only the manifest section, skips packs). */
export function readSgpkSummary(buf: Buffer): SgpkSummary {
    const sec = readSections(buf, true);
    const list = parseManifestBuf(sec.manifest);
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const s of list) {
        minX = Math.min(minX, s.min[0]);
        minY = Math.min(minY, s.min[1]);
        minZ = Math.min(minZ, s.min[2]);
        maxX = Math.max(maxX, s.min[0] + s.size[0]);
        maxY = Math.max(maxY, s.min[1] + s.size[1]);
        maxZ = Math.max(maxZ, s.min[2] + s.size[2]);
    }
    const totalSize: [number, number, number] = list.length === 0
        ? [0, 0, 0]
        : [Math.max(1, maxX - minX), Math.max(1, maxY - minY), Math.max(1, maxZ - minZ)];
    return {
        major: sec.major,
        minor: sec.minor,
        packCount: sec.packs.length,
        structures: list.map((s) => ({
            name: s.name,
            min: s.min,
            size: s.size,
            cells: s.cells,
            chunks: s.chunkCount,
        })),
        totalSize,
    };
}

// ------------------------------------------------------------------ StructureLayout bridge

function stateValueToString(v: NbtTypedValue): string {
    if (v.type === 1) return Number(v.value) ? "1" : "0";
    return String(v.value ?? "");
}

function parseStateValue(type: number, raw: string): NbtTypedValue {
    switch (type) {
        case 1: {
            const lower = raw.toLowerCase();
            if (lower === "true") return { type: 1, value: 1 };
            if (lower === "false") return { type: 1, value: 0 };
            return { type: 1, value: Number(raw) ? 1 : 0 };
        }
        case 2:
        case 3:
        case 4:
            return { type, value: parseInt(raw, 10) || 0 };
        case 5:
        case 6:
            return { type, value: parseFloat(raw) || 0 };
        default:
            return { type: 8, value: raw };
    }
}

function paletteKey(name: string, states: SgpkStateEntry[]): string {
    if (states.length === 0) return name;
    return name + "|" + states.map((s) => s.key + ":" + s.type + "=" + s.value).join(",");
}

function layoutEntryToSgpkItem(entry: StructureLayout["palette"][number]): SgpkPaletteItem {
    const states: SgpkStateEntry[] = [];
    const src = entry.states ?? {};
    for (const key of Object.keys(src).sort()) {
        const st = src[key];
        if (st == null) continue;
        states.push({ key, type: st.type || 8, value: stateValueToString(st) });
    }
    return { name: entry.name || "minecraft:air", states };
}

export function sgpkItemToLayoutEntry(item: SgpkPaletteItem): StructureLayout["palette"][number] {
    const states: Record<string, NbtTypedValue> = {};
    for (const st of item.states) {
        states[st.key] = parseStateValue(st.type, st.value);
    }
    return { name: item.name || "minecraft:air", states, version: 0 };
}

/**
 * Convert a CALL StructureLayout into an SgpkStructureInput.
 * Enforces SGPK's palette[0] = minecraft:air invariant, deduplicating palette entries and
 * mapping air cells to -1 so sparse/uniform chunks compress optimally.
 */
export function layoutToSgpkInput(
    layout: StructureLayout,
    name = "structure",
    min: [number, number, number] = [0, 0, 0]
): SgpkStructureInput {
    const [sx, sy, sz] = layout.size;
    const total = sx * sy * sz;

    const palette: SgpkPaletteItem[] = [{ name: "minecraft:air", states: [] }];
    const palIndex = new Map<string, number>();
    palIndex.set("minecraft:air", 0);

    const remap = new Int32Array(layout.palette.length);
    for (let i = 0; i < layout.palette.length; i++) {
        const item = layoutEntryToSgpkItem(layout.palette[i]);
        const key = paletteKey(item.name, item.states);
        let idx = palIndex.get(key);
        if (idx === undefined) {
            idx = palette.length;
            palette.push(item);
            palIndex.set(key, idx);
        }
        remap[i] = idx;
    }

    const grid = new Int32Array(total);
    grid.fill(-1);
    for (let i = 0; i < total; i++) {
        const raw = layout.indices[i];
        if (raw == null || raw < 0 || raw >= remap.length) continue;
        const mapped = remap[raw];
        grid[i] = mapped === 0 ? -1 : mapped;
    }

    const liquids: SgpkLiquidEntry[] = [];
    if (layout.liquids != null) {
        for (const liq of layout.liquids) {
            if (liq.cell < 0 || liq.cell >= total) continue;
            if (liq.paletteIndex < 0 || liq.paletteIndex >= remap.length) continue;
            const mapped = remap[liq.paletteIndex];
            if (mapped > 0) liquids.push({ cell: liq.cell, paletteId: mapped });
        }
    }

    const blockEntities: SgpkBlockEntity[] = [];
    if (layout.blockEntities != null && layout.blockEntities.size > 0) {
        const sortedCells = Array.from(layout.blockEntities.keys()).sort((a, b) => a - b);
        for (const cell of sortedCells) {
            if (cell < 0 || cell >= total) continue;
            const tag = layout.blockEntities.get(cell);
            if (tag == null || tag.type !== 10) continue;
            blockEntities.push({ cell, nbt: encodeCompoundTag(tag, true) });
        }
    }

    return {
        name,
        min,
        size: [sx, sy, sz],
        palette,
        grid,
        liquids: liquids.length > 0 ? liquids : undefined,
        blockEntities: blockEntities.length > 0 ? blockEntities : undefined,
    };
}

/** Encode a CALL StructureLayout directly to a single .sgpk binary buffer. */
export function encodeSgpkFromLayout(
    layout: StructureLayout,
    name = "structure",
    min: [number, number, number] = [0, 0, 0],
    options?: SgpkWriteOptions
): Buffer {
    return encodeSgpk([layoutToSgpkInput(layout, name, min)], options);
}

/**
 * Decode an SGPK buffer into a CALL StructureLayout.
 * When a file contains multiple structures (e.g. multi-region Litematica export), they are merged
 * by their `min` coordinates into a single unified StructureLayout unless `structureIndex` is given.
 */
export function parseSgpkLayout(buf: Buffer, structureIndex?: number): StructureLayout {
    const reader = openSgpk(buf);
    if (reader.structures.length === 0) throw new Error("SGPK contains no structures");

    const buildSingle = (idx: number): StructureLayout => {
        const s = reader.structures[idx];
        const grid = reader.decodeGrid(idx);
        const palette = s.palette.map(sgpkItemToLayoutEntry);
        if (palette.length === 0) palette.push({ name: "minecraft:air", states: {}, version: 0 });
        const indices = new Array<number>(grid.length);
        for (let i = 0; i < grid.length; i++) {
            const v = grid[i];
            // Air / default cells map to palette[0] (minecraft:air) so writeAir restores air cleanly.
            indices[i] = v < 0 ? 0 : v;
        }
        let blockEntities: Map<number, NbtTag> | undefined;
        if (s.blockEntities.length > 0) {
            blockEntities = new Map<number, NbtTag>();
            for (const be of s.blockEntities) {
                try {
                    blockEntities.set(be.cell, decodeCompoundTag(be.nbt));
                } catch {
                    // skip unparseable external block entity payload instead of aborting the whole load
                }
            }
            if (blockEntities.size === 0) blockEntities = undefined;
        }
        let liquids: Array<{ cell: number; paletteIndex: number }> | undefined;
        if (s.liquids.length > 0) {
            liquids = s.liquids.map((l) => ({ cell: l.cell, paletteIndex: l.paletteId }));
        }
        return { size: [s.size[0], s.size[1], s.size[2]], indices, palette, blockEntities, liquids };
    };

    if (structureIndex != null || reader.structures.length === 1) {
        return buildSingle(structureIndex ?? 0);
    }

    // Merge multiple structures by their relative min coordinates.
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const s of reader.structures) {
        minX = Math.min(minX, s.min[0]);
        minY = Math.min(minY, s.min[1]);
        minZ = Math.min(minZ, s.min[2]);
        maxX = Math.max(maxX, s.min[0] + s.size[0]);
        maxY = Math.max(maxY, s.min[1] + s.size[1]);
        maxZ = Math.max(maxZ, s.min[2] + s.size[2]);
    }
    const sx = Math.max(1, maxX - minX);
    const sy = Math.max(1, maxY - minY);
    const sz = Math.max(1, maxZ - minZ);
    const total = sx * sy * sz;

    const palette: StructureLayout["palette"] = [{ name: "minecraft:air", states: {}, version: 0 }];
    const palMap = new Map<string, number>([["minecraft:air", 0]]);
    const indices = new Array<number>(total).fill(0);
    const blockEntities = new Map<number, NbtTag>();
    const liquids: Array<{ cell: number; paletteIndex: number }> = [];

    for (let idx = 0; idx < reader.structures.length; idx++) {
        const s = reader.structures[idx];
        const grid = reader.decodeGrid(idx);
        const remap = new Int32Array(s.palette.length);
        for (let p = 0; p < s.palette.length; p++) {
            const item = s.palette[p];
            const key = paletteKey(item.name, item.states);
            let mapped = palMap.get(key);
            if (mapped === undefined) {
                mapped = palette.length;
                palette.push(sgpkItemToLayoutEntry(item));
                palMap.set(key, mapped);
            }
            remap[p] = mapped;
        }

        const ox = s.min[0] - minX;
        const oy = s.min[1] - minY;
        const oz = s.min[2] - minZ;
        const [lsx, lsy, lsz] = s.size;

        for (let x = 0; x < lsx; x++) {
            for (let y = 0; y < lsy; y++) {
                for (let z = 0; z < lsz; z++) {
                    const src = cellIndex(x, y, z, lsz, lsy);
                    const v = grid[src];
                    if (v < 0) continue;
                    const mapped = remap[v];
                    if (mapped === 0) continue;
                    const dst = cellIndex(ox + x, oy + y, oz + z, sz, sy);
                    indices[dst] = mapped;
                }
            }
        }

        for (const be of s.blockEntities) {
            const plane = lsz * lsy;
            const x = Math.floor(be.cell / plane);
            const rest = be.cell - x * plane;
            const y = Math.floor(rest / lsz);
            const z = rest - y * lsz;
            try {
                blockEntities.set(cellIndex(ox + x, oy + y, oz + z, sz, sy), decodeCompoundTag(be.nbt));
            } catch {
                // skip
            }
        }

        for (const liq of s.liquids) {
            const plane = lsz * lsy;
            const x = Math.floor(liq.cell / plane);
            const rest = liq.cell - x * plane;
            const y = Math.floor(rest / lsz);
            const z = rest - y * lsz;
            const mapped = remap[liq.paletteId];
            if (mapped > 0) {
                liquids.push({ cell: cellIndex(ox + x, oy + y, oz + z, sz, sy), paletteIndex: mapped });
            }
        }
    }

    return {
        size: [sx, sy, sz],
        indices,
        palette,
        blockEntities: blockEntities.size > 0 ? blockEntities : undefined,
        liquids: liquids.length > 0 ? liquids : undefined,
    };
}

// ------------------------------------------------------------------ slice stitching / windowing

/**
 * Stitch multiple captured slice layouts (e.g. 64x64 chunks from mc.getStructure) into one
 * unified StructureLayout so an arbitrarily large building can be saved as a single .sgpk file.
 */
export function mergeSliceLayouts(
    slices: Array<{ offsetX: number; offsetZ: number; layout: StructureLayout }>,
    totalSize: [number, number, number]
): StructureLayout {
    if (slices.length === 1 && slices[0].offsetX === 0 && slices[0].offsetZ === 0) {
        const only = slices[0].layout;
        if (only.size[0] === totalSize[0] && only.size[1] === totalSize[1] && only.size[2] === totalSize[2]) {
            return only;
        }
    }

    const [sx, sy, sz] = totalSize;
    const total = sx * sy * sz;
    const palette: StructureLayout["palette"] = [{ name: "minecraft:air", states: {}, version: 0 }];
    const palMap = new Map<string, number>([["minecraft:air", 0]]);
    const indices = new Array<number>(total).fill(0);
    const blockEntities = new Map<number, NbtTag>();
    const liquids: Array<{ cell: number; paletteIndex: number }> = [];

    for (const slice of slices) {
        const { offsetX, offsetZ, layout } = slice;
        const [lsx, lsy, lsz] = layout.size;
        const remap = new Int32Array(layout.palette.length);
        for (let p = 0; p < layout.palette.length; p++) {
            const entry = layout.palette[p];
            const sgItem = layoutEntryToSgpkItem(entry);
            const key = paletteKey(sgItem.name, sgItem.states);
            let mapped = palMap.get(key);
            if (mapped === undefined) {
                mapped = palette.length;
                palette.push(entry);
                palMap.set(key, mapped);
            }
            remap[p] = mapped;
        }

        for (let x = 0; x < lsx; x++) {
            const gx = offsetX + x;
            if (gx < 0 || gx >= sx) continue;
            for (let y = 0; y < lsy && y < sy; y++) {
                for (let z = 0; z < lsz; z++) {
                    const gz = offsetZ + z;
                    if (gz < 0 || gz >= sz) continue;
                    const src = cellIndex(x, y, z, lsz, lsy);
                    const raw = layout.indices[src];
                    if (raw == null || raw < 0 || raw >= remap.length) continue;
                    indices[cellIndex(gx, y, gz, sz, sy)] = remap[raw];
                }
            }
        }

        if (layout.blockEntities != null && layout.blockEntities.size > 0) {
            const plane = lsz * lsy;
            for (const [cell, tag] of layout.blockEntities.entries()) {
                const x = Math.floor(cell / plane);
                const rest = cell - x * plane;
                const y = Math.floor(rest / lsz);
                const z = rest - y * lsz;
                const gx = offsetX + x;
                const gz = offsetZ + z;
                if (gx < 0 || gx >= sx || y < 0 || y >= sy || gz < 0 || gz >= sz) continue;
                blockEntities.set(cellIndex(gx, y, gz, sz, sy), tag);
            }
        }

        if (layout.liquids != null && layout.liquids.length > 0) {
            const plane = lsz * lsy;
            for (const liq of layout.liquids) {
                const x = Math.floor(liq.cell / plane);
                const rest = liq.cell - x * plane;
                const y = Math.floor(rest / lsz);
                const z = rest - y * lsz;
                const gx = offsetX + x;
                const gz = offsetZ + z;
                if (gx < 0 || gx >= sx || y < 0 || y >= sy || gz < 0 || gz >= sz) continue;
                const mapped = remap[liq.paletteIndex];
                if (mapped > 0) liquids.push({ cell: cellIndex(gx, y, gz, sz, sy), paletteIndex: mapped });
            }
        }
    }

    return {
        size: [sx, sy, sz],
        indices,
        palette,
        blockEntities: blockEntities.size > 0 ? blockEntities : undefined,
        liquids: liquids.length > 0 ? liquids : undefined,
    };
}

/**
 * Extract a sub-box [x0..x0+w, 0..sy, z0..z0+d] from a unified StructureLayout so large
 * single-file .sgpk structures can still be placed chunk-by-chunk under ticking-area leases.
 */
export function sliceLayout(
    layout: StructureLayout,
    x0: number,
    z0: number,
    w: number,
    d: number
): StructureLayout {
    const [sx, sy, sz] = layout.size;
    if (x0 === 0 && z0 === 0 && w === sx && d === sz) return layout;

    const rw = Math.min(w, sx - x0);
    const rd = Math.min(d, sz - z0);
    const indices = new Array<number>(rw * sy * rd);
    let blockEntities: Map<number, NbtTag> | undefined;
    let liquidMap: Map<number, number> | undefined;
    if (layout.liquids != null && layout.liquids.length > 0) {
        liquidMap = new Map<number, number>();
        for (const liq of layout.liquids) liquidMap.set(liq.cell, liq.paletteIndex);
    }
    let liquids: Array<{ cell: number; paletteIndex: number }> | undefined;

    for (let x = 0; x < rw; x++) {
        for (let y = 0; y < sy; y++) {
            for (let z = 0; z < rd; z++) {
                const src = cellIndex(x0 + x, y, z0 + z, sz, sy);
                const dst = cellIndex(x, y, z, rd, sy);
                indices[dst] = layout.indices[src];
                if (layout.blockEntities != null) {
                    const be = layout.blockEntities.get(src);
                    if (be != null) {
                        if (blockEntities == null) blockEntities = new Map();
                        blockEntities.set(dst, be);
                    }
                }
                if (liquidMap != null) {
                    const lp = liquidMap.get(src);
                    if (lp != null) {
                        if (liquids == null) liquids = [];
                        liquids.push({ cell: dst, paletteIndex: lp });
                    }
                }
            }
        }
    }

    return {
        size: [rw, sy, rd],
        indices,
        palette: layout.palette,
        blockEntities,
        liquids,
    };
}

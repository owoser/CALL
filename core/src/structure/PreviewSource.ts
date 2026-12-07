import { Degrees, MirrorMode } from "./Rotate";

/**
 * Pure preview source abstraction (zero LSE imports so unit tests run offline).
 *
 * A preview can display either the player's clipboard (`data.copy`) or a saved/public
 * structure without mutating or copying into the clipboard.
 */

export interface ClipboardPreviewSource {
    kind: "clipboard";
}

export interface SavedPreviewSource {
    kind: "saved";
    /** Resolved id (private structure id or public folder name). */
    structid: string;
    /** Underlying file/slice id (`StructureStore.sliceSidOf(structid)`). */
    sliceSid: string;
    /** Resolved Structure metadata (area, name, isPublic, format). */
    structure: any;
    /** Display name shown on the wireframe label and HUD info. */
    label: string;
}

export type PreviewSource = ClipboardPreviewSource | SavedPreviewSource;

/** Stable cache key used by PreviewScene.canMove() to distinguish move vs source change. */
export function sourceKeyOf(source: PreviewSource | null | undefined): string {
    if (source == null || source.kind === "clipboard") return "clipboard";
    return "saved:" + source.structid + ":" + source.sliceSid;
}

/** Build the `{ [sid]: Structure }` map consumed by rotatedUnion / PreviewScene. */
export function complexOfSource(
    source: PreviewSource | null | undefined,
    clipboard: Record<string, any> | null | undefined
): Record<string, any> {
    if (source != null && source.kind === "saved") {
        return { [source.sliceSid]: source.structure };
    }
    return clipboard ?? {};
}

/**
 * Decide which source `PreviewOperation.set()` (including preview-wand left click) uses:
 *  - An explicit source (e.g. `/ca preview load`) always wins.
 *  - Repositioning an active saved-structure preview keeps that saved structure even when the
 *    clipboard is empty.
 *  - Starting fresh with the preview wand previews the clipboard.
 */
export function resolveNextSource(
    explicit: PreviewSource | undefined,
    previous: PreviewSource | undefined
): PreviewSource {
    if (explicit != null) return explicit;
    if (previous != null && previous.kind === "saved") return previous;
    return { kind: "clipboard" };
}

/** Parse `/ca preview load` degrees argument ("90_degrees" / "90") to 0|90|180|270. */
export function parsePreviewDegrees(raw: any): Degrees {
    const n = parseFloat(String(raw ?? "0")) || 0;
    const norm = ((Math.round(n / 90) * 90) % 360 + 360) % 360;
    return norm as Degrees;
}

/** Parse `/ca preview load` mirror argument to MirrorMode. */
export function parsePreviewMirror(raw: any): MirrorMode {
    const s = String(raw ?? "none").toLowerCase();
    if (s === "x" || s === "z" || s === "xz") return s;
    return "none";
}

/** Wireframe title prefix distinguishing clipboard vs saved structure previews. */
export function sourceTitleOf(source: PreviewSource | null | undefined): string {
    if (source != null && source.kind === "saved" && source.label) {
        return "§b预览[" + source.label + "]";
    }
    return "§b预览";
}

/**
 * Pure paste-wand safety policy (no LSE imports so unit tests run offline).
 *
 * Prevents accidental pastes with `call:wand_paste` when no preview is active unless the
 * player explicitly enabled `pasteWithoutPreview` in Other Settings.
 */

export type PasteWandAction = "confirm-preview" | "block" | "direct-paste";

export function decidePasteWandAction(
    hasPreview: boolean,
    pasteWithoutPreview: boolean | null | undefined
): PasteWandAction {
    if (hasPreview) return "confirm-preview";
    return pasteWithoutPreview === true ? "direct-paste" : "block";
}

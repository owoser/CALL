# CALL

[![CI](https://github.com/owoser/CALL/actions/workflows/ci.yml/badge.svg)](https://github.com/owoser/CALL/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/docs-owoser.github.io%2FCALL-2ea44f)](https://owoser.github.io/CALL/)
[![License: GPL-3.0-or-later](https://img.shields.io/badge/license-GPL--3.0--or--later-blue)](./LICENSE)
[![Release](https://img.shields.io/github/v/release/owoser/CALL?label=release)](https://github.com/owoser/CALL/releases/latest)

**Construct Assistant for LeviLamina** - a building / region tool for Bedrock Dedicated
Server, ported to **LeviLamina 26.51.x - 26.60.x** + **LegacyScriptEngine (nodejs) 0.22.x**.

📖 **文档 / Documentation: <https://owoser.github.io/CALL/>**
（[安装](https://owoser.github.io/CALL/#/user/install) ·
[配置](https://owoser.github.io/CALL/#/user/config) ·
[更新日志](https://owoser.github.io/CALL/#/other/update)）

This is a maintained community fork of [superx101/CALL](https://github.com/superx101/CALL)
(GPL-3.0). Upstream is unmaintained; the 2.0.0 line is the LL3 port. See
[CHANGELOG.md](./CHANGELOG.md) for what changed and why, and
[docs/MIGRATION-2.0.md](./docs/MIGRATION-2.0.md) if you are coming from 1.6.1.

---

## Why this fork exists

On LeviLamina 3 the 1.6.1 release did not work at all, for two independent reasons:

1. LeviLamina 3 refuses to load a plugin whose `manifest.json` `name` differs from its
   folder name - and the release installed `name: "CALL"` into `plugins/call`.
   The plugin never started.
2. `mc.setStructure()` - used by every paste and every generated shape - **crashes the
   server** on this platform (access violation inside `StructureTemplate::placeInWorld`),
   dropping every connected player.

Three more defects were found by testing against a real server afterwards:

3. `/ca fill` **disconnected the client** because the boss-bar colour 11 is out of range
   for BDS' 8-value `BossBarColor` enum; the server stayed up, which is why it looked
   like only fill was broken.
4. Pasted structures **larger than 787 bytes failed to parse** - the byte-order guess in
   the NBT codec was size dependent.
5. Mirror/rotation were silently ignored when structures were written back block by block.

All of it is fixed and covered by `npm run test:unit` + `npm run test:live`.
See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

## Requirements

| Component | Version | Needed for |
|---|---|---|
| LeviLamina | `>=26.51.9 <26.61.0` | required |
| LegacyScriptEngine (nodejs) | `>=0.22.3 <0.24.0` (tested on 0.22.3 and 0.22.4) | required |
| BDS | 1.26.51 or newer 1.26.x | required |
| [**HologramLib**](https://github.com/Ieckseyr/HologramLib/releases) | **`>=26.51.11` / `>=26.60.8`** (450-export surface) | **Required prerequisite** — CALL refuses to start and throws with download links if missing. Provides preview, selection wireframe, and air left-click. Install with `lip install github.com/Ieckseyr/HologramLib`, or drop the matching `LeviLamina-HologramLib-26.51.11.zip` / `-26.60.8.zip` folder into `mods/` |

CALL **must** be installed as `plugins/CALL` (folder name == manifest name).
The `ll reload` name is `CALL`.

## Install

**lip / tooth**

```bash
lip install github.com/owoser/CALL
```

**Manual**

1. Download `CALL-<version>.zip` from the releases page.
2. Extract it so that `plugins/CALL/manifest.json` exists.
3. Restart the server.

Check the console: you should see

```
[CALL][command] /call registered (alias: /ca)
[CALL] 4.2.0 ready (root: .../plugins/CALL)
[CALL] Module loaded: call.superx101.basicShape.js
```

## Commands

Everything is available as `/call ...` and `/ca ...`.

| Area | Sub-commands |
|---|---|
| Selection | `area a / b / set / cancel / show` |
| Edit | `fill`, `clear`, `replace`, `move`, `stack`, `mirror`, `rote` |
| Clipboard | `copy`, `paste`, `undo`, `redo` |
| Structures | `save`, `load`, `list`, `delete`, `public`, `private` |
| Shapes | `shape list`, `shape load <pack> <index>` |
| Tools | `tools` (give the bundled wands), `tools list`, `tools status`, `tools pack`, `tools debug` |
| Preview | `preview load <id> [pos] [deg] [mirror]`, `preview set / click / move / rotate / mirror / pivot / nudge / confirm / cancel`, `preview mode`, `preview probe`, `preview trim`, `preview info` |
| Misc | `menu`, `tool`, `texture`, `block`, `setting`, `help`, `on`, `off` |
| Console | `add <player>`, `ban <player>`, `list`, `import`, `export`, `shape list` |

## Tool items and the paste preview

CALL ships its own addon (`assets/addon/CALL_Tools_BP` + `CALL_Tools_RP`) defining five items
in the `call:` namespace - no vanilla id is reused, so nothing can collide with another pack:

| Item | Left click | Right click |
|---|---|---|
| `call:gear` | - | open the menu |
| `call:wand_select` | point A | point B |
| `call:wand_copy` | - | copy the selection |
| `call:wand_paste` | confirm preview paste | confirm preview paste (blocked without preview by default to prevent misclicks; enable `pasteWithoutPreview` in Other Settings for direct paste) |
| `call:wand_preview` | move anchor (sneak = cancel) | set anchor / rotate 90 degrees |
| `call:wand_adjust` | switch rotation pivot | nudge one block along the clicked face (sneak = opposite) |

`/ca tools` hands them out (creative only, no recipe). The packs are installed into
`behavior_packs`/`resource_packs` and enabled in the world pack lists on first start, then one
restart is required; the console says so. Clients must receive the resource pack for the icons
to show - set `texturepack-required=true` or hand out `/ca tools pack` (`.mcaddon`).

The selection outline and the paste preview are drawn **client side** through HologramLib
(DebugShape shapes and `viewBlock` block overrides): nothing is written to the world, the
preview is visible to the previewing player only, and teardown clears exactly its own cells -
never `viewClearAll`, which would also drop another plugin's overrides for that player.

The preview, the outline, the undo snapshot and the actual paste are driven by one cell mapping
(`transformCell` in `core/src/structure/Rotate.ts`, the same table `transformLayout` writes
with), so what you see is exactly what gets pasted. Rotation is anchored at the **minimum
corner of the paste box**, which is the block you clicked: turning the clipboard rearranges it
inside the box and swaps width/depth at 90°, but never slides the box sideways. Preview blocks
are not model-rotated - the paste does not turn block states, so the ghost shows the facing that
will really be written.

Two knobs exist for fine placement: `previewPivot` switches between turning the clipboard *in
place* and turning it *around the clicked cell* (which sends the box into the next quadrant),
and `/ca preview nudge <dx> <dy> <dz>` slides both the ghost and the paste by whole blocks. The
adjust wand does the same from the hotbar: right-click a block face to nudge along its normal,
sneak to go back, left-click to flip the pivot.

## Configuration

Full reference: **<https://owoser.github.io/CALL/#/user/config>**

`plugins/CALL/config/configs.jsonc` (JSON with comments). Since 3.1 the layout is
`assets/` (read-only resources) + `config/` (your configuration) + `data/` (your data);
an existing install is migrated automatically on first start.

Keys added in 2.0.0 / 3.x:

| Key | Default | Meaning |
|---|---|---|
| `areaDisplayMode` | `"wireframe"` | `wireframe` (server-side box, everyone sees it, no world writes) / `particle` / `text` / `structure_block` / `off`. |
| `toolItems` | `true` | Install and enable the bundled tool items (first start needs one restart). |
| `previewMode` | `"ghost"` | `ghost` = real block preview via per-client overrides, `wireframe` = outline only. |
| `previewMaxBlocks` | `8000` | Surface-block budget; the rest is not drawn and the preview reports the truncation. |
| `previewPivot` | `"inplace"` | `inplace` = the box stays on the anchor and only its contents turn; `anchor` = rotate around the clicked cell (the box swings into the next quadrant). |
| `previewCountdown` | `"always"` | Preview countdown on a boss bar (`always` / `never` / `op`); HUD mode controlled by `previewCountdownHud`. |
| `defaultSaveFormat` | `"sgpk"` | Default format for `/ca save` (`sgpk` single-file StructGenPack or `mcstructure`); internal snapshots use `sgpk`, both formats load seamlessly. |
| `default.pasteWithoutPreview` | `false` | When `false`, `call:wand_paste` requires an active preview first to prevent accidental pastes. |
| `default.skipAirOnPaste` | `true` | Skip air blocks when pasting/loading structures (preserves terrain & accelerates SGPK streaming; undo/redo always restore full volume). |
| `placeTickBudgetMs` | `15` | Per-tick write time budget in ms (5–45); yields automatically to keep 20 TPS while maximizing throughput (`traversalWaitTime` / `fillWaitTime` default `0`). |
| `placeBatchBlocks` | `2000` | Max cells written per batch before yielding (paced primarily by `placeTickBudgetMs`). |
| `maxPlaceBlocks` | `40000` | Single-shot block limit for shape generation. |
| `maxRestoreBlocks` | `2000000` | Per-64×64-slice limit for restore / paste / load / undo operations. |
| `chunkLoader` | `"tickingarea"` | How unloaded chunks are force-loaded (`none` to disable). |
| `chunkLoadTimeout` | `15000` | How long to wait for chunk load/generation, ms. |

Validate the pair offline with `npm run check:config`.

## Data

~~~
plugins/CALL/
  core/                   compiled program
  assets/                 read-only: lang/, icons, schemas, bin/CALL-CLI.exe
  config/                 your configuration
    configs.jsonc         global config (documented, with comments)
    userlist.json         whitelist
    permission.json       file-based whitelist
  data/                   your data
    nbt/                  .sgpk single-file & .mcstructure structures (private/public/copy/undo)
    shapes/               third-party shape packs
    import/ export/       import/export staging
    settings.json         per-player settings
    structures.json       per-player structure index
    area_display.json     crash journal for the selection highlight
  node_modules/           installed by LSE on first start (npm install --omit=dev)
~~~

> 3.0.x and earlier nested all of this under `userdata/`. 3.1.0 flattens it to
> `assets/` + `config/` + `data/` and migrates an existing install automatically on
> first start.

## Building

```bash
npm ci
npm run fetch-types     # re-vendor LSE declarations (only when bumping LSE)
npm run build           # -> dist/CALL-<version>.zip
npm run typecheck
npm run check:config
npm run check:docs
npm run check:version   # package.json / tooth.json / CHANGELOG must agree
```

`npm run fetch-types` needs `--use-system-ca` on machines behind a TLS-inspecting proxy;
the npm script already passes it.

## Testing against a real server

```bash
# build.json: { "bdsDir": "D:/path/to/server", "pluginDir": "CALL" }
npm run deploy          # build + copy into <bdsDir>/plugins/CALL
npm run test:unit       # offline: NBT codec + mirror/rotation (no server needed)
npm run test:live       # boots the server, runs tests/live, prints PASS/FAIL
npm run server:dev      # headless server with a console inbox (.console-in)
```

There is exactly **one** server: `build.json -> bdsDir` is the single source of truth for
deploy, `test:live` and the real-fixture unit tests. Keep no copy of a server inside the
repository - `dist/` is build output and `plugins/CALL/config` + `plugins/CALL/data` belong
to that server, so `npm run deploy` moves them aside and puts them back instead of wiping them.

`npm run test:live` is the regression net for the placement work: it asserts slicing
geometry, structure capture, `.mcstructure` round trips, shape placement and
copy -> paste, all against a real LeviLamina process.

## Feedback

| Channel | Where |
|---|---|
| QQ group (CALL 反馈\|交流) | <https://qm.qq.com/q/Divoxq6cSG> |
| GitHub Issues | <https://github.com/owoser/CALL/issues> |

## References

| Topic | Source |
|---|---|
| LegacyScriptEngine API (events, parameter types) | <https://docs.levimc.org/LegacyScriptEngine/zh/apis/> |
| HologramLib (fake blocks, wireframe, boss bar, swing) | <https://ieckseyr.github.io/HologramLib/levilamina/> |
| Documentation site | <https://owoser.github.io/CALL/> |
| Issue tracker | <https://github.com/owoser/CALL/issues> |

Agent-facing rules and the incident log: [AGENTS.md](./AGENTS.md),
[docs/dev/pitfalls.md](./docs/dev/pitfalls.md), [docs/dev/release.md](./docs/dev/release.md).

> Release is gated: no version bump, tag, release or artefact upload happens without an
> explicit maintainer instruction. One version is published once.

## Credits

- Original plugin, design and documentation: **superx101** (GPL-3.0).
- LL3 / LSE 0.22 port: **owoser**.
- StructGenPack (`.sgpk`) archive format: **Cascatelle** ([StructGenPack](https://github.com/Cascatelle/StructGenPack), Copyright (c) 2026 Cascatelle, MIT License).

Licensed under GPL-3.0-or-later - see [LICENSE](./LICENSE).
## Known limitations

- Restoring a region writes the primary block layer only: **block entity contents**
  (chests, signs, banners…) are not restored, and **waterlogged** blocks come back dry.
- A single restore is capped by `maxPlaceBlocks` (default 40000). Larger regions are
  refused with a clear message instead of stalling a tick; raise the cap at your own risk.
- `particle` selection display has not been confirmed to render on this platform;
  `structure_block` (the default) is the verified one.
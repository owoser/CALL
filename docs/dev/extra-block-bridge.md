# 含水层写入桥接规范（ExtraBlock Bridge）

CALL 已通过 StructGenPack（`.sgpk` Section 6）完整采集并保存基岩版第二方块层（含水台阶、含水楼梯、含水栅栏、含水告示牌等）。

由于 LegacyScriptEngine（LSE）脚本 API 没有暴露 `BlockSource::setExtraBlock`，CALL 在 [ExtraBlock.ts](../../core/src/holo/ExtraBlock.ts) 中约定了可选的 LegacyRemoteCall 导出。服务端一旦加载提供该导出的 C++ 模组（例如新版 `HologramLib` 或独立微型桥接），CALL 会在粘贴、加载、撤销时自动写回含水层并清理被覆盖格子的残留水层，无需改动 CALL 代码，也无需重新保存已有的 `.sgpk` 结构。

## RemoteCall 契约

CALL 按以下顺序探测导出（命中任一即启用）：

1. `HologramLib` :: `worldSetExtraBlock`
2. `ExtraBlockBridge` :: `setExtraBlock`
3. `CALLNative` :: `setExtraBlock`

签名：

```ts
(x: number, y: number, z: number, dimid: number, blockName: string, statesSnbt: string) => boolean
```

- `x, y, z, dimid`：方块整数坐标与维度 ID（`0` 主世界 / `1` 下界 / `2` 末地）。
- `blockName`：第二层方块名（如 `"minecraft:water"`、`"minecraft:lava"`；传入 `"minecraft:air"` 表示清除该格子的含水层）。
- `statesSnbt`：方块状态 SNBT 字符串（如 `"{liquid_depth:0}"` 或 `"{}"`）。
- 返回值：写入成功返回 `true`，区块未加载或维度无效返回 `false`。

## LeviLamina C++ 参考实现（约 30 行）

可直接加入 `HologramLib` 或编译为独立被动插件：

```cpp
#include <RemoteCallAPI.h>
#include <ll/api/service/Bedrock.h>
#include <mc/nbt/CompoundTag.h>
#include <mc/world/level/BlockSource.h>
#include <mc/world/level/Level.h>
#include <mc/world/level/block/Block.h>
#include <mc/world/level/dimension/Dimension.h>

void registerExtraBlockExport() {
    RemoteCall::exportAs("HologramLib", "worldSetExtraBlock",
        [](int x, int y, int z, int dimid, std::string const& name, std::string const& statesSnbt) -> bool {
            auto level = ll::service::getLevel();
            if (!level) return false;
            auto dim = level->getDimension(dimid).lock();
            if (!dim) return false;
            auto& region = dim->getBlockSourceFromMainChunkSource();
            BlockPos pos{x, y, z};
            if (!region.hasChunksAt(pos, 0, false)) return false;

            if (name.empty() || name == "minecraft:air") {
                return region.setExtraBlock(pos, Block::tryGetFromRegistry("minecraft:air").value(), 0);
            }
            auto states = CompoundTag::fromSnbt(statesSnbt);
            auto block = states
                ? Block::tryGetFromRegistry(name, *states)
                : Block::tryGetFromRegistry(name);
            if (!block) return false;
            return region.setExtraBlock(pos, *block, 0);
        });
}
```

## 验证方式

1. 启动日志中 HologramLib 状态行末尾出现 `含水✓`；
2. 游戏内执行 `/ca tools debug`，输出包含 `ExtraBlock(含水层写回): HologramLib.worldSetExtraBlock (已启用)`；
3. 复制或保存含水楼梯后粘贴，目标楼梯自动带水；撤销后残留水层同步清空。

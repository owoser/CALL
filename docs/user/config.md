# 配置参考

> **配置文件已精简**：`configs.json` 现在按功能分组，约 247 行；默认只绑定 CALL 自带的工具物品（`call:*`），原版物品（木棍、钟、斧头等）的绑定已移除，写了也不会触发。改完执行 `/ca reload` 生效。
> 配置文件带 `version`：升级插件后启动时会按新模板**自动重排版并补全注释**，用户取值原样保留，旧文件备份在 `config/backup/`。

?> 如果你不是服务器管理员，可以跳过本节。

## 配置文件在哪

配置文件的真实路径是：

~~~text
plugins/CALL/config/configs.jsonc
~~~

Windows 服务器上形如 `F:\SER-01\plugins\CALL\config\configs.jsonc`（旧版升级过来的可能是同目录下的 `configs.json`）。启动日志里也会打印一次这个绝对路径（`[CALL] config: ...`），不确定时直接看日志。

!> **原版文档写的 `CALL/assets/configs.json` 是笔误。**
原作者 1.6.1 的代码里配置一直写在 `config` 下；`plugins/CALL/assets/` 只放只读资源（`check.json`、`help.json`、`icons.json`、`item_texture.json`、`url.json`、`lang/*.lang`），**不要**去那里找。

## 目录职责

| 目录 | 内容 | 是否可改 |
|---|---|---|
| `plugins/CALL/core/` | 程序代码 | ❌ |
| `plugins/CALL/assets/` | 只读资源：语言包、图标、贴图索引、校验规则、导入导出工具 | ❌ 不要改 |
| `plugins/CALL/config/` | **configs.json（本文档）**、userlist.json（白名单）、permission.json | ✅ 你的配置 |
| `plugins/CALL/data/` | nbt/（结构切片）、shapes/（形状包）、import/、export/、settings.json、structures.json | ✅ 你的数据 |

> 3.0.x 及更早版本把配置和数据塞在一个嵌套了很多层级的目录里。
> 3.1.0 起改为上面这套三段式结构，**升级时会自动迁移**，详见[从 1.x / 2.0 升级](user/migrate.md)。

## 生效方式

- 配置**只在插件启动时读取**；
- 改完用 `/ca reload`（简写 `/ca r`）重载，或重启服务器；
- 文件是**带注释的 JSON**，语法写错会读取失败，建议改完立刻 `/ca reload` 看日志。

## 配置项

### 基础

| 键 | 默认值 | 可选值 | 说明 |
|---|---|---|---|
| `enable` | `true` | true / false | 总开关，关闭后 CALL 不加载任何功能 |
| `permission` | `"op"` | `all` / `op` / `customize` | 谁能用；`customize` 时配合 `config/userlist.json` 白名单 |
| `consoleLanguage` | `"zh_CN"` | zh_CN / zh_TW / en_US / ru_RU | 控制台语言 |
| `debugMod` | `false` | true / false | 输出调试日志（形状包开发时用） |
| `displayLogo` | `true` | true / false | 启动时打印字符 Logo |
| `suvivalModeActive` | `true` | true / false | 生存模式相关限制（键名沿用原版拼写） |

### 选区显示

| 键 | 默认值 | 可选值 | 说明 |
|---|---|---|---|
| `areaDisplayMode` | `"wireframe"` | `wireframe` / `particle` / `text` / `structure_block` / `off` | 选区显示方式。`wireframe`（3.2.0 默认）通过 HologramLib 发线框包，**全服玩家可见、不写世界**；`structure_block` 是旧做法（临时结构方块，会写世界）；没装 HologramLib 时 `wireframe` 自动退回粒子框 |
| `areaTextTipInterval` | `1000` | 250 – 10000 | 选区尺寸文字提示的刷新间隔（毫秒） |
| `holoMaxRenderDistance` | `256` | 16 – 512 | 线框的最远渲染距离，超出后客户端不再绘制（省带宽） |

### 工具物品（3.2.0 新增）

| 键 | 默认值 | 可选值 | 说明 |
|---|---|---|---|
| `version` | `1` | 整数 | **配置结构版本**（文件第一行）。任何键的新增/删除/改名都必须 +1；启动时版本不同会自动把新模板合并进来（你的值优先，缺失项与注释自动补齐），旧文件备份到 `config/backup/` |
| `toolItems` | `true` | true / false | 是否安装并启用内置工具物品。关闭后不再复制物品包，物品自然不可用 |
| `toolAirClick` | `true` | true / false | 手持工具时点击**空气**是否也响应（右键 = 主行为，左键 = 次行为）。左键空气依赖 HologramLib 的挥动计数，需要 26.51.10 / 26.60.6 及以上；缺失或过旧会自动禁用左键并提示。设 `false` 则只有点到方块才触发 |
| `toolSwingPollMs` | `200` | 100 – 1000 | 检测左键空气时读取挥动计数的间隔（毫秒）。越小越跟手，越大越省性能 |
| `wireframeTtlSeconds` | `0` | 0 – 120 | 给线框加「客户端存活时间」（秒）。`0` = 关闭（默认、推荐）：顺序依赖库的 destroy 清理。实测给形状设了寿命后客户端反而不认移除包（鬼影变多），所以默认关闭；只有确认需要时才开启 |
| `wireframeParkBeforeDestroy` | `false` | true / false | 旧版 HologramLib 的 `shapeDestroy` 客户端不生效，需要先把线框挪到地表下 512 格再删除。**库已修复（≥26.51.10 / ≥26.60.6）时插件会自动跳过这一步**；此项只用于强制开关（`true` = 强制先挪走，排查用）。用旧库时会自动启用并提示升级 |
| `wireframeResetAll` | `false` | true / false | 线框清理兜底：`false` = 只销毁插件自己登记的形状；`true` = 清理时调用库的 `shapeDestroyAll()` 把**所有**形状一并清掉（会连带其它模组画的形状，仅在出现残留时临时开启） |
| `previewTimeout` | `60` | 10 – 600 | 预览魔杖多久没操作就自动取消（秒） |
| `previewCountdown` | `"always"` | `always` / `auto` / `off` | 预览倒计时显示：`always` = 全程（默认），`auto` = 最后 20 秒，`off` = 不显示 |
| `previewCountdownHud` | `"auto"` | `auto` / `bar` / `actionbar` | 倒计时用哪种 HUD：`auto` = 能建 Boss 条就用（失败自动退动作栏），`bar` = 只用 Boss 条，`actionbar` = 只用动作栏（不依赖任何库，最稳） |
| `previewBossBarRebuild` | `true` | true / false | 库的 Boss 条 id 是 64 位值、过 JS 会丢精度而无法再寻址，`true` = 每秒整条重建一次（条照常倒计时）；若还有别的插件在用 Boss 条就设 `false`，倒计时改用动作栏 |
| `previewMode` | `"ghost"` | `ghost` / `wireframe` | `ghost` = 真方块预览（`viewBlock` 逐客户端方块覆盖，不写世界）+ 线框；`wireframe` = 只线框 |
| `previewPivot` | `"inplace"` | `inplace` / `anchor` | 旋转基准。`inplace` = 框停在落点、只转框内排布；`anchor` = 绕你点的那一格转，框会甩到相邻象限（可到落点负方向）。`/ca preview pivot` 切换，调整魔杖左键也能切 |
| `previewMaxBlocks` | `12000` | 200 – 200000 | **同屏上限（窗口预算）**。表面方块 ≤ 它：整块全量显示；超过：进入窗口模式，只显示玩家周围半径内的方块，按距离取前 N 个 |
| `previewRadius` | `48` | 16 – 192 | 窗口半径（格，玩家为中心的立方范围） |
| `previewUpdateDistance` | `8` | 2 – 32 | 玩家位移超过这么多格才重算窗口 |
| `silentContainerClear` | `true` | `true` / `false` | 粘贴/撤销**覆盖带物品的容器**前，先通过容器 API 逐格清空内容，这样替换方块时**不会把物品掉在地上**。设为 `false` 恢复原版（物品会掉出来） |
| `previewNearRadius` | `5` | 0 – 16 | 预览时玩家靠近多少格内的假方块**变成可穿过的硫磺立方体**（走进大建筑不再卡）。`0` = 关闭，恢复全部实心 |
| `previewNearInvisible` | `true` | `true` / `false` | 可穿过的立方体是否隐身。`true`：方块外观不变但能直接穿过；`false`：能看到一只吞着方块的"怪" |
| `previewNearScale` | `1` | 0.0625 – 10 | 可穿过立方体的缩放。`1` = 正常大小；若穿行时方块看起来像**微缩模型**就调大（例如 1.5） |
| `previewNearYOffset` | `0` | -1 – 1 | 可穿方块模型的**额外垂直偏移**（单位：**格**），叠加在内置实测基准 **-0.09** 之上。`0` 就已经和真方块齐平；个别方块有偏差时按 ±0.1 微调 |
| `previewNearCells` | `512` | 64 – 2048 | 单次注册的可穿格子上限（库每次调用整体替换集合，且受参数长度限制） |
| `previewMaxCells` | `800000` | 40000 – 4000000 | 选区格子数 ≤ 它：整块解析后按窗口显示；超过：自动切**按 64 切片懒解析**（任意大建筑都能看） |
| `previewSliceCache` | `8` | 2 – 64 | 懒解析模式缓存多少个已解析切片（LRU，只淘汰没有在显示的） |
| `previewPrefetch` | `16` | 0 – 64 | 朝玩家朝向那一侧多取几格，走动时前方不空白 |
| `previewOutline` | `true` | true / false | 窗口模式下额外画一层抽样「骨架」，站远处也能看出轮廓（懒解析模式下只有线框） |
| `previewOutlineStep` | `8` | 2 – 32 | 骨架抽样步长（越大越稀） |
| `previewBatchSize` | `1000` | 50 – 5000 | 每轮最多发多少格覆盖（**每轮上限**；实际发多少由下面的时间预算决定） |
| `previewTickBudgetMs` | `8` | 2 – 20 | 每轮发方块最多占用多少毫秒：快机器自动多发、慢机器自动少发，绝不卡主线程 |
| `previewBatchMode` | `"auto"` | `auto` / `off` | 批量下发开关。`auto` = 库支持 `blockBatch*` 就用（26.51.10 / 26.60.6 起自带）；`off` = 逐格下发（排查用） |
| `previewBatchCells` | `1024` | 128 – 4096 | 每次批量提交的格数。1024 正好是库的一个包；调大 = 调用更少、单次更重 |
| `previewBatchImmediate` | `256` | 0 – 1024 | 差量不超过这个格数时用 `immediate=true` 绕开库的分帧预算，让旋转/微调立刻可见（0 = 关闭） |
| `previewBatchPerTick` | `6` | 2 – 8 | 全局每 tick 最多提交几个批量调用；库的预算是全局 8 包/tick，这里留几个给别的功能 |
| `previewResendSeconds` | `45` | 0 – 120 | 客户端重载区块会丢掉假方块，插件还会按这个间隔重发一次（0 = 只靠区块变化触发；跨区块触发有 1.5 秒限流） |
| `previewBatchQueueMax` | `24` | 0 – 128 | 库内待发包数超过这个值就暂缓投喂（0 = 不限）：宁可慢一点，也不要灌爆客户端导致丢包残留 |
| `previewBlockEntity` | `true` | true / false | 预览里连带显示**方块实体内容**（旗帜图案、告示牌文字、箱子内容）。需要 HologramLib `blockFakeSetBlockEntity`（26.60.8 / 26.51.11 起），旧库自动跳过 |
| `previewBlockEntityMax` | `64` | 0 – 512 | 一次预览最多下发多少条方块实体数据（每条一个包）；超出部分只显示方块本体 |
| `pasteSyncBlockEntities` | `"fake"` | `fake` / `off` | 粘贴写完后是否用库把方块实体数据（旗帜图案/告示牌文字/箱子内容）重画给附近玩家。服务端数据本来就正确，客户端只缺那一个数据包；需要 HologramLib `26.60.8` / `26.51.11` 起 |
| `pasteSyncRadius` | `64` | 16 – 256 | 只重画这个范围内的在线玩家；更远的玩家随区块发送拿到正确数据 |
| `pasteSyncMax` | `256` | 0 – 4096 | 每个写入批次最多重画多少格（每条一个数据包）；超出只保留服务端正确数据 |
| `previewViewDistance` | `64` | 16 – 256 | 预览方块的可见距离 |
| `previewBlockScale` | `"1"` | 字符串 | 一个展示等于一个方块的缩放 |
| `previewBlockOffsetY` | `"0"` | 模型单位 | 库的模型偏移参数，一般保持 0 |
| `previewBlockYCorrection` | `0` | **格**，-8 – 8 | 残余竖直误差。用 `/ca preview probe` 测量：偏高 N 格就填 -N。3.6.0 起只影响 probe/calib 的物品展示，不影响方块预览 |

### 数量与上限

| 键 | 默认值 | 范围 | 说明 |
|---|---|---|---|
| `defaultSaveFormat` | `"sgpk"` | `sgpk` / `mcstructure` | 手动保存结构的默认格式：`sgpk` 为 StructGenPack 单文件格式（推荐），`mcstructure` 为基岩原生格式；复制剪贴板、撤销/重做与堆叠等内部快照固定使用单文件 `sgpk`，同时兼容加载旧 `.mcstructure` |
| `maxSaveStructure` | `30` | 0 – 200 | 每个玩家最多保存多少个结构 |
| `maxUndoStep` | `5` | 0 – 100 | 撤销 / 重做的最大步数 |
| `maxPlaceBlocks` | `40000` | 1000 – 200000 | **形状生成**单次最大方块数 |
| `maxRestoreBlocks` | `2000000` | 40000 – 20000000 | **撤销 / 重做 / 粘贴 / 载入**单个 64×64 分片的最大方块数上限（单文件 `.sgpk` 流式直写按最大 64×64 分片口径校验，因此数百万格的多分片建筑也可正常粘贴与撤销） |
| `placeBatchBlocks` | `2000` | 50 – 5000 | 逐块写回时每批最大实际写入块数上限；让出节奏优先由 `placeTickBudgetMs` 决定 |
| `placeTickBudgetMs` | `15` | 5 – 45 | 单 tick 最大写入耗时预算（毫秒）；默认 `15ms` 兼顾 20 TPS 流畅与高速写入，服主可按机器性能调至 `20`–`25` 追求更快速度 |
| `viewMaxDistance` | `150` | 1 – 300 | 视野选区的最远距离 |

### 区块加载与指令节奏

| 键 | 默认值 | 可选值 / 范围 | 说明 |
|---|---|---|---|
| `chunkLoader` | `"tickingarea"` | `tickingarea` / `none` | 用 `/tickingarea` 常加载区块（**不会移动玩家**）。设成 `none` 后远程大选区会失败 |
| `chunkLoadTimeout` | `15000` | 500 – 60000 | 等待区块加载 / 生成的超时（毫秒）。大选区首次需要生成新区块，太小时会失败 |
| `traversalWaitTime` | `0` | 0 – 10000 | 分片间的额外固定间隔（毫秒）；`0` 表示按 `placeTickBudgetMs` 自动时间片让出，不空等 |
| `fillWaitTime` | `0` | 0 – 1000 | 填充指令间的额外固定间隔（毫秒）；`0` 表示按 `placeTickBudgetMs` 自动时间片让出 |

### 新玩家默认设置（`default` 对象）

`default` 决定新玩家第一次进服时的个人设置；进服后玩家可在菜单里自行修改（存于 `data/settings.json`）。

| 子键 | 默认值 | 说明 |
|---|---|---|
| `enable` | `true` | 是否启用该玩家的 CALL |
| `saveArea` | `false` | 复制时是否同时保存选区 |
| `saveUndo` | `true` | 是否保存撤销快照 |
| `saveCopy` | `false` | 是否保存复制内容 |
| `saveEntity` | `true` | 是否保存实体 |
| `areaTextShow` | `true` | 是否显示选区尺寸文字 |
| `displayArea` | `true` | 是否显示选区 |
| `displayProgressBar` | `true` | 是否显示进度信息（方式由 `previewCountdownHud` 决定：动作栏或 Boss 条） |
| `loadChuckTip` | `true` | 加载区块时是否提示 |
| `textureSelectorMode` | `false` | 材质选区模式 |
| `pasteWithoutPreview` | `false` | 是否允许未开启预览时直接用粘贴魔杖粘贴（`false` = 必须先用预览魔杖确认位置，防止误触） |
| `skipAirOnPaste` | `true` | 忽略空气粘贴（默认 `true`：粘贴/加载时跳过空气，不破坏原地形且利用 SGPK 空气剔除大幅提速；撤销/重做不受影响） |
| `barReplace` / `barReplaced` | `0` / `1` | 填充时的"替换前 / 后"行为（0–10） |

## 已废弃的键

下列键**仍存在于配置文件中**（兼容 1.x 旧文件），但 **3.x 代码不会读取**，改了没有效果；可以保留也可以自行删除。

| 键 | 原用途 | 现状 |
|---|---|---|
| `maxLoadCheckNum` | 旧的区块加载重试次数 | 已由 `chunkLoadTimeout` 取代 |

?> 原版文档还提到 `oldCommandType`、`outputCmd` —— 这两个键在 3.x 里完全不存在，写进去会被忽略。

## 改错了怎么办

- 只是值写错：按上表填回默认值，然后 `/ca reload`；
- 文件解析不了：删掉 `plugins/CALL/config/configs.jsonc` 后重启，插件会从内置模板重新生成默认配置（覆盖配置项本身，玩家数据与结构文件不受影响）。
# 使用 VL3D

[English](USAGE.md)

## 第一次打开

安装依赖后运行 `./bin/vl3d gui --no-oa`，点击 **Load example**。它打开完全合成的
八边形电感 `examples/octagon-inductor.json`，无需 Cadence、PDK 或私有缓存。
选择 `UNDERPASS` 模块，在 pin 列表点击 **P2**。默认 **Physical geometry** 模式
会沿 M5 下穿线经 V5 过孔阵列追到 M6 螺旋，共 6 个图形。

浏览器界面的 **Example** 入口打开合成的物理追踪示例：选择 `TRACE/ROUTE`，点击
pin **IN**，应通过 M1/V1/M2/V2/M3 选中 8 个图形；没有 VIA 的交叉线、真实间隙和多边形孔洞
保持断开。也可以从文件入口打开 `examples/physical-trace-demo.json`。

## 加载自己的版图

原生界面的主要入口是 **Open file**、**OA library**、**Load example** 和
**Load setup**。Open file 选择 JSON/JSON.gz、GDS/GDSII 或 OAS/OASIS；OA library
选择库目录或包含 `cds.lib` / `lib.defs` 的工程。出现候选库或 top cell 时先选定
候选，再继续加载。Load setup 集中显示加载所需的输入及自动检测结果。

浏览器点击 **Load**，在同一个窗口选择三种来源：

| 来源 | 选择什么 | 所需环境 |
|---|---|---|
| Layout file · browser JSON | 浏览器文件选择器中的 JSON/JSON.gz | 无需 Cadence；可直接打开已包含 pins 的 annotated JSON。 |
| OA library | 服务器所在机器上的 OA 库/工程绝对路径 | 可用 Virtuoso、Cadence env、库映射及依赖技术库。 |
| Local file path · GDS/OAS/JSON | 服务器所在机器上的文件绝对路径 | GDS/OAS 需要现有 gdstk 或完整 KLayout；JSON 无需 Cadence。 |

OA 的 cell 候选直接显示在 Load 窗口，选择后继续打开。通过远程浏览器访问时，
OA 和 Local file path 中的路径仍属于**运行 VL3D 的机器**；只有 browser JSON
来源使用浏览器文件选择器，不能把浏览器电脑路径填成服务器路径。

`cds.lib`、Cadence env、PDK profile、layer map 和可选 pin annotations 都在
主加载设置中，按当前来源显示。先查看 Automatic / Selected / Needs input 状态：
自动找到时可继续；缺少条件时在对应字段补齐，候选不唯一时选择一项。配置 profile
只表明其来源，不能证明工艺规则完整。GDS/OAS 没有 pin 时仍可看模型；要按端口
追线，按 [Pin 注解流程](PIN_ANNOTATION.zh-CN.md) 准备明确的 sidecar。

**Advanced** 只保留库名、views、额外 profile 目录、资源模式和 strict 等选项。
历史保存的显式设置会继续生效，更换工程时应检查主加载窗口的当前值；临时选择
库候选不会重写站点配置。普通 OA 导出可以调用可用的 Virtuoso，无需另开其 GUI。
VL3D 自身采用 MIT 许可，没有激活码或账号；OA 导出使用用户已有的 Cadence 环境。

原生文件导入与模型编译期间可使用 **Cancel load**；取消不会替换当前模型。
OA prepare/export 当前是同步阶段，需要等待完成，不能把它当成可中断的导入任务。

JSON 必须已归一化为微米。遇到 nm/dbu 等单位提示时，按 [Layout JSON 单位合同](LAYOUT_JSON.md)
一致转换全部几何，不能只改 units 字段来绕过校验。

直接 JSON 使用文件内已确认的层规则，主加载不会把 profile/map 假装重新应用到 JSON。需要更改数字层含义时，应重新导入原 GDS/OAS 并选择映射，或取得正确的 OA 导出。取消或失败的新文件加载会保留旧版图及其 OA 会话。

### 版图文件变化时自动重载

由本机服务打开的版图（库中的 cell、**Local file path**、内置示例）在文件变化后会自动重新读取，状态栏显示
`reloaded 12:03:05`，鼠标停留可看哪些 cell 变了。视角、层显隐、选中的 net / 模块 / pin（按名字重新找）、剖切面、
当前分析模式及其参数都保留；正在拖动视角时不重载。文件写了一半时会等它写完；读不出来（损坏、不是有效 JSON）
则保留屏幕上的版图，状态栏显示 `reload failed`，下次文件变化再试。

| 来源 | 看哪些文件 | 变化后 |
|---|---|---|
| 版图 JSON（data 目录、示例） | 该 `.json` 及其 `.json.gz` | 重新读取 |
| Local file path 导入的 GDS/OAS/JSON | 原文件，以及当时用的 layer map、PDK profile、pin sidecar | 按上次的设置重新导入，再读取 |
| OA 导出 | 版图及其子模块的 OA 文件，以及导出的 JSON | Virtuoso 还在待命（见下）时自动重新导出并重载；否则状态栏提示 `source changed — refresh`，点击后才导出 |
| 浏览器里选择或拖入的文件、静态网页 | 无法监视 | 不显示按钮 |

**View options → When the file changes** 可选 **Reload**（默认）、**Tell me**（只提示 `file changed — reload`，点击才重载）、
**Do not look**（完全不查看）。状态栏的按钮随时可以手动重载。

OA 版图从 **Load → OA library** 打开，还是用地址、书签打开，都一样跟随库里的改动：服务器记得每个版图上次是用哪个库、哪些设置
导出的（私有状态目录），没有记录时用配置的 `cds.lib`。库在这台机器上已找不到时，状态栏按钮显示 `Read export again`，
提示看不到库里的改动，不会显示“已重载”。

重载只读入和处理变化的图形；插件会收到变化的图形清单（[EXTENSION_API.md](EXTENSION_API.md#what-changed-in-a-reload)），
只重算受影响的部分。

### 从命令行导出 OA 版图

```
tools/export_layouts.sh --lib LIB --cells CELL --cds-lib /project/cds.lib --cadence-env /project/env.sh \
  --profile my-process.json --data-dir /project/vl3d-data
vl3d web --data-dir /project/vl3d-data
```

- 不写 `--data-dir` 时用 `~/.cache/vl3d/data`，即 `vl3d web` 的默认目录。manifest 总是写在数据目录里；数据目录里的 cell
  会列在首页、cell 下拉框和 **Load** 窗口。
- 重复同一条命令即可更新，打开着的页面会自动重载。
- 层次深度和图形数的限值按资源档（`VL3D_RESOURCE_MODE`，默认 `balanced`）；版图超出时自动放宽到 `large` 档并提示。用
  `--max-depth` 等选项明确指定的限值不会放宽，缺了哪几层、多少图形会写在导出结果和状态栏里。
- 启动 Virtuoso 之前先检查 profile；字段写错时立即报错并列出允许的字段。
- `--watch`：命令一直运行，版图或其子模块一保存就重新导出。

### 待命的 Virtuoso 与 license

第一次导出（浏览器里或命令行）启动一个 `virtuoso -nograph`，之后它待命：再导出时只读取保存过的 cell，其余沿用，几秒完成。
**待命期间占用一个 Virtuoso license**，10 分钟没有导出就自动退出。`vl3d web` 一结束（正常停止、被终止或崩溃），它
在几秒内跟着退出，正在进行的导出也会中断；命令行在这段时间内用过、或另一个查看器还在用时除外。

| 要做的事 | 怎么做 |
|---|---|
| 改待命时间 | 配置 `oaSessionMinutes`、环境变量 `VL3D_OA_SESSION_MINUTES`，或 `export_layouts.sh --session-minutes N` |
| 不待命 | 时间设为 0，或 `export_layouts.sh --no-session` |
| 查看、立即结束 | `export_layouts.sh --status --cds-lib FILE`、`--stop`（与导出时相同的 `--cds-lib` 和 `--cadence-env`） |
| 全部重新读取 | `export_layouts.sh --full` |

待命进程每个用户、每个 `cds.lib` 一个，只接受本用户的请求。工艺库或 PCell 本身改动后会自动全部重读。

### 从自己的 Virtuoso 推送

不想多占 license，或想看**还没保存**的改动时，在 CIW（或 `.cdsinit`）里：

```
load("VL3D 安装目录/tools/vl3d_push.il")
vl3dPush()                                当前窗口的版图
vl3dPushSetup(?key "Ctrl<Key>F9")         绑定到版图编辑器的按键
vl3dPushSetup(?afterSave t)               保存后自动推送
```

第一次推送要描述整个版图，这段时间 Virtuoso 无响应（17 万个图形约 6 秒）；以后只描述改过的 cell，约 1 秒。推送写入查看器的
数据目录（默认 `~/.cache/vl3d/data`），打开着的页面自动重载。其他设置：`?dataDir`、`?cdsLib`（默认当前目录的
`cds.lib`）、`?profile`、`?python`。脚本只读版图，不保存也不修改。
推送用到一个辅助进程（不占 license，记住上次的版图）；查看器或这个 Virtuoso 退出后，它随即退出，否则 10 分钟无推送后退出。

### OA layouts as root

Virtuoso 不以 root 身份启动。以 root 运行的查看器自动换成**库目录的属主**运行环境脚本、Virtuoso 和转换，结果检查后
再复制进自己的数据目录；页面上的操作没有区别。那个账户的中间文件在 `/var/tmp/vl3d-<uid>`（环境变量 `VL3D_OA_EXCHANGE_DIR` 可换掉 `/var/tmp`），只有它自己和 root 能读；
交接用的版图在待命进程退出时删掉。

以下情况报 `VL3D-E3011`：库目录属于 root，或库的属主读不到 VL3D 的安装目录（例如装在 `/root` 下）。此时可以：

1. 整个查看器用普通用户启动：`runuser -u OWNER -- vl3d web`。
2. 用普通用户导出，root 只查看（`export_layouts.sh` 本身不以 root 运行）：
   `runuser -u OWNER -- tools/export_layouts.sh … --data-dir DIR`，然后在 **Load** 里选
   **Local file path**，填 `DIR` 里的 `.json`。重新导出后页面同样会自动更新。

### 同名的版图

用 **Local file path** 导入的文件与数据目录里已有的 cell 同名、但不是同一个文件时，两者并存：后来的以文件名区分，例如
`TOP · edited.json`，各自跟随自己的文件重载。再次导入同一个文件会更新它自己；文件没有变化时直接打开，不重新导入。

## 层级和 pin

左侧层级树按实际实例路径区分模块，同一个 master 的不同实例可以分别选中。
模块选择包含其后代图形；pin 列表显示所选层级自己的端口。
同时选择多个模块时，列表保留完整实例路径以区分重名 pin。

选中模块后可查看其 pin 标记，并从列表选一项开始追踪。默认 Physical geometry
按真实几何连通；需要查看源数据的 net 注释时，明确切换为 **Named nets**。
Named nets 使用带实例作用域的 net 和父子端口映射，不会仅凭不同模块中的名字
相同就合并网络。

要练习 Named nets，可打开 `examples/hierarchy-demo.json`，切换模式后选择
`DEMO/U1` 的 A：它连到顶层 IN 和 `DEMO/U1/M0` 的 G，不混入 `DEMO/U2` 的 A。
选择子模块 `DEMO/U1/M0` 后，pin 列表改为该层级自己的 G。

### 物理连通追踪

pin 面板默认使用 **Physical geometry**；选中一个 pin 即开始追踪。此模式按
真实金属多边形接触和明确的 CT/VIA 上下层连接追踪，也能选中没有 net 名称的走线。
默认追到器件端口为止，不穿过 MOS、电阻、电容、电感内部把不同端口合并。
**Whole layout** 跨层级追踪；**Selected modules** 只在所选模块及后代内追踪，
线路延伸出范围时提示不完整。可以随时取消，切 pin 或版图也会取消旧任务。

同一个端口的多个 pin 图形都会作为种子；如果它们实际不连通，结果分别列出
连通分量并提示歧义。Trace details/diagnostics 显示规则、缺失信息和资源限制。
完整结果独立缓存，源文件或规则改变后自动失效。

可以打开 `examples/physical-trace-demo.json` 验证：`TRACE/ROUTE` 的 IN 跨三层
金属追出 8 个图形；无 VIA 的交叉线、真实间隙和多边形孔洞不会被误连。
示例完全合成，不需要 Cadence 或 PDK。

**数据边界**：旧 OA 导出应 Refresh，以修正旧 pathSeg 外框数据并补齐器件边界和真实 VIA 定义。缺少
这些证据时，几何结果会标记不完整，不能冒充验证过的电气网络。GDS/OAS 通常
缺少 pin 和器件语义，未标注端口的文件可按 [Pin 注解流程](PIN_ANNOTATION.zh-CN.md) 添加明确的端口图形，或使用 OA 导出。
浏览器直接提交的 JSON 超过 64 MiB 时使用桌面端 Open file。详细合同与验证
见[物理追踪说明](NET_TRACING_PLAN.md)。

## 查找与定位

顶部搜索框（`/` 聚焦）同时搜 pin、模块、net、文本标签、层和 master cell：

- 模糊匹配：忽略 `_ - . /` 等分隔符（`vddcore` 能找到 `VDD_CORE`），也接受按词首的缩写（`bsn` → `bias_n`）。
- 通配符 `*`、`?`，以及类型前缀 `p:` pin、`m:` 模块、`n:` net、`t:` 文本标签、`l:` 层、`c:` master，例如 `n:OUT*`。
- 结果头部给总数和各类数量，每类先列 6 条，“Show more” 展开该类；匹配的字符加下划线。
  空搜索框列出本版图最近找过的对象（保存在本浏览器）。
- ↑/↓ 在结果间移动时，三维视图即时预亮该对象（不改变选择、不移动相机，对象在屏幕外时边缘出现箭头）；
  Enter 选中并飞过去，Esc 取消预亮并关闭列表。
- Ctrl+Enter 或结果行右侧的 “+” 把 net/模块加入当前选择；多条 net 各用一种颜色，视口左上角的图例可逐个移除。
  `n:OUT*` 这类查询的结果头部有 “Select all”，Ctrl+Shift+Enter 同效。
- 文本标签（GDS/OAS 导入的 `labels`）也可搜索；没有 pin 的版图里它们与 pin 同级排序并默认在视图中显示（Appearance → Text labels）。
  选中标签后视图飞到该处并出现旗标，点击旗标即以该处图形为种子做一次物理追踪。

在视图里直接指认：

- 悬停：提示框显示层 · net · 所属模块路径 · 尺寸（Appearance → Hover info 可关）。
- 单击：选中图形所在 net；图形没有 net 名时只选中该图形，检查器里提供 **Trace from shape**（不会自动追踪）。
  双击选中图形所属模块；Alt+点击在光标下叠在一起的图形之间逐层下探；Ctrl+单击追加 net。
- 右键（或视口获得焦点时按 Shift+F10）：选 net / 追加 net / 从此图形追踪 / 选模块 / 只看这一层 / 隐藏这一层 / 在此剖切 / 复制名称。
- 选中对象在屏幕外时视口边缘出现箭头，点击即飞过去；左下角俯视小地图（`M` 折叠）显示版图密度、顶层模块、当前视野和选中对象，点击或拖动跳转。
- 拉远时大模块上方浮出模块名，拉近后消失；选中 net 时其上的 pin 名带引线标出。
- 层次树行悬停即在三维里预亮；检查器顶部的路径面包屑可逐级选中上层模块。
  **Only**（`I`）只显示所选模块，**Hide**（Shift+`I`）隐藏它，`I` 或图例上的 × 恢复。
- 右上 **Examples** 菜单打开仓库自带的示例，URL 参数 `?example=<id>` 可直达
  （`physical-trace`、`octagon-inductor`、`twin-coils`、`hierarchy-demo`、`pin-annotation-layout`）。

## 截面、拉层与视角

- **Section**（`S`）：竖直剖切面，X/Y 两个方向按钮，Angle 可设任意角度，Position 滑条或 `[`/`]`（Shift 加快）移动；
  剖开的金属按层色填充并带细斜纹，另一侧默认以淡幽灵显示（可关），**Flip** 保留另一侧。
  **Along selection** 把剖面放在所选 net（或图形、模块）最长直段的中点并垂直切过它，适合看过孔堆叠、层间距和 MOM 叉指。
- **剖面标尺**（View options → Section ruler，剖切时默认显示）：左侧一列给出每层厚度、z 范围、到下层金属的介质间距，
  版图数据里有方阻或电导率时附方阻，近似高度前加 “≈”；剖面上标出导体截面宽度与同层间距，屏幕上太小的不标，拉近后自动出现更多。
  **Measure on the cut**：在剖面上点两点，给出直线、水平、竖直距离（自动吸附导体边缘与层面，Esc 结束）。
  所有数值都是物理 µm，图中 Z 方向是放大显示的，倍率写在标签里。要看到标注，请从被切掉的一侧看剖面（或按 Flip）。
- **Explode**（`E`）把层间拉开（有限时长动画，系统设置减少动态效果时直接跳变），左侧浮标显示层名与高度；
  “Layer gap” 滑条可细调。过孔随上下层自动拉伸，只改变显示。
- 选中对象在静止帧会加描边与光晕（Appearance → Outline），其余几何淡化时顶层金属保留更多颜色和轮廓；
  Depth shading 让下层略暗，便于看出上下关系。拖动时这些效果都关闭，停下后恢复。
- **Saved views**：保存相机、选择、层显隐、剖切和隔离状态并命名；“Link” / “Copy link to this view” 复制带 `viewState` 参数的 URL。
- `?` 打开完整的键位与鼠标帮助。

## 视图选项

**Appearance & visibility → View options** 列出所有可选的显示与交互功能（描边、分层淡化、悬停提示、单击选择、右键菜单、
pin 名、模块名、文本标签、小地图、离屏箭头、按层明暗、剖切面及其幽灵与封盖、拉层、视角书签、边线、画质、过孔 LOD、运动预览），
按组排列，可按名称筛选，每项带一句说明和代价标记：*free*（不用就没有开销）、*light*（交互时少量开销）、*frame*（开启后静止帧多做一些工作）。
关闭的功能不挂监听、不建 DOM 或 GL 对象，也不参与每帧绘制。设置按浏览器记住。

没有 GPU 时，**Software-rendering geometry**（默认 Auto）把矩形与过孔合并成块再画，只画朝向相机的面，放大时跳过视野外的部分，
静止帧快数倍，画面与关闭时一致（只有轮廓线处的细微差别）。**Simplify small vias** 可再把屏幕上窄于给定像素的过孔只画顶面，
远视角略快，但远处的过孔柱会消失，默认 0（不简化）。
有 GPU 的机器上 Auto 不启用。

**Fast selection and analysis updates**（默认 Auto，仅在没有 GPU 时启用）：相机静止时把版图存成一张底图，之后选中别的 net、换热力图、
拖时间、压暗其余图形、点云阈值都只重画涉及的图形，不再整幅重画。相机、层、主题等一变就重建底图；
透明显示、X-ray、线框和剖切幽灵下自动按完整方式绘制。与完整重画相比只有轮廓线处和压暗的图形有细微差别。

**Selection in front**（默认关）：选中或着色的图形画在遮挡它的金属前面，供电环、线圈下面的内层 net 也能看见；它们之间仍按前后关系遮挡。

**Camera flights**（默认 Auto）：没有 GPU 时，查找或跳到某个对象直接到位，不再逐帧飞行；选 On 恢复飞行。

- 预设：**Defaults**、**Low resource**（没有 GPU、软件渲染时推荐：关描边与幽灵、剖切不画幽灵、模块名最多 8 个、画质 Fast）、**All off**。
  第一次在软件渲染的浏览器里打开时自动采用 Low resource 并提示一次；改过任何选项后不再自动覆盖。
- URL：`?viewOptions=off,minimap=1`（预设名与 `id=值`，只对本次生效）、`?lowResource=1` / `0`。
- 原有开关（`#outlineToggle`、`#hoverInfoToggle`、`#edgeDetail`、`#qualitySelect` 等）保留 id，移入对应的行。

## 层识别与三维显示

默认显示金属、VIA、poly/GT 和 contact/CT。active/DIFF/AA、well、implant、
marker、dummy 等用途不作为默认导体实体显示。层名和 purpose 一起决定分类。
“全部线路/图层”也仅启用导体层，不会重新打开 active 或 well。

OA 优先使用 technology library 和命名层信息。GDS/OAS 的 layer/datatype
数字没有跨 PDK 的统一含义；识别不明确时在主 **Load / Load setup** 选择正确的 PDK
profile 或 stream layer map。未知数字层保留数据并提示映射，默认不当成金属。
仓库只附带 generic 与虚构的 example-process profile，真实工艺请使用你自己的 profile。
自定义 profile 支持额外层名、VIA 端点和 stack 信息。

层厚和间距缺少可信技术数据时属于近似显示。Z 缩放只用于观察，不改变源坐标。
默认沿用原视效，但标明实际 Z 10×；原生界面的 **Z 1×** 按钮恢复等比例坐标。
这只消除视觉放大，不会把近似工艺层厚变成校准数据。
左键拖动旋转，Shift+左键、中键或右键拖动平移，滚轮缩放，**Fit** 适配窗口。
移动时使用 fast preview，停止后恢复细节。

## 等待与进度（浏览器客户端）

打开、导入、导出版图，重新加载，启动插件后端，没有 GPU 时重画大版图，以及插件的计算，都在画面右下角各占一行：正在做什么、第几步、
完成多少、已用多久，能估准时还有剩余时间。估不出时只显示当前步骤和时间，不会编一个百分比。下方的小标签可以把它们收起，只留个数；
能取消的有 **Cancel**；出错的一行会留到你点 **Dismiss**。

## 工艺数据与无源器件（浏览器客户端）

- **Technology…**（左侧 *Layers* 栏）：一张表列出每层的厚度、高度、材料、厚/薄分类、电导率、方阻、过孔每 cut 电阻和电流限值
  （平均 / RMS / 峰值）。点一行，在下方编辑区改；**Apply to** 可一次改同类的所有层（例如全部薄铜）；清空输入框或点
  值旁的 **Undo** 恢复原值。每个值都标明来源：*profile*（层 profile）、*yours*（你改的）、*estimate*（按材料、厚度和自热估算的限值）、*default*（通用值）、
  *assumed* / *derived*（假定 / 换算）。修改按工艺（profile id）保存在运行查看器的机器上，可导出、导入 JSON。
  猜的值确认无误时点 **Confirm** 就算你的值。
  **标 estimate 的限值是按材料和发热估的通用值，不是工艺规则**：可以直接改，也可以在提示栏里改估算假设
  （允许温升、芯片温度、介质热导率、参考线宽、脉冲长度），估算值随之重算，你改过的值不变；签核前请换成 PDK 的数值，也可以写进 profile 的
  `electrical.limits`（见 [LAYER_PROFILES.md](LAYER_PROFILES.md)）。
- **层高与间距**：改 *Thickness*、*Height* 或 *Gap below*（到下一层走线的介质厚度）时，默认只动这一层和它的过孔；把 *Layers above* 选成
  *Move along*，上方各层才随动。版图没有真实层高时，各层的高度可以按任意顺序填：填过的保持不变，还没填的按层序排在它们之间。
  层与层交叠或上下次序颠倒时，窗口上方的 *to check* 会列出来。三维画面也按这些高度画：原来只有占位高度的，关掉窗口就重画；版图自带真实高度的，点
  **Draw at these heights** 才重画。
- **Dielectrics** 页：各层间介质的厚度和介电常数、衬底。没有数据时可以先按层自动铺一套，再逐条改。
- **Layer roles** 页：版图里每一层是什么（金属 / 过孔 / 接触 / poly / 扩散 / 标记 / 忽略），或等同于另一层。没有任何工艺数据的 GDS 可以从这里
  开始手工建一套层栈：先定每层的角色，再从下往上填金属的厚度和间距，然后选过孔连接的两层，最后是介质；
  **Save as layer profile** 存成层 profile，下次导入时直接使用。
- 窗口上方按插件列出哪些结果还建立在占位值上，点开可以看到缺哪几项并跳过去填。
- **Passives**（右侧 Inspector，默认折叠）：列出电感和变压器及其端口、抽头，点一下定位。按名字识别；识别错了或漏了，
  在三维视图或层级树上右键选 **Mark … as inductor / transformer** 或 **Unmark …**，按版图记住；换浏览器或换机器用 **Export / Import…**。

## 分析插件（浏览器）

查看器本身不做分析，**Analysis ▾** 菜单里的模式都来自插件。三个官方插件：

- **RCprobe**：每条 net 的寄生 C / R 列表，以及所选 net 耦合最强的邻居；
- **EMprobe**：线圈周围的磁场（点云、等值壳、切面）、趋肤深度占线宽的比例、禁区清单；
- **Iprobe**：把仿真电流映射到版图，按每段线宽算电流密度并与各层限值比较。

三个插件各有自己的仓库，全装或只装其中几个的命令见 [PLUGINS.md](PLUGINS.md)。菜单底部的 **Manage plugins…** 可启用、停用插件，查看来源、后端状态和
最近的错误。同一时刻只有一个模式，选 **Off** 退出。各模式的用法见插件自己的文档。

**Excitation…**（有分析模式时出现在菜单旁）载入端口电流文件，格式见 [EXCITATION.md](EXCITATION.md)；
`examples/excitation-octagon.json` 对应自带的 *Octagon inductor* 示例。没有文件时各模式用自己的默认值。

以前的链接 `?mode=em-field` 和 `?em=1` 现在打开 EMprobe；没有安装时会提示怎样安装。

## 看到“不完整”后如何处理

先展开追踪详情，按实际原因处理：

| 提示或缺少的信息 | 下一步 |
|---|---|
| 没有 pin | 用 [Pin 注解工具](PIN_ANNOTATION.zh-CN.md) 录入已知端口，或加载带端口的 OA 导出；不能从文字标签猜 pin。 |
| 未知数字层、VIA 端点缺失/未确认 | 选择正确的 profile 或 layer map，填写经确认的上下层关系后重新导入；单纯 Refresh 不会得到缺少的技术规则。 |
| 旧 `pathSeg`、旧器件元数据、导出截断 | 更新导出器后重新导出；截断时调整导出深度/数量或缩小输入，再检查详情中的新计数。 |
| `trace-stop-layer-semantics-unconfirmed` | 这是当前 PDK 派生停层语义尚未证明充分的合同限制。即使已经导出实际 VIA 和器件分类，也可能出现；反复 Refresh 无法解决。保留 limited 标记，按文档评估已确认的路由域。 |
| 路线超出所选模块 | 切换 **Whole layout** 再追踪。 |
| 内存、图形数或时间上限 | 先查看具体上限；缩小输入或使用更合适的资源设置。选择更小模块只限制遍历范围，并不缩小最初的整份输入索引。 |

PDK profile 的“已配置”只说明采用了哪个配置来源，不表示电气规则完整。
三维层栈近似、缺失连接规则和派生器件规则限制是不同问题；详情中的具体原因决定下一步。

## 开发与公开验证

启动 Web 服务后，运行 `node tools/verify_viewer.mjs --url http://127.0.0.1:5177/`。
默认只加载仓库的合成 hierarchy/physical 示例，验证层级、pin 和 8 图形物理连通结果；
不依赖私有缓存或 Cadence。需要现有 Node/Chromium 与 Python 运行环境。


`python3 tools/build_stress_layout.py --dry-run` 默认复制公开的 `hierarchy-demo.json`
为四实例合成压力版图，默认目标 `VL3D_STRESS/DEMO_x4/layout`。移除 `--dry-run`
才向用户缓存写入生成数据。额外总线和端口明确属于 synthetic 测试图形，不是电路提取结果。
可用 `--input /absolute/layout.json` 选择自己有权使用的数据；源码和 OA 原库不被修改。

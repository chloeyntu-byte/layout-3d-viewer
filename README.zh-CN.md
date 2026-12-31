# Layout 3D Viewer（VL3D）

[English](README.md)

IC 版图的三维引擎。打开 JSON、GDSII、OASIS（可选 Virtuoso OA 库），转过来看平面视图里被遮住的金属，在一个搜索框里找 pin、子模块和 net，剖切、拉层，并沿过孔追踪一条 net。分析功能由[插件](#插件)提供：寄生、电流、磁场，或你自己写的。MIT 许可，本地运行。产品页：[rf-fieldwork.com/layout](https://rf-fieldwork.com/layout/)。

![LC VCO 版图三维视图：带图形化屏蔽的电感，前方是电容阵列和电源线](docs/screenshots/web-overview.webp)

*浏览器客户端，LC VCO 版图，约 12.4 万个图形；库名、器件名和层名已换成通用名，叠层数据为虚构。*

## 功能

- 打开 schema-v2 版图 JSON（`.json` / `.json.gz`）和 GDSII / OASIS 流文件（优先 gdstk，KLayout 为可选回退），可附带你自己提供的 layer map / layer profile。
- 可旋转的三维场景：真实透视相机、手动 Z 显示缩放，拖动时使用快速预览。
- 层级浏览：搜索并高亮 instance 与 master，各层级独立的 pin，按层显示开关，以及 Instances / Wires + vias 总开关。
- 统一搜索框可找 pin、模块、net、文本标签、层和 master：模糊匹配（`vddcore` 能找到 `VDD_CORE`）、`*`/`?` 通配符和 `p:` `m:` `n:` `t:` `l:` `c:` 前缀；方向键在三维里先预亮结果，Enter 飞过去，Ctrl+Enter 追加 net，多条 net 用不同颜色并在视口角落列出可移除的图例。
- 指哪认哪：悬停显示层 · net · 模块 · 尺寸，单击选 net（双击选模块，Alt+点击逐层下探），右键菜单可只看/隐藏该层；离屏箭头、俯视小地图和浮动模块名帮助定位。
- 截面剖切（`S`）：任意角度，剖面按层色封盖，可一键沿选中 net 放置。剖面标尺给出层厚、z 范围、介质间距、导体宽度与间距，并可两点测距，读数都是物理 µm。
- 层间拉开（`E`）、模块隔离（`I`）、静止帧选中描边、视角书签与可分享的视角链接。
- *View options*：每个可选显示功能一个开关，并标明代价；关闭的功能没有开销。没有 GPU 时自动采用低资源预设。
- *Metal* 与 *Studio* 两种渲染风格（Studio 平涂明亮，适合演示和浅色背景）；过孔默认不画边线，密集版图更干净。
- pin 追踪：**Physical geometry** 按几何接触并经已声明的 via 端点追踪（不需要 net 名）；**Named nets** 按层级作用域内的 net 名追踪。不完整或被截断的结果会明确标注。
- pin 标签保留原名，并显示层、figure 编号和实例路径；*Locate pin*、*Fit routes*、*Module*、*Back* 是互相独立的视角操作。
- 原生 Tk/OpenGL 桌面客户端和浏览器客户端（`public/`）使用同一组配色；三维视图截图可保存为 PNG 或复制到剪贴板（Linux 需要 `wl-copy` 或 `xclip`）。
- 可嵌入其他 Tk 程序的三维预览（输入多边形、过孔和 pin，输出带 pin 标签的三维视图），见 [docs/EMBEDDING.md](docs/EMBEDDING.md)。
- 所有插件共用的引擎服务：电感与变压器的绕组和端口（*Inspector → Passives*），一张包含材料、电导率和电流限值的工艺表（*Layers → Technology…*），以及来自文件或仿真的端口电流（[docs/EXCITATION.md](docs/EXCITATION.md)，英文）。
- 插件平台：把分析插件放进一个文件夹，在界面里启用或停用，多个插件可共用一个本地后端（[docs/PLUGINS.md](docs/PLUGINS.md)，英文）。插件和脚本使用同一套接口：读取版图和层叠，按数值着色，画点云、箭头和标签，添加表格、表单和分析模式（[docs/EXTENSION_API.md](docs/EXTENSION_API.md)，英文）。
- 可选的 OA 流程：选择 OA 库并直接打开 cell（需要你自己的 Cadence 环境，见下）。

## 插件

查看器本身不带分析功能。三个官方插件各自在 *Analysis ▾* 菜单里加入自己的模式：

| 插件 | 做什么 |
|---|---|
| [**RCprobe**](https://github.com/chloeyntu-byte/vl3d-rcprobe) | 寄生电容与电阻：逐条 net 列表，并在三维里标出所选 net 耦合最强的邻居 |
| [**EMprobe**](https://github.com/chloeyntu-byte/vl3d-emprobe) | 电感和变压器周围的磁场（点云、等值壳或切面），趋肤深度占线宽的多少，以及禁区清单 |
| [**Iprobe**](https://github.com/chloeyntu-byte/vl3d-iprobe) | 把瞬态仿真的电流映射到版图上，按每段线宽计算电流密度，并与各层限值比较 |

它们是方便版图迭代的快速工程估算，不是签核工具。三个插件各有自己的仓库，需要哪个装哪个；RCprobe 和 Iprobe 共用一个小的 Python 包 [probecore](https://github.com/chloeyntu-byte/vl3d-probecore)。下面的命令把查看器、Python 环境和三个插件装在当前目录里并启动查看器，需要 git、Node.js 18 和 Python 3.6 以上。整段粘贴到 `bash` 里执行（平时用 csh / tcsh 的先输入 `bash`）；已经有查看器的，去掉第一行，把 `VL3D` 指到自己的 `bin/vl3d`。

<!-- check: web rcprobe iprobe emprobe -->
```bash
git clone https://github.com/chloeyntu-byte/layout-3d-viewer
VL3D=$PWD/layout-3d-viewer/bin/vl3d
# a Python environment for the viewer and its plugins; any python3 from 3.6 on
python3 -m venv vl3d-python
PY=$PWD/vl3d-python/bin/python
$PY -m pip install --upgrade pip
$PY -m pip install --only-binary :all: numpy scipy "gdstk<1" ijson
$PY -m pip install git+https://github.com/chloeyntu-byte/vl3d-probecore git+https://github.com/chloeyntu-byte/vl3d-rcprobe git+https://github.com/chloeyntu-byte/vl3d-iprobe
$VL3D plugins add "$($PY -m probecore plugins)"
git clone https://github.com/chloeyntu-byte/vl3d-emprobe
$VL3D plugins add ./vl3d-emprobe
# remember this Python, then start
$VL3D setup --python $PY --write
$VL3D web
```

以后启动：`layout-3d-viewer/bin/vl3d web`。RCprobe 和 Iprobe 共用一个 Python 进程；EMprobe 只在浏览器里运行。scipy 可以不装，最大的电源 net 的电阻会多花一两秒。不能联网的机器见 [probecore 的 README](https://github.com/chloeyntu-byte/vl3d-probecore#everything-at-once)。*Analysis ▾ → Manage plugins…* 列出已安装的插件，并说明没能启动的原因。

![LC VCO 电感周围的磁场，三层半透明等值壳；右侧为两个反相线圈的等高线切面](docs/screenshots/web-field.webp)

*使用 EMprobe 插件。左：上图版图中电感周围的磁场估算。右：自带示例 `twin-coils` 的等高线切面。两张截图裁切后并排。*

## 截图

| | |
|---|---|
| ![禁区清单与定位到的开关单元；趋肤深度表与线圈截面](docs/screenshots/web-keepout.webp) | ![同时选中四条 net，各一种颜色，带图例、描边、pin 名和小地图](docs/screenshots/web-nets.webp) |
| **禁区清单与趋肤深度**（使用 EMprobe 插件） | **多条 net 同时看**：各一种颜色，图例可移除，带 pin 名和小地图 |
| ![剖面上标出层高、导体宽度、间距和两点测距](docs/screenshots/web-section.webp) | ![各层拉开，标出层名与 z 范围](docs/screenshots/web-explode.webp) |
| **剖面标尺**（`S`）：层厚、间距、宽度与 *Measure on the cut* | **拉层**（`E`）：各层拉开并标出 z 范围 |
| ![View options 面板与代价标记；Analysis 菜单为 Off](docs/screenshots/web-options.webp) | ![版图旋转：移动时画线框，停下恢复实体](docs/screenshots/web-orbit.webp) |
| **视图选项与分析切换器**（菜单里的模式来自 EMprobe 插件）：可选功能都能关 | **快速运动预览**：移动时线框，停下恢复实体 |
| ![在搜索框输入 N_G，pin 和 net 分类列出](docs/screenshots/web-find.webp) | ![找到 N_GMD：视角飞到电感腿，光柱标出 pin，其余淡化](docs/screenshots/web-pin.webp) |
| **统一搜索框**（`/`）：pin、子模块、net 分类列出 | **找到 pin**：视角飞行、光柱与光圈、其余淡化 |
| ![找到 SW3：开关管画出外框，右侧列出它自己的 pin](docs/screenshots/web-module.webp) | ![从 N_GMD 按物理几何追踪，高亮 3623 个相连图形](docs/screenshots/web-net.webp) |
| **找到子模块**：外框，检查器列出它自己的 pin | **net / 追踪**：按 net 名，或从 pin 按物理几何 |
| ![层列表按叠层排序，Z 向间距已拉开](docs/screenshots/web-layers.webp) | ![同一视角的三种外观：Studio 深色、Metal、Studio 浅色](docs/screenshots/web-styles.webp) |
| **金属叠层**：按工艺顺序排列，逐层开关，Z 向拉伸 | **外观**：Studio（深色 / 浅色）与 Metal |

图中的 VCO 版图不随仓库提供，名称已通用化，叠层数据为虚构；剖面标尺一图使用合成图形。部分图片由截图裁切后并排而成。

原生桌面客户端的截图见 `docs/screenshots/01–06`，使用仓库自带的合成示例。

## 环境要求

- Node.js 18 及以上（启动器与本地后端），Python 3.6 及以上并带 Tk。
- 读 GDSII / OASIS 和追踪连接要用 Python 包 `gdstk`、`numpy`、`ijson`；上面的命令和下面的原生环境里都有。
- 原生客户端的 Python 包（由 `vl3d setup --native --install` 装入私有虚拟环境）：`numpy`、`ijson`、`gdstk`、`PyOpenGL`、`pyopengltk`（版本固定在 `requirements-native.txt`）。
- 原生客户端需要 X11/OpenGL 桌面会话；浏览器客户端需要支持 WebGL 2 的浏览器。
- **可选**：用于 OA 库的 Cadence Virtuoso 及其 license 和你自己的 PDK；用于流文件回退解析的 KLayout。打开 JSON / GDS / OASIS 或内置示例都不需要这些。本仓库**不**包含 Cadence、PDK、license 或真实版图。

## 安装与快速开始

```bash
git clone <本仓库地址> layout-3d-viewer && cd layout-3d-viewer
./bin/vl3d doctor                       # 诊断 Node、Python、Tk、显示
./bin/vl3d setup --native --install     # 在 $XDG_DATA_HOME/vl3d 下创建私有 Python 环境
./bin/vl3d gui --no-oa                  # 不需要 Cadence
```

在窗口中点击 **Load example**，会打开 `examples/octagon-inductor.json`（完全合成的八边形电感，可用 `python3 tools/make_example_inductor.py` 重新生成）。选中 `UNDERPASS` 模块再选 pin `P2`，追踪会沿 M5 下穿线经 V5 过孔阵列进入 M6 螺旋（共 6 个图形）。

浏览器客户端：运行 `./bin/vl3d web --no-oa`，打开它打印的地址。*Examples* 菜单列出自带示例。想看插件是什么样，可加 `--plugins examples/plugins` 启动，再到 *Analysis ▾* 里选两个示例模式之一。

仓库不包含 `node_modules`，运行查看器也不需要它。需要跑浏览器回归测试的开发者执行 `npm ci`（只按 `package-lock.json` 安装 `playwright-core`，不会下载浏览器）。可用 **Open file**，或在 *Load setup* 中填写 `.json`、`.gds`、`.oas` 路径来打开自己的版图。更多安装说明见 [docs/INSTALL.zh-CN.md](docs/INSTALL.zh-CN.md)，使用说明见 [docs/USAGE.zh-CN.md](docs/USAGE.zh-CN.md)。

### 自带 layer profile

版图文件只有层名或 GDS 的 layer/datatype 编号，不含其含义。仓库只附带按名称推断的 `profiles/generic.json` 和**虚构**的 `profiles/example-process.json`。真实工艺请自备 profile 或 layer map（*Load setup* 中的 *PDK profile JSON* / *Layer map JSON*，或环境变量 `VL3D_PDK_PROFILE`、`VL3D_PDK_PROFILE_DIR`、`VL3D_STREAM_LAYER_MAP`）。格式与行为见 [docs/LAYER_PROFILES.md](docs/LAYER_PROFILES.md)（英文）。

## 配合 Cadence 使用

OA 加载是可选功能，需要你自己的环境。可在 *Load setup* / *Advanced*、配置文件（`vl3d.config.example.json` 列出全部键）或环境变量中提供：

- OA 库，或包含 `cds.lib` 的工程目录（`VL3D_LIBRARY`、`VL3D_CDS_LIB`）；
- 能让 `virtuoso` 进入 `PATH` 的 Cadence 环境脚本（`VL3D_CADENCE_ENV`、`VL3D_VIRTUOSO`）；
- 你的 license 设置（`CDS_LIC_FILE` / `LM_LICENSE_FILE`，原样透传）；
- 如上所述的你自己的工艺 profile。

OA 库只读打开，结果缓存在 `$XDG_CACHE_HOME/vl3d`。导出后有一个 `virtuoso -nograph` 待命 10 分钟，下次导出只要几秒；它占一个 license，可以关掉，也可以改用 `tools/vl3d_push.il` 从自己的 Virtuoso 推送。Virtuoso 不会以 root 身份启动（见 [docs/USAGE.zh-CN.md](docs/USAGE.zh-CN.md)）。可用 `--no-oa` 关闭 OA 启动。

## 命令行（供 agent 使用）

```bash
./bin/vl3d doctor [--json] [--library PATH] [--cds-lib FILE] [--cadence-env FILE] [--virtuoso FILE] [--python FILE]
./bin/vl3d setup [--write] [--native --install] [--library PATH]
./bin/vl3d gui [--no-oa] [--root PATH] [--config FILE]     # 原生客户端
./bin/vl3d web [--no-oa] [--host HOST] [--port PORT]        # 浏览器客户端
./bin/vl3d web --extension examples/extension-hello          # 挂载一个扩展后启动浏览器客户端
./bin/vl3d web --plugins examples/plugins                    # 使用目录里的全部插件
./bin/vl3d plugins [list|add DIR|remove DIR|enable ID|disable ID|doctor]   # 已安装的插件（docs/PLUGINS.md）
python3 tools/import_stream_layout.py chip.gds --output chip.json --library STREAM --top TOP
python3 tools/make_example_inductor.py [output.json]
npm test                                                     # 单元与集成测试（不需要 EDA 工具）
```

`doctor --json` 输出带稳定 `VL3D-E####` 错误码的机器可读诊断（见 [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)）。配置优先级：命令行、`VL3D_*` 环境变量、用户 XDG 配置、项目配置、自动检测。

## 限制

- 不是 DRC、LVS、寄生提取或签核工具，装了插件也一样。物理追踪只使用已确认的 via 端点和真实的平面接触；有歧义、被截断或被取消的结果会标注为不完整。
- 没有校准 Z/厚度数据的层叠按近似绘制，界面会明确提示；显示 Z 缩放不会改变数据。
- GDSII / OASIS 不含 net、terminal、pin 语义；除非提供 pin 注解文件，否则只有几何和层次（见 [docs/PIN_ANNOTATION.zh-CN.md](docs/PIN_ANNOTATION.zh-CN.md)）。
- 版图 JSON 必须已经是微米单位（见 [docs/LAYOUT_JSON.md](docs/LAYOUT_JSON.md)）。
- 截图按钮截取的是不含 pin 标签覆盖层的三维场景。复制到剪贴板仅限 Linux，需要 `wl-copy` 或 `xclip`，否则请用 *Save screenshot*。
- 无源器件按名字识别，识别不到的需手动标记；没有 pin 时端口是推测的。各插件估算的适用范围见它们自己的文档。
- 性能只在软件渲染下实测，未在有 GPU 的机器上验证。
- 没有 GPU 时，把大版图整幅重画一次，页面在这一帧画完之前不响应（十几万个图形以上要几秒）：转动视角之后、改变窗口大小或切换 *Wide view* 时，以及改动太大、不能就地更新的重载之后。右下角会先显示一行提示。选中、热图和小改动的重载画在存好的底图上，不受影响。
- 插件以及剖切、查找和视图工具都在浏览器客户端。原生客户端的“近似叠层”提示尚未使用导体层精度字段。
- 经可选 KLayout 路径导入的文本标签，未在能读 GDS 的 KLayout 上实测。
- 在 Linux 上开发和测试，Windows 与 macOS 未测试。

## 未随仓库提供的内容

以下内容不随本仓库提供：

- 你所用工艺的层定义文件或 stream layer map。仓库只带 `profiles/generic.json` 和虚构的 `profiles/example-process.json`；自己的文件可按 [docs/LAYER_PROFILES.md](docs/LAYER_PROFILES.md) 编写。
- 你自己的 Cadence Virtuoso 环境、OA 库和许可证，只有读取 OA 时才需要。
- 产品页里展示的 VCO 版图（`VCO_demo`）。仓库自带的示例都是合成的。

需要其中某一项，或想为你的环境要一个示例，请在 [GitHub Issues](https://github.com/chloeyntu-byte/layout-3d-viewer/issues) 提出，维护者会在那里回复。

## RF-FIELDWORK

- 总站（全部工具、演示片与项目进展）：https://rf-fieldwork.com/?lang=zh
- 本工具介绍页（含配音演示片）：https://rf-fieldwork.com/layout/?lang=zh

其他开源工具：

- [Flux Studio](https://github.com/chloeyntu-byte/flux-studio)：参数化射频无源器件、EMX 扫参、多目标优化与 SNPFit 拟合
- [Tank Scan Lab](https://github.com/chloeyntu-byte/tank-scan-lab)：LC 谐振腔扫描（f0、Rp、gm、起振裕量、损耗分摊）、电容阵列 C/Q 与谐振
- [VCO ISF Explorer](https://github.com/chloeyntu-byte/vco-isf-explorer)：ISF、闪烁噪声上变频与相噪贡献
- [Crescendo](https://github.com/chloeyntu-byte/crescendo)：在 Cadence Maestro 里自动优化器件尺寸
- [VCO Design Studio](https://github.com/chloeyntu-byte/vco-design-studio)：五类文献 LC VCO 拓扑、分层原理图与原生导出

## 许可

MIT，见 [LICENSE](LICENSE)。内置的 Three.js 保留其自身的 MIT 声明（[NOTICE](NOTICE)）。


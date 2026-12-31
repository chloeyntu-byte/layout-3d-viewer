# Installing VL3D

[中文](INSTALL.zh-CN.md)

## 1. What it needs

- Node.js 18 or later.
- Python 3.6 or later; for the native client also the Tk that belongs to it.
- The native client needs X11 or XWayland and a graphics driver (or Mesa) that can create an OpenGL 2.1 / GLX context. That a Tk window opens does not prove that such a context can be created.
- The browser client needs a browser with WebGL 2.
- Three.js comes with the release, in a fixed version that is checked when a release is made. Running the viewer needs neither `npm install` nor `node_modules`.
- OA libraries need a working Cadence Virtuoso with its license, a `cds.lib` or `lib.defs`, and the shell script that sets up the site environment.
- GDSII and OASIS files are read with gdstk. Numeric layers need your layer map or profile (see [LAYER_PROFILES.md](LAYER_PROFILES.md)); one is applied by itself only when a single profile matches with high confidence. A complete KLayout is a fallback for reading, nothing more.
- The native client uses Tk's own file dialogs. zenity, kdialog and yad are only for the browser client.

### Browser client and plugins

Everything goes into one Python environment, which the viewer then remembers. The READMEs of the plugins do the same.

```bash
python3 -m venv vl3d-python
PY=$PWD/vl3d-python/bin/python
$PY -m pip install --upgrade pip
$PY -m pip install --only-binary :all: numpy scipy "gdstk<1" ijson
./bin/vl3d setup --python $PY --write
./bin/vl3d web
```

`--only-binary :all:` keeps pip from compiling numpy, which fails on CentOS 7 and other systems with an old compiler. pip has to be upgraded first: the one of Python 3.6 does not find the packages. scipy is optional and only for the RCprobe and Iprobe plugins: without it the resistance of the largest supply nets takes a second or two longer, and the very largest get a reason instead of a value. How to install the plugins: [PLUGINS.md](PLUGINS.md).

### Native client

```bash
./bin/vl3d doctor
./bin/vl3d setup --native --install
./bin/vl3d gui
```

`setup --native --install` creates an isolated environment in `$XDG_DATA_HOME/vl3d/native-venv` that does not see the packages of the system. It does not upgrade the system Python and does not write to OA or PDK directories. `VL3D-E1012` means that the system Tk is missing (on RHEL and CentOS 7 the package is usually `python3-tkinter`), `VL3D-E1013` that Python packages in the environment are missing or do not fit.

Without internet access, collect the packages first on a connected computer with the same Python minor version, operating system and processor architecture. For Python 3.6:

```bash
python3 -m pip download -d /path/to/wheels --prefer-binary \
  --only-binary numpy,gdstk,ijson \
  'pip==21.3.1' 'setuptools==59.6.0' 'wheel==0.37.1' \
  -r requirements-native.txt
./bin/vl3d setup --native --install --wheelhouse /path/to/wheels
```

With Python 3.8 or later the first three become `pip>=24,<27`, `setuptools>=68,<83` and `wheel>=0.42,<1`. The directory has to hold these three and everything in `requirements-native.txt`. setup then uses `--no-index` and never goes to the network.

`npm ci` is only for developing, testing or releasing the viewer. The tests drive a browser that is already installed, through `playwright-core`; no Chromium is downloaded.

## 2. Automatic detection and first configuration

Let doctor check paths, permissions, ports and optional tools:

```bash
./bin/vl3d doctor --library /path/to/OA_library
./bin/vl3d doctor --library /path/to/OA_library --json
```

Show the configuration without writing anything:

```bash
./bin/vl3d setup --library /path/to/OA_library
```

Save it when the diagnosis looks right:

```bash
./bin/vl3d setup --library /path/to/OA_library --write
```

The configuration is `$XDG_CONFIG_HOME/vl3d/config.json`, by default `~/.config/vl3d/config.json`. Data is kept in `$XDG_CACHE_HOME/vl3d/data`, state and logs in `$XDG_STATE_HOME/vl3d`; nothing is written to the source directory.

What counts, in this order: command line, `VL3D_*` environment variables, your XDG configuration, `vl3d.config.json` next to the project, automatic detection. *Load Library* and the advanced settings in the window can still override what was detected; what they save goes to the same XDG configuration, after a backup with a time stamp.

A layer map or PDK profile you name also comes first when a GDS or OAS file is opened. Layer numbers mean nothing across PDKs: when only the numbers look alike, without evidence from the technology or the names, the generic profile stays and the viewer asks for a profile or layer map under *Advanced*. For a first look open the synthetic example `examples/hierarchy-demo.json`.

## 3. Setting things by hand

When the automatic detection is not clear:

```bash
./bin/vl3d doctor \
  --cds-lib /path/to/cds.lib \
  --cadence-env /path/to/cadence_env.sh \
  --virtuoso /path/to/virtuoso \
  --python /path/to/python3 \
  --klayout /path/to/klayout
```

Common environment variables:

- `VL3D_CONFIG`, `VL3D_ROOT`, `VL3D_LIBRARY`
- `VL3D_CDS_LIB`, `VL3D_CADENCE_ENV`, `VL3D_VIRTUOSO`
- `VL3D_NODE`, `VL3D_PYTHON`, `VL3D_KLAYOUT`, `VL3D_BROWSER`, `VL3D_FILE_PICKER`
- `VL3D_NATIVE_PYTHON`, `VL3D_NATIVE_VENV`, `VL3D_WHEELHOUSE`
- `VL3D_PDK_PROFILE`, `VL3D_PDK_PROFILE_DIR`, `VL3D_PDK_PROFILE_DIRS`
- `VL3D_RESOURCE_MODE`, `VL3D_STREAM_LAYER_MAP`
- `VL3D_HOST`, `VL3D_PORT`, `VL3D_ENABLE_OA`
- `VL3D_CONFIG_DIR`, `VL3D_CACHE_DIR`, `VL3D_STATE_DIR`, `VL3D_DATA_DIR`
- `CDS_LIC_FILE` or `LM_LICENSE_FILE`

`vl3d.config.example.json` has every field. Do not commit real library paths, licenses or site scripts to a repository.

## 4. Starting

The browser client:

```bash
./bin/vl3d web
```

It listens on this computer only and must not be opened to a public network. The native client, after another preflight:

```bash
./bin/vl3d gui
```

To see what would be started:

```bash
./bin/vl3d gui --dry-run
```

Without OA:

```bash
./bin/vl3d gui --no-oa
```

The native launcher picks a random loopback port and a new random key for every start, and hands the key to the window through an anonymous pipe. The key never appears in arguments, the environment, logs or on disk, and the backend ends with the window.

## 5. Computers with little memory

Put this into your configuration:

```json
{
  "schemaVersion": 1,
  "resourceMode": "low"
}
```

`low` limits how much of an OA layout is expanded at once, so that memory does not run out; `balanced` is the default; use `large` only with enough memory and a layout that needs it. The cache can be moved to a larger disk:

```bash
export VL3D_DATA_DIR=/path/to/vl3d-data
export VL3D_STATE_DIR=/path/to/vl3d-state
```

Do not copy `node_modules` or the native environment to another computer. Use the release there and run `./bin/vl3d setup --native --install` again, so that no binary package of another Python gets in.

`npm run build:stress` makes a synthetic stress layout. It replaces its output without keeping the old one; add `-- --backup` to keep it.

## 6. Checking the installation

Fast, without a browser:

```bash
npm test
```

This covers the Node side, library sessions, the private backend, the native client's compiling, cache and interaction, PDK profiles and the check of stream files. The complete GDSII / OASIS tests use gdstk, and KLayout as well if there is one:

```bash
npm run test:stream
```

Speed and interaction in a browser are tested separately. Start a server that has the test layouts, then:

```bash
CHROMIUM_BIN=/path/to/chromium npm run test:browser -- \
  --url http://127.0.0.1:5177/ --profile inv --no-screenshot
```

This downloads no browser. The default browser tests bring their own stand-ins and do not export OA data; only `--with-oa-integration` lets them read the library you chose.

## 7. Making a release

A source directory and archive with nothing but listed files:

```bash
npm run release:build
npm pack --dry-run
```

The release is built completely in a temporary directory before it replaces the target, together with a `MANIFEST.sha256`. Run-time data, backups, exports, screenshots, reports, real Cadence settings, paths of one machine, symbolic links and unusually large files are refused.

Error codes, how to find the cause and what to do are in [TROUBLESHOOTING.md](TROUBLESHOOTING.md), and in the running viewer under `/public/errors.html`.

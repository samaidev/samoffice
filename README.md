# SamOffice — Cross-Platform Office Suite

A cross-platform Office suite (Documents / Spreadsheets / Presentations) built with Go + Web technologies.
Core features: **Dual-mode architecture** (Wails desktop + standalone HTTP service), **fault-tolerant document parsing**, **spell-check dictionary**.

| Documents | Spreadsheets | Presentations |
|:---:|:---:|:---:|
| <img src="docs/images/screenshot-doc-en.png" width="400" alt="SamOffice document editor (macOS, English UI)"> | <img src="docs/images/screenshot-sheet-en.png" width="400" alt="SamOffice spreadsheet editor (macOS, English UI)"> | <img src="docs/images/screenshot-slides-en.png" width="400" alt="SamOffice presentation editor (macOS, English UI)"> |

> **[中文版 / Chinese version](README.zh-CN.md)**

> **Naming Notes (to avoid confusion)**
> - Repository Go module path: `github.com/zai/samoffice`
> - Product name (Wails `name`): `SamOffice` (install directory / executable name are both `samoffice`)
> - ⚠️ The `github.com/zai/SamOffice` seen in older docs (e.g. `pkg/README.md`) is an **outdated form**; the correct path is `github.com/zai/samoffice`.

---

## Installation (one line)

| Platform | Command |
|----------|---------|
| **macOS** (Apple Silicon / Intel, installs to `/Applications`) | `curl -fsSL https://raw.githubusercontent.com/samaidev/samoffice/main/scripts/install-macos.sh \| bash` |
| **Linux** x64 (installs to `~/.local`, no root) | `curl -fsSL https://raw.githubusercontent.com/samaidev/samoffice/main/scripts/install-linux.sh \| bash` |
| **Windows** x64 (installer, English / 简体中文, no admin rights) | one-line command below, or download `SamOffice-setup-<version>.exe` from the [latest release](../../releases/latest) |

Copy-paste commands:

```bash
# macOS (Apple Silicon / Intel) — installs SamOffice.app into /Applications
curl -fsSL https://raw.githubusercontent.com/samaidev/samoffice/main/scripts/install-macos.sh | bash

# Linux x64 — installs into ~/.local, no root required
curl -fsSL https://raw.githubusercontent.com/samaidev/samoffice/main/scripts/install-linux.sh | bash
```

```powershell
# Windows x64 — downloads the latest SamOffice-setup-*.exe and starts the installer
$r = irm https://api.github.com/repos/samaidev/samoffice/releases/latest
$a = $r.assets | ? { $_.name -like 'SamOffice-setup-*.exe' } | select -First 1
irm $a.browser_download_url -OutFile "$env:TEMP\$($a.name)"
& "$env:TEMP\$($a.name)"
```

The scripts fetch the newest matching asset from GitHub Releases: macOS takes `SamOffice-macos-<arch>-<version>.zip` and installs `SamOffice.app` (same `AppIcon.icns` / `Info.plist` set as the Windows packaging icons); Linux takes `SamOffice-linux-x64-<version>.tar.gz` and installs the binary, the `.desktop` menu entry and the icon.

The macOS bundle is ad-hoc signed (not notarized), so the installer clears the quarantine flag for you. If you copy the `.app` somewhere by hand, use right-click → Open the first time.

---

## 0. Quick Reference (At a Glance)

| Item | Value |
|------|-------|
| Module path | `github.com/zai/samoffice` |
| Language / Framework | Go 1.25 + React 18 + Wails v2.12.0 |
| Desktop shell | Wails (frameless, front-end draws its own title bar) |
| Backend service | Gin (embedded HTTP + standalone `samoffice-server`) |
| Storage | SQLite (user dictionary `userdict.sqlite`) |
| Build entry | `main.go` (desktop) / `cmd/samoffice-server` (service) |
| Package manager | Go modules + npm (front-end) |
| Tests | 116 e2e all passing (100%); Go unit tests `go test ./...` |
| Install location | `C:\Program Files\SamOffice\` (Windows) · `/Applications/SamOffice.app` (macOS) · `~/.local/opt/samoffice` (Linux) |

**Windows build artifacts (as of 2026-07-19 install):**

| File | Size | Description |
|------|------|-------------|
| `samoffice.exe` | ~49.9 MB | Desktop main program (front-end embedded into exe) |
| `samoffice-server.exe` | ~43.5 MB | Standalone HTTP service mode |
| `uninstall.exe` | ~76 KB | Uninstaller |
| `frontend\` | — | ⚠️ Not produced by NSIS installer (front-end compiled into exe); an extra/debug directory, **does not affect operation** |

---

## 1. Build Environment

| Dependency | Version | Purpose |
|------------|---------|---------|
| Go | **1.25.0** | Backend / desktop compilation (see `go.mod`) |
| Node.js | **18+** | Front-end build (Vite 5 / React 18 / TypeScript) |
| Wails CLI | v2.12.0 (optional) | `go install github.com/wailsapp/wails/v2/cmd/wails@latest`, only for dev |
| NSIS | 3.x (Windows packaging only) | Generates installer `samoffice-setup-0.1.0.exe` |
| OS | Windows 10/11 64-bit (NSIS script requires x64) | Desktop run / packaging |

---

## 2. Build & Run

### 2.1 One-click Build (by platform)

```bash
# Linux / macOS: build desktop + server + front-end
./scripts/build.sh all
./scripts/build.sh server     # server only
./scripts/build.sh wails      # desktop only

# Windows: package NSIS installer (includes front-end build + Go compile + NSIS)
packaging/windows/build_windows_package.bat

# macOS: .app bundle (icon + Info.plist + ad-hoc signature) → dist-macos/*.zip|*.dmg
./packaging/macos/build_macos_app.sh 0.8.22

# Linux: portable tar.gz (binary + .desktop + icon) → dist-linux/*.tar.gz
#   build deps: sudo apt-get install -y libgtk-3-dev libwebkit2gtk-4.0-dev
./packaging/linux/build_linux_package.sh 0.8.22
```

### 2.2 Manual Compilation (equivalent commands, for troubleshooting)

```bash
# Front-end
cd frontend && npm install && npm run build && cd ..

# Desktop main program (Windows)
go build -tags desktop,production -ldflags="-s -w -H windowsgui" -o samoffice.exe .

# Standalone HTTP server
go build -ldflags="-s -w" -o samoffice-server.exe ./cmd/samoffice-server
```

### 2.3 Run

```bash
# Remote mode: access via browser at http://localhost:8080
./samoffice-server --addr 0.0.0.0:8080 --data ./data

# Local mode: native window + embedded HTTP service
./samoffice        # auto-launches window and prints the embedded HTTP port
```

### 2.4 Web-only Build (Form 3: fully in-browser, no server)

The document engine compiles to WASM, so the whole suite runs as a static site — parsing
and docx/xlsx/pptx generation happen inside the browser tab; "save" becomes a browser
download; PDF export lazy-loads a dedicated submodule (embedded 15 MB CJK font, fetched
only when you click export). Spell check is intentionally unavailable (no dictionary in
the WASM build; the review-tab button is hidden). Desktop builds are unaffected — WASM
binaries only land in `dist-web/`.

```bash
./scripts/build-web.sh          # or: cd frontend && npm run build:web
npx serve frontend/dist-web     # any static server works
```

Artifacts: app shell (~0.3 MB gz) + `samoffice.wasm` main module (~5.8 MB gz, loaded on
first use) + `samoffice-pdf.wasm` PDF submodule (~10 MB gz, lazy on export) +
`wasm_exec.js`. The status badge shows "In-browser" when running this build. E2E:
`node scripts/e2e-web/e2e_web_only.mjs` (7 checks, fixtures included). Note: the
standalone embedding engine lives in `cmd/wasm`; the app backend used here is
`cmd/samoffice-wasm` (+ `cmd/samoffice-wasm-pdf`) — same internal kernels, different roles.

---

## 3. Source Structure (**actually implemented**, not planned)

```
samoffice/
├── main.go                     # Wails desktop entry + embedded Gin HTTP service (127.0.0.1:random port)
├── wails.json                  # Wails config (name=SamOffice, embeds frontend/dist)
├── cmd/                        # multiple executable entries
│   ├── samoffice-server/        # standalone HTTP service entry
│   ├── test/                   # integration tests
│   ├── test-symspell/          # SymSpell algorithm tests
│   ├── gen-docx/               # generate test docx
│   ├── debug-sym/              # spell-check debugging tool
│   ├── test-fuzz/              # fuzz testing
│   ├── test-roundtrip/         # parse/write-back round-trip tests
│   └── gen-test-files/         # generate test files
├── internal/
│   ├── core/                   # UDM unified document model (document.go, json.go) — dual Go/TS definitions
│   ├── parser/                 # parsers
│   │   ├── docx/               # in-house docx parser (fault-tolerant: relaxed ZIP/XML parsing)
│   │   ├── markdown/           # Markdown parser
│   │   ├── pptx/               # PPTX parser
│   │   ├── xlsx/               # XLSX parser (excelize)
│   │   └── registry.go         # parser registry (dispatch by extension)
│   ├── dict/                   # dictionary system
│   │   ├── symspell/           # pure-Go SymSpell spell correction
│   │   ├── hunspell/           # Hunspell dictionary loading (.aff/.dic)
│   │   ├── userdict/           # user dictionary SQLite persistence + self-learning
│   │   ├── chinese/            # Chinese dictionary
│   │   └── manager.go          # dictionary scheduler (multi-language registry / cache)
│   ├── server/api/             # HTTP API (Gin Handler + CORS middleware)
│   ├── renderer/               # rendering / write-back
│   │   ├── docx/               # docx write-back
│   │   └── pdf/                # PDF export (gopdf + embedded fonts fonts/)
│   └── officelib/              # unified Office operation handler (internal library wrapper)
├── pkg/                        # standalone reusable libraries (agent/developer-friendly, chainable API)
│   ├── docgo/                  # read/write .docx (mirrors python-docx)
│   ├── xlsgo/                  # read/write .xlsx (mirrors openpyxl, depends on excelize)
│   ├── pptgo/                  # read/write .pptx (mirrors python-pptx)
│   ├── pdfgo/                  # PDF generation
│   └── README.md               # quick API reference for each library (note: import paths to be fixed)
├── frontend/                   # React 18 + TypeScript front-end
│   ├── src/
│   │   ├── editors/            # document(ProseMirror) / spreadsheet / slide editors
│   │   ├── services/backend.ts # Backend abstraction: LocalBackend(Wails) / RemoteBackend(HTTP) auto-switch
│   │   ├── types/udm.ts        # UDM TypeScript types (corresponds to internal/core)
│   │   ├── components/ hooks/   # UI components and hooks
│   │   ├── App.tsx i18n.tsx main.tsx index.css
│   ├── dist/                   # build output (embedded into exe via main.go's //go:embed)
│   └── package.json            # React18/Vite5/Tailwind3/ProseMirror/Zustand
├── scripts/
│   ├── build.sh                # Linux/macOS build script
│   └── e2e/                    # end-to-end tests (Playwright .mjs)
├── packaging/windows/          # Windows installer
│   ├── build_windows_package.bat
│   ├── samoffice_installer.nsi # NSIS script (installs to $PROGRAMFILES64\SamOffice)
│   └── stage/                  # packaging staging area (exe + README/LICENSE)
├── packaging/macos/          # macOS .app packaging
│   ├── build_macos_app.sh    # .app → zip / dmg (arm64 + x64)
│   └── Info.plist
├── packaging/linux/          # Linux portable tarball
│   ├── build_linux_package.sh
│   └── samoffice.desktop
├── test-report.html            # test report (HTML)
└── test-results.json           # test results (structured JSON)
```

### Implemented Features

- [x] **Dual-mode architecture**: Wails local window + standalone HTTP service, front-end `backend.ts` auto-switches
- [x] **UDM unified document model**: dual Go (`internal/core`) + TS (`types/udm.ts`) definitions
- [x] **Document parsing**: docx (in-house fault-tolerant), markdown, xlsx (excelize), pptx
- [x] **Rendering / write-back**: docx write-back, PDF export (`internal/renderer`)
- [x] **Standalone Office libraries**: `pkg/{docgo,xlsgo,pptgo,pdfgo}` (mirrors python-docx/openpyxl/python-pptx)
- [x] **Spell correction**: SymSpell + Hunspell + user dictionary (SQLite self-learning) + Chinese/English bilingual
- [x] **Front-end editors**: ProseMirror document / lightweight spreadsheet / presentation editor + spell-check UI
- [x] **e2e tests**: 116 items all passing (see Section 5)

### Still Planned / Not Implemented

- [ ] Yjs real-time collaboration
- [ ] Complete Hunspell large dictionary (100k English + 350k Chinese)
- [ ] Plugin system

---

## 4. Architecture

```
┌─────────────────────────────────────────────┐
│  Front-end: React 18 + ProseMirror + Vite   │
├─────────────────────────────────────────────┤
│  Comm layer: Backend abstraction            │
│   (LocalBackend | RemoteBackend)            │
│   auto-detects window.go.main.App           │
├─────────────────────────────────────────────┤
│  Backend: Go + Gin + Wails                  │
│  ├─ parser:   docx/markdown/xlsx/pptx       │
│  ├─ renderer: docx/pdf                      │
│  ├─ dict:     symspell/hunspell/userdict/zh │
│  └─ pkg:      docgo/xlsgo/pptgo/pdfgo       │
└─────────────────────────────────────────────┘
```

**Dual-mode data flow**:
- Local mode: `main.go` launches a Wails window and starts a Gin service on `127.0.0.1:0` (random port); the front-end calls `OpenFile/SpellCheck/Suggest/LearnWord/HTTPPort` via Wails Bindings.
- Remote mode: `samoffice-server` exposes REST (`/api/doc/*`, `/api/dict/*`); the front-end uses `RemoteBackend`'s `fetch`.

### Key APIs

| Method | Description |
|--------|-------------|
| `GET /api/health` | Health check |
| `POST /api/doc/open` | Upload file for parsing (multipart) |
| `GET /api/doc/local?path=xxx` | Open from local path |
| `POST /api/doc/save` | Save UDM |
| `GET /api/dict/check?text=&lang=` | Spell check |
| `GET /api/dict/suggest?word=&lang=&n=` | Correction suggestions |
| `POST /api/dict/learn` | Learn user word `{word,lang,source}` |
| Wails `App.OpenFile / SpellCheck / Suggest / LearnWord / HTTPPort` | Local binding methods |

---

## 5. Test Results

- Files: `test-results.json` / `test-report.html` (source: `scripts/e2e/` end-to-end tests)
- Latest run: **116 total, 116 passed, 0 failed, 100.0% pass rate** (timestamp 2026-07-09)
- Coverage: home page loading, top bar/menus, tab switching, theme & language switching, status bar version, toast, document/spreadsheet/presentation editor interactions, etc.
- Go unit tests:
  ```bash
  go test ./...
  go test ./pkg/...   # docgo/xlsgo/pptgo/pdfgo create/save/read/style
  ```

---

## 6. Fault-Tolerance Design

```
Original document → Fault-tolerant ZIP unzip → Relaxed XML parsing → Schema validation → UDM mapping → Render degradation
                       ↓                        ↓                     ↓                    ↓                  ↓
                  Skip damaged entries    Fix unclosed tags      Degrade unknown fields   Placeholder display
```

Never crashes: unknown content is preserved in the `Raw` field; damaged content is skipped and a Warning is logged.

---

## 7. License

MIT

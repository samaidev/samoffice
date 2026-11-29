#!/usr/bin/env bash
# 构建 macOS 窗口版：SamOffice.app（图标 + Info.plist + ad-hoc 签名）→ zip / dmg
#
# 用法:
#   ./packaging/macos/build_macos_app.sh [版本号] [输出目录]
#   SKIP_FRONTEND=1  跳过前端构建（frontend/dist 已就绪，CI 里先用 npm 构建过）
#   ARCH=arm64|x64   目标架构，默认按 uname -m 推断
#
# 说明:
#   - macOS 的 Wails 运行时（Cocoa/WebKit）依赖 cgo，必须 CGO_ENABLED=1；
#     -H windowsgui 链接参数只在 Windows 有效，这里不能带。
#   - Apple Silicon 上未签名二进制无法启动，故默认 ad-hoc 签名（codesign -s -）。
#     未公证（notarize）的分发包首次打开仍需右键「打开」，或由 install-macos.sh 去掉隔离标记。
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"

VERSION="${1:-}"
if [ -z "$VERSION" ]; then
  VERSION=$(node -e "console.log(require('./wails.json').info.productVersion)" 2>/dev/null || echo "0.0.0")
fi
OUT_DIR="${2:-dist-macos}"

ARCH="${ARCH:-}"
if [ -z "$ARCH" ]; then
  case "$(uname -m)" in
    arm64) ARCH="arm64" ;;
    x86_64) ARCH="x64" ;;
    *) echo "不支持的架构: $(uname -m)（macOS 仅支持 Apple Silicon / Intel）" >&2; exit 1 ;;
  esac
fi
case "$ARCH" in
  arm64) GOARCH="arm64" ;;
  x64|amd64|x86_64) ARCH="x64"; GOARCH="amd64" ;;
  *) echo "未知 ARCH: ${ARCH}（可选 arm64 / x64）" >&2; exit 1 ;;
esac

APP_NAME="SamOffice"
APP_DIR="$OUT_DIR/$APP_NAME.app"
MACOS_DIR="$APP_DIR/Contents/MacOS"
RES_DIR="$APP_DIR/Contents/Resources"
BIN="$MACOS_DIR/samoffice"
ICNS=""

echo "==> SamOffice macOS 构建  version=$VERSION  arch=$ARCH"

if [ "${SKIP_FRONTEND:-0}" != "1" ]; then
  echo "==> 构建前端"
  ( cd frontend && npm ci --no-audit --no-fund && npm run build )
fi
if [ ! -f frontend/dist/index.html ]; then
  echo "frontend/dist 不存在：请先构建前端（或去掉 SKIP_FRONTEND=1）" >&2
  exit 1
fi

echo "==> 编译桌面二进制 darwin/$GOARCH"
rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RES_DIR"
# Wails v2.13 的 darwin 代码（WailsContext.m 的文件对话框）用了 macOS 11+ 的
# UniformTypeIdentifiers（UTType），但它自己的 #cgo LDFLAGS 只带了
# Foundation/Cocoa/WebKit，直接 go build 链接会报：
#   Undefined symbols: "_OBJC_CLASS_$_UTType"
# 这里显式补上该 framework。
export CGO_LDFLAGS="${CGO_LDFLAGS:-} -framework UniformTypeIdentifiers"
CGO_ENABLED=1 GOOS=darwin GOARCH="$GOARCH" \
  go build -tags desktop,production -trimpath -ldflags "-s -w" -o "$BIN" .
chmod +x "$BIN"

echo "==> 应用图标"
# 每次都从 build/appicon.png 现场生成 icns，不复用仓库里已存在的文件：
# 旧仓库版 build/darwin/AppIcon.icns 里 16px/32px 这几档是噪声数据，
# 而 Finder 窗口标题栏和路径栏正好取小尺寸显示，图标就会显示错乱。
# （Windows 的 build/windows/icon.ico 也来自这张图，两端图标一致）
ICON_WORK=$(mktemp -d)
ICONSET="$ICON_WORK/AppIcon.iconset"
mkdir -p "$ICONSET"
for spec in 16:1 16:2 32:1 32:2 128:1 128:2 256:1 256:2 512:1 512:2; do
  size="${spec%%:*}"
  scale="${spec##*:}"
  px=$((size * scale))
  if [ "$scale" = "2" ]; then
    name="icon_${size}x${size}@2x.png"
  else
    name="icon_${size}x${size}.png"
  fi
  sips -z "$px" "$px" build/appicon.png --out "$ICONSET/$name" >/dev/null
done
ICNS="$ICON_WORK/AppIcon.icns"
iconutil -c icns "$ICONSET" -o "$ICNS"
cp "$ICNS" "$RES_DIR/AppIcon.icns"

echo "==> Info.plist"
sed -e "s/__VERSION__/${VERSION}/g" packaging/macos/Info.plist > "$APP_DIR/Contents/Info.plist"

echo "==> ad-hoc 签名"
if command -v codesign >/dev/null 2>&1; then
  if codesign --force --deep --sign - "$APP_DIR" >/dev/null 2>&1; then
    echo "    codesign ok (ad-hoc)"
  else
    echo "    WARN: codesign 失败，产物仍可运行（首次打开需右键 → 打开）"
  fi
fi

mkdir -p "$OUT_DIR"
echo "==> 打包 zip"
ZIP="$OUT_DIR/SamOffice-macos-${ARCH}-${VERSION}.zip"
rm -f "$ZIP"
if command -v ditto >/dev/null 2>&1; then
  # ditto 保留符号链接/权限，比 zip 更贴合 .app 结构
  ditto -c -k --sequesterRsrc --keepParent "$APP_DIR" "$ZIP"
else
  ( cd "$OUT_DIR" && zip -qry "$(basename "$ZIP")" "${APP_NAME}.app" )
fi
echo "    $ZIP"

# dmg 只是可选的“双击安装”外壳（一行安装脚本用 zip）：
# hdiutil 在 CI runner 上偶发失败，不应连带整个打包步骤失败
echo "==> 打包 dmg（可选）"
if command -v hdiutil >/dev/null 2>&1; then
  DMG="$OUT_DIR/SamOffice-macos-${ARCH}-${VERSION}.dmg"
  rm -f "$DMG"
  # 用 -srcfolder 直接打出来的 dmg 只有一个 app：没有 /Applications 拖放目标，
  # 也无法定制窗口布局和卷图标。所以先建可读写镜像并挂载，写内容后再转只读压缩：
  #   - SamOffice.app + /Applications 快捷方式（app 在左，Applications 在右）
  #   - .DS_Store：仓库里的布局模板（CI runner 上没有 Finder，靠模板复用固定位置）
  #   - .VolumeIcon.icns + SetFile -a C：挂载后 Finder 路径栏/桌面显示的卷图标
  RW="$OUT_DIR/.dmg-rw-${ARCH}.dmg"
  rm -f "$RW"
  SIZE_MB=$(( $(du -sm "$APP_DIR" | cut -f1) + 30 ))
  MOUNT_POINT=""
  if hdiutil create -size "${SIZE_MB}m" -fs HFS+ -volname "$APP_NAME" -ov "$RW" >/dev/null 2>&1; then
    MOUNT_POINT=$(hdiutil attach -readwrite "$RW" | grep -o '/Volumes/.*' | head -1 || true)
  fi
  if [ -n "$MOUNT_POINT" ] && [ -d "$MOUNT_POINT" ]; then
    # ditto 保留符号链接/权限/xattr，避免拷贝破坏 ad-hoc 签名
    ditto "$APP_DIR" "$MOUNT_POINT/$APP_NAME.app"
    ln -s /Applications "$MOUNT_POINT/Applications"
    # 双击即可安装的脚本：拷到 /Applications、去掉隔离标记、重新签名后启动。
    # 未公证的包在 macOS 15 上已经不能右键「打开」绕过 Gatekeeper，
    # 走这个脚本（等价于命令行安装）用户就不用去系统设置里点「仍要打开」。
    if [ -f packaging/macos/install-samoffice.command ]; then
      cp packaging/macos/install-samoffice.command "$MOUNT_POINT/安装 SamOffice.command"
      chmod +x "$MOUNT_POINT/安装 SamOffice.command"
    fi
    cp "$ICNS" "$MOUNT_POINT/.VolumeIcon.icns"
    if command -v SetFile >/dev/null 2>&1; then
      # 卷图标要同时设 icnC 类型和根目录的 C 标志，Finder 才会采用 .VolumeIcon.icns
      SetFile -c icnC "$MOUNT_POINT/.VolumeIcon.icns" || true
      SetFile -a C "$MOUNT_POINT" || true
    fi
    if [ -f packaging/macos/dmg-layout.DS_Store ]; then
      cp packaging/macos/dmg-layout.DS_Store "$MOUNT_POINT/.DS_Store"
    fi
    rm -rf "$MOUNT_POINT/.fseventsd"
    sync
    hdiutil detach "$MOUNT_POINT" >/dev/null 2>&1 || true
    rm -f "$DMG"
    if hdiutil convert "$RW" -format UDZO -imagekey zlib-level=9 -o "$DMG" >/dev/null 2>&1; then
      echo "    ${DMG}（SamOffice 在左、安装脚本居中、Applications 在右，含卷图标）"
    else
      echo "    WARN: dmg 转换失败，已跳过（zip 产物不受影响）"
    fi
  else
    echo "    WARN: dmg 创建失败，已跳过（zip 产物不受影响）"
  fi
  rm -f "$RW"
fi

rm -rf "$ICON_WORK"

echo "==> 完成: $APP_DIR"

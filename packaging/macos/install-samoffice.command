#!/bin/bash
# SamOffice 安装脚本 —— 在 DMG 窗口里双击运行
#
# 为什么需要它：分发包是 ad-hoc 签名、没有 Apple 公证，直接从 DMG 拖到「应用程序」
# 后首次打开会被 Gatekeeper 拦下（macOS 15 起连右键「打开」也没有了，只能去
# 系统设置 → 隐私与安全性 点「仍要打开」）。这个脚本直接完成安装：
#   1. 检查安装包架构是否与本机 CPU 匹配（避免 Intel Mac 装上 arm64 包，图标带禁止标记）
#   2. 把 SamOffice.app 拷贝到 /Applications
#   3. 去掉 com.apple.quarantine 隔离属性并重新 ad-hoc 签名（没有隔离标记就不会被拦）
#   4. 启动 SamOffice
#
# 可选环境变量：SAMOFFICE_APP_DIR（安装目录，默认 /Applications）
set -u

APP_NAME="SamOffice"
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/${APP_NAME}.app"
DEST_DIR="${SAMOFFICE_APP_DIR:-/Applications}"
TARGET="$DEST_DIR/${APP_NAME}.app"

fail() {
  printf '\n[失败] %s\n' "$1"
  printf '\n按回车键关闭此窗口…'
  read -r _ || true
  exit 1
}

printf '==> SamOffice 安装程序\n'
[ -d "$SRC" ] || fail "这里没有找到 ${APP_NAME}.app，请重新下载安装包。"

# 1) 架构检查
BIN="$SRC/Contents/MacOS/samoffice"
BIN_ARCHS=""
if [ -f "$BIN" ]; then
  BIN_ARCHS="$(/usr/bin/lipo -archs "$BIN" 2>/dev/null || echo '')"
fi
case "$(uname -m)" in
  arm64) WANT="arm64" ;;
  x86_64) WANT="x86_64" ;;
  *) WANT="" ;;
esac
if [ -n "$WANT" ] && [ -n "$BIN_ARCHS" ]; then
  if ! printf ' %s ' "$BIN_ARCHS" | grep -q " ${WANT} "; then
    if [ "$WANT" = "arm64" ]; then
      HINT="arm64"
    else
      HINT="x64"
    fi
    fail "这个安装包是 ${BIN_ARCHS} 版，与本机 CPU（$(uname -m)）不匹配。
请到 https://github.com/samaidev/samoffice/releases 下载 macOS ${HINT} 版本的安装包。"
  fi
fi
VERSION="$(/usr/bin/defaults read "$SRC/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo '')"
printf '    版本 %s  架构 %s\n' "${VERSION:-未知}" "${BIN_ARCHS:-未知}"

# 2) 退出正在运行的旧版本（没装过就算了）
/usr/bin/osascript -e "quit app \"${APP_NAME}\"" >/dev/null 2>&1 || true

# 3) 拷贝到安装目录；没有写权限时走 sudo（密码在当前终端里输入）
printf '==> 安装到 %s\n' "$TARGET"
if [ -w "$DEST_DIR" ]; then
  run() { "$@"; }
else
  printf '    需要管理员密码写入 %s\n' "$DEST_DIR"
  run() { /usr/bin/sudo "$@"; }
fi
run /bin/rm -rf "$TARGET" || fail "无法删除旧版本：$TARGET"
run /usr/bin/ditto "$SRC" "$TARGET" || fail "拷贝失败：$TARGET"

# 4) 去掉隔离标记并重新 ad-hoc 签名（Gatekeeper 只看带 quarantine 的应用）
run /usr/bin/xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true
run /usr/bin/codesign --force --deep --sign - "$TARGET" >/dev/null 2>&1 || true
if /usr/bin/codesign --verify --deep --strict "$TARGET" >/dev/null 2>&1; then
  printf '    签名校验通过\n'
fi
if /usr/bin/xattr -p com.apple.quarantine "$TARGET" >/dev/null 2>&1; then
  printf '    提示：隔离标记仍在，首次打开若被拦截，请在 系统设置 → 隐私与安全性 点「仍要打开」。\n'
fi

# 5) 启动
printf '==> 安装完成，正在启动 %s\n' "$APP_NAME"
/usr/bin/open "$TARGET" 2>/dev/null || /usr/bin/open -a "$APP_NAME" 2>/dev/null || true
printf '    以后可以在「启动台」或「应用程序」里直接打开。\n'

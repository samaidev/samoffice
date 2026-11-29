#!/usr/bin/env bash
# SamOffice macOS 一行安装脚本：下载最新发布包，安装到 /Applications
#
#   curl -fsSL https://raw.githubusercontent.com/samaidev/samoffice/main/scripts/install-macos.sh | bash
#
# 可选环境变量:
#   SAMOFFICE_APP_DIR  安装目录（默认 /Applications）
#   SAMOFFICE_REPO     仓库（默认 samaidev/samoffice）
#
# 说明: 分发包为 ad-hoc 签名（未做 Apple 公证）。脚本会去掉 com.apple.quarantine
# 隔离标记并重新 ad-hoc 签名，避免 Gatekeeper 报「已损坏，无法打开」。
set -euo pipefail

REPO="${SAMOFFICE_REPO:-samaidev/samoffice}"
APP_NAME="SamOffice"
DEST="${SAMOFFICE_APP_DIR:-/Applications}"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "此脚本仅适用于 macOS（当前: $(uname -s)）" >&2
  exit 1
fi

case "$(uname -m)" in
  arm64) ARCH="arm64" ;;
  x86_64) ARCH="x64" ;;
  *)
    echo "不支持的 CPU 架构: $(uname -m)（支持 arm64 / x86_64）" >&2
    exit 1
    ;;
esac

echo "==> 查找 ${APP_NAME} 最新发布包（macOS ${ARCH}）..."

# 先走 releases/latest 的重定向拿 tag，避免 GitHub API 匿名限流（60 次/小时）
LATEST_URL=$(curl -fsSLI -o /dev/null -w '%{url_effective}' \
  "https://github.com/${REPO}/releases/latest" 2>/dev/null || true)
TAG="${LATEST_URL##*/}"
VERSION="${TAG#v}"

URL=""
case "${TAG}" in
  v[0-9]*) URL="https://github.com/${REPO}/releases/download/${TAG}/${APP_NAME}-macos-${ARCH}-${VERSION}.zip" ;;
esac

# 回退：按 tag 拼出的地址不可用（命名变化 / 拿不到 tag）时，扫描 API 资产
if [ -z "${URL}" ] || ! curl -fsIL -o /dev/null "${URL}" 2>/dev/null; then
  URL=$(curl -fsSL "https://api.github.com/repos/${REPO}/releases?per_page=20" 2>/dev/null \
    | grep -o "https://[^\"]*macos-${ARCH}[^\"]*\.zip" \
    | head -1 || true)
fi

if [ -z "${URL}" ]; then
  echo "无法确定最新的 macOS ${ARCH} 安装包（网络不通，或 GitHub API 被限流）。" >&2
  echo "    请到 https://github.com/${REPO}/releases 手动下载 .zip 或 .dmg。" >&2
  exit 1
fi
echo "    ${URL}"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

echo "==> 下载"
if ! curl -fL --progress-bar -o "$TMP/${APP_NAME}.zip" "${URL}"; then
  echo "下载失败，请检查网络后重试，或到 https://github.com/${REPO}/releases 手动下载。" >&2
  exit 1
fi

echo "==> 解包"
ditto -x -k "$TMP/${APP_NAME}.zip" "$TMP/out"
SRC=$(/usr/bin/find "$TMP/out" -maxdepth 2 -type d -name "${APP_NAME}.app" | head -1)
if [ -z "$SRC" ]; then
  echo "压缩包里没有找到 ${APP_NAME}.app" >&2
  exit 1
fi

TARGET="${DEST}/${APP_NAME}.app"
echo "==> 安装到 ${TARGET}"
rm -rf "$TARGET" 2>/dev/null || true
if ! ditto "$SRC" "$TARGET" 2>/dev/null; then
  echo "    需要管理员权限写入 ${DEST}，请输入密码："
  sudo rm -rf "$TARGET"
  sudo ditto "$SRC" "$TARGET"
fi

# 去掉隔离属性（未公证包的 Gatekeeper 拦截），并按需重新 ad-hoc 签名
xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true
/usr/bin/codesign --force --deep --sign - "$TARGET" >/dev/null 2>&1 || true

echo "==> 安装完成：${TARGET}"
echo "    启动: open -a \"${TARGET}\"（或在启动台搜索 ${APP_NAME}）"
open -a "$TARGET" 2>/dev/null || true

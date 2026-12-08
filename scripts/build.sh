#!/bin/bash
# SamOffice 构建脚本
# 用法: ./scripts/build.sh [server|wails|all]

set -e

export PATH=$HOME/sdk/go/bin:$HOME/go/bin:$PATH
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

TARGET="${1:-all}"

build_server() {
    echo "==> Building samoffice-server..."
    go build -ldflags="-s -w" -o bin/samoffice-server ./cmd/samoffice-server
    echo "    Output: bin/samoffice-server"
}

build_frontend() {
    echo "==> Building frontend..."
    cd frontend
    npm install --silent
    npm run build
    cd ..
}

build_wails() {
    echo "==> Building samoffice (Wails desktop)..."
    build_frontend
    # Linux/macOS: webkit2gtk 4.1（Ubuntu 24.04+ 只提供 4.1；链 4.0 的二进制
    # 会报 "libwebkit2gtk-4.0.so.37: cannot open shared object file" 直接起不来）。
    # Windows 走 packaging/windows/build_windows_package.bat（带 -H windowsgui）。
    if [ "$(uname -s)" = "Darwin" ]; then
        go build -tags desktop,production -ldflags="-s -w" -o bin/samoffice .
    else
        go build -tags desktop,production,webkit2_41 -ldflags="-s -w" -o bin/samoffice .
    fi
    echo "    Output: bin/samoffice"
}

build_all() {
    build_server
    build_wails
}

case "$TARGET" in
    server) build_server ;;
    wails)  build_wails ;;
    all)    build_all ;;
    *) echo "Usage: $0 [server|wails|all]"; exit 1 ;;
esac

echo "==> Done."
